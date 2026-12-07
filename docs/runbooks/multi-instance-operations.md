# Multi-instance operations runbook

Operate the multi-instance FlowDoc deployment: three (or more) application
instances with **no affinity**, Redis pub/sub fan-out for live collaboration,
and **Postgres as the source of truth and the lock authority**. Any instance
may host any document; a reconnect may land on a different instance.

Related documents:

- Design: `docs/superpowers/specs/2026-12-06-multi-instance-deployment-design.md`
- Deployment artifacts and first-boot bootstrap: `deploy/vm/README.md`
- Restore from backups: [`disaster-recovery.md`](disaster-recovery.md)
- Key rotation and DEK invalidation: [`key-rotation.md`](key-rotation.md)

## Instance surfaces

Every instance listens on three fixed in-container ports:

| Port | Listener | Readiness | What it proves |
| --- | --- | --- | --- |
| `3000` | REST API (`/api/...`) | `GET /api/ready` | Postgres health monitor + migrations applied + not draining (Redis **not** required) |
| `1234` | collaboration WebSocket | — | data plane; never HTTP-probed; new connections are refused by the admission gate while any fence is down |
| `1235` | WS health listener | `GET /ws/ready` | Postgres health monitor + migrations + **Redis heartbeat fence** + not draining |

The two readiness surfaces are deliberately separate: an instance can drop out
of the WebSocket pool (drain, Redis outage) while its API pool keeps serving
read-only traffic. The ingress probes each pool independently
(`deploy/haproxy/haproxy.cfg`).

`GET /api/health` is liveness only — it checks nothing, so a crash-looping or
wedged process is never masked.

## First cutover: stop-the-world (v1 → v2, migration 0007)

**Rule: v1 and v2 instances never serve together.** The v1 image has no Redis
subscription, no state vector, and no Postgres document lock. A mixed window
lets a v1 blind `UPDATE` land after a v2 vector-aware write — `state` and
`state_vector` diverge — and rooms split because v1 cannot subscribe to v2's
Redis channel. The first cutover is the only stop-the-world deploy; every
later release rolls one instance at a time.

1. **Announce the maintenance window.**
2. **Drain every v1 instance**: `SIGTERM` each process — `docker stop -t 90`,
   or `systemctl stop flowdoc` with `TimeoutStopSec=95`. Readiness flips off
   first, the ingress stops routing, pending stores flush, and remaining
   sockets close with **1012** (`service restart — reconnecting`).
3. **Verify the fleet is dark**: `curl` every instance's `/api/ready` — each
   must answer 503 or refuse the connection; the HAProxy backends must show
   zero UP servers.
4. **Back up Postgres** (`pg_basebackup` or a snapshot) — this is the rollback
   point.
5. **Run the migration once, as the migration role** (`flowdoc_migrate`):

   ```bash
   docker run --rm \
     -v /etc/flowdoc/postgres-ca.pem:/etc/flowdoc/postgres-ca.pem:ro \
     -e DATABASE_URL='postgres://flowdoc_migrate:<password>@postgres-primary:5432/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/etc/flowdoc/postgres-ca.pem' \
     registry.example.com/flowdoc/server:<v2-tag> \
     node packages/server/dist/migrate-cli.js up
   ```

   The runner holds a Postgres advisory lock, so a double invocation never
   interleaves. Instances never migrate themselves in production
   (`AUTO_MIGRATE=false`, `ALLOW_PENDING_MIGRATIONS=false`); an instance
   started against a not-yet-migrated database fails readiness.
6. **Verify**: `node packages/server/dist/migrate-cli.js status` reports no
   pending migrations (`0012_multi_instance.sql` applied).
7. **Start v2 everywhere** and wait for `/api/ready` and `/ws/ready` on every
   instance before admitting traffic at the ingress.
8. **Rollback** (only if step 7 fails before traffic): stop v2, restore the
   backup, restart v1 — v1 remains the last version that served.

Migration `0012_multi_instance` is expand-only (nullable columns + partial
indexes, a backfill, then constraints), so it is safe to run while v1 is
drained but not required to be online afterwards; the down migration must
never run while v2 instances are serving. It was originally authored as
`0007_multi_instance` and renumbered to `0012` when this branch was merged
with `main`, whose template migrations already occupy `0007`–`0011`.

## Rolling deploys (second release onwards)

On `SIGTERM` an instance runs the graceful-shutdown sequence
(`packages/server/src/shutdown.ts`):

1. `draining = true` — `/api/ready` **and** `/ws/ready` answer 503
   immediately. The ingress health checks remove the instance from both
   pools within their check interval.
2. Wait `DRAIN_DELAY_MS` (default **30 000 ms**) so the ingress really has
   stopped routing to it.
3. Flush pending snapshot stores and close the API and WS-health listeners.
4. Close remaining collaboration sockets with close code **1012** and reason
   `service restart — reconnecting` — a clean "try again" signal, not a
   transport error.
5. Flush history, destroy Hocuspocus and the Redis clients, end the pool,
   `exit(0)`.

The whole envelope is bounded by `SHUTDOWN_TIMEOUT_MS` (default **80 000 ms**,
a hard watchdog that exits 1 if teardown hangs) and must fit inside the
platform's stop timeout: Nomad `kill_timeout = "90s"` with
`kill_signal = "SIGTERM"`, VMs `docker stop -t 90` / `TimeoutStopSec=95`.

Procedure:

```bash
docker pull registry.example.com/flowdoc/server:<new-tag>
# one VM at a time:
docker stop -t 90 flowdoc-server          # drains: 503 -> ingress removes -> 1012 -> exit 0
docker run -d ... registry.example.com/flowdoc/server:<new-tag>
curl -fsS http://vm-1:3000/api/ready && curl -fsS http://vm-1:1235/ws/ready
```

- Never drain two instances at once (`update.max_parallel = 1` in the Nomad
  job; one VM at a time on the VM layout).
- Wait for both readiness endpoints on the new instance before moving on.
- Clients reconnect through the same ingress and land on **any** healthy
  instance (no affinity), resync from the new instance and Postgres, and
  resubmit any edit that was in flight when the 1012 arrived. Proof:
  `npm run test:chaos -- drain` (readiness flips within ~30 ms of SIGTERM,
  the 1012 arrives at +30 s, a late in-window edit is flushed before the
  close, and every acknowledged edit survives).

## Instance loss (crash, kill -9, host death)

**No operator action is required.**

- The ingress health checks fail and stop routing new connections to the dead
  instance (check interval 2 s, `fall 3`).
- Its clients disconnect and reconnect through the ingress; they land on any
  surviving instance and resync (measured reconnect: p95 ≤ 10 s is the SLO;
  the chaos proof observed ~6–7 ms on a local stack).
- A surviving instance that already has the room serves it; otherwise it
  loads the last Postgres snapshot. Any unpersisted edit is recovered from a
  peer that had it via the Redis initial sync, or by a surviving client.
- Accepted loss bound (the RPO contract): at most the current debounce
  window of **history** (≤ 5 s, best effort) and, when **no client survives**,
  at most a few seconds of content (≤ 5 s). A surviving client recovers the
  content.
- Rooms are not split: the document has one live history again as soon as
  the reconnect completes. Proof: `npm run test:chaos -- kill-instance`.

Verify after an instance loss: `/api/ready` and `/ws/ready` on the
survivors, `flowdoc_ws_connections` rebalanced across the fleet, and store
outcomes back to `written`/`skipped` only (duplicate history cannot occur —
the `(document_id, state_sha256)` unique index makes it a no-op, and there
is deliberately no duplicate-attempt counter; see the alert table).

## Redis failover and blackhole

Redis is the cross-instance transport — never the source of truth. Two
distinct failures:

### Blackhole (PING succeeds, subscription dead)

Each instance publishes a heartbeat on `hocuspocus:health:<instance>` every
2 s and subscribes to its own channel. The fence is **fail-closed at both
edges**: an instance is unready until the *first* echo is observed (a
boot-time Redis outage can never be masked), and after 3 missed heartbeats
(~6 s — the cadence is fixed in `packages/server/src/index.ts`, not an env
knob) it **fences itself**:

- `/ws/ready` flips to not-ready with the `redis` check failed — the ingress
  removes it from the collaboration pool. `/api/ready` stays true: API
  traffic does not use Redis.
- Every live collaboration socket is closed with **1013**
  (`redis heartbeat missed`) — the "try again later" code. The instance
  stops accepting edits that no peer would see instead of silently serving
  a split room.
- While unhealthy, the admission gate at the WebSocket upgrade
  (Hocuspocus `onUpgrade`) **refuses new connections** with a plain
  `503 Service Unavailable` on the raw HTTP upgrade — a retryable
  transport error, so the client's own backoff keeps dialing until the
  gate re-admits (a protocol-level permission-denied would strand the
  client, which treats it as terminal). The fence **re-fires on every
  silent tick** — a client that slipped in during the window (an ingress
  race, a direct dial) is fenced on the next tick instead of surviving
  until recovery.

Recovery is automatic and requires a fresh echo: when delivery resumes
(pause, network heal), the next received heartbeat re-admits the
instance (log line: *"Redis heartbeat: subscription recovered — readiness
re-admits the instance"*).

**Transport recycle while unhealthy (bounded):** a partition can leave
the pair's TCP connections established-but-dead — a silently blackholed
path, or an address reassignment that invalidates the sockets' source
address — and such connections never error on their own, so recovery
must not depend on noticing them. While the fence is unhealthy it
therefore rebuilds the pub/sub pair immediately on the trip and then at
most once every 30 s (`flowdoc_redis_heartbeat_recycles_total`): a fresh
pair re-resolves DNS, binds the instance's current address, and
re-subscribes, so recovery is bounded by the network healing — never by
the kernel's retransmit budget (~15 min) or a process restart. A
recycle never marks the instance healthy: only a fresh echo does.

**Recovery reconciliation (per-room SyncStep1 re-negotiation, by reload):**
the fence closes every collaboration connection at trip time, keeps
rejecting and re-fencing while unhealthy, and re-admits only after a
fresh echo (Redis) / a successful probe (Postgres). A room then unloads
through the normal close path — which runs one final debounced store
first — and when that store FAILS (the partition shape: the trip
coincides with the dependency outage) Hocuspocus deliberately keeps the
room in memory ("Document stays in memory to avoid data loss"). Such a
surviving room missed every Redis publish of the outage window and would
be served stale after the gate re-admits — observed live by the
two-sided partition drill (the healed minority served markers 1-3
instead of 1-4, racing the extension's resync), and worse, in a
silently-blackholed cut the extension's resync never fires at all
because its clients never observe the disconnect. Every fence recovery
therefore runs a reconciliation pass BEFORE the gate and /ws/ready
re-admit: each surviving room's current state is flushed through the
merge-guarded store (unsaved state is persisted; a stale room cannot
regress the row) and the room is unloaded, so the next connection loads
current truth from Postgres. A room whose flush fails is kept — never
destroyed — and retried on the next recovery transition. The gate
refuses connections with
`collaboration gate: refusing a new connection — fence recovery: reconciling rooms`
while a pass is in flight.

Drill (staging): the chaos mode routes the instances through a
blackholing proxy — PING and SUBSCRIBE still flow, PUBLISH is swallowed
and pub/sub pushes are dropped, so `PING` genuinely succeeds while
delivery is dead:

```bash
npm run test:chaos -- redis-blackhole
```

### Failover (primary death, Sentinel promotion)

- Sentinel (quorum 2 of 3, 3 s `down-after-milliseconds`) promotes the
  replica; the promotion window is 30 s-scale.
- During the window the heartbeat fence fires on every instance exactly as
  in the blackhole case: 1013 closes, `/ws/ready` false, `/api/ready` true.
- The instances follow the new master through the Sentinels **without a
  restart**, resync their open documents, and re-admit readiness.
- Postgres's merge guard repairs any concurrent state persisted during the
  outage; history stays deduplicated (one row per coalesced burst — the
  origin instance records it; Redis-origin updates never do).

Proof: `npm run test:chaos -- redis-failover` (measured promotion 4.5 s on
the local HA stack; history exactly one row per burst, no duplicates).

Operational notes:

- Redis is deployed primary + replica + three Sentinels across the two
  data centres and the witness, with TLS and the application ACL
  (`deploy/redis/acl.txt`): the app authenticates with `REDIS_PASSWORD`
  (a bare-password `AUTH` — the grants live on the ACL's `default` user; no
  named user exists) and can only `ping`, `quit`, `subscribe`, `psubscribe`,
  `publish`, `pubsub` on the `hocuspocus:*` / `hocuspocus#*` namespaces.
  `REDIS_SENTINEL_PASSWORD` authenticates the Sentinels themselves when
  they require it.
- Expect a reconnect wave at fence time (all collaboration clients retry);
  this is the designed failure mode, and the load should be treated as a
  burst, not an incident.
- Redis carries no durable state (`--save "" --appendonly no` in the local
  stacks; production must not rely on Redis persistence either).

## Postgres failover

Postgres is the source of truth, the history authority, and the lock
authority (document advisory locks; the migration advisory lock; the
`LISTEN` bridge for lifecycle events). Patroni (or the platform equivalent)
keeps a synchronous standby and promotes it automatically.

**Shipped behaviour during a primary loss (proven by
`npm run test:chaos -- postgres-failover`):**

- A **background Postgres health monitor** probes on a dedicated,
  timeout-bounded client (never the shared pool — a pooled probe hangs on
  dead-but-open connections) every 2 s. Readiness reads the monitor's
  state, so `/api/ready` and `/ws/ready` answer — false — within the
  monitor's detection bound (~4–6 s) instead of hanging. The monitor, like
  the Redis fence, is fail-closed at startup: the instance is unready until
  the first successful probe.
- After 2 consecutive failed probes the monitor **fences collaboration**:
  every live collaboration socket is closed with **1013**
  (`postgres unavailable`) — the design's contract: existing sockets must
  not keep editing state that no snapshot can commit. Hocuspocus must not
  pretend the document is durable. The admission gate refuses new
  connections while the fence is down, and every further failed probe
  re-fences anything that slipped in.
- **Writes fail closed**: API writes answer 500, and the debounced snapshot
  store logs *"Caught error during storeDocumentHooks. Document stays in
  memory to avoid data loss"*. Nothing is silently dropped or faked as
  durable.
- **Content recovery is client-driven** (the RPO contract): the 1013 close
  tells every client to reconnect; a client's unsent edits live on in its
  own Y.Doc and re-sync when it reconnects — on any instance, once
  readiness re-admits — so an unacknowledged edit is lost only when no
  client survives.
- After the standby is promoted (measured 25 s after a hard primary kill,
  DCS-lock-TTL dependent) the monitor's next successful probe re-admits
  the instance, the pool reconnects through the primary endpoint
  (pg-lb/Patroni DSN) with no client-side rewiring, and the reconnecting
  clients' state merges into the next store — no duplicate history, no
  state regression.

Operator actions:

1. Confirm the promotion: `GET /primary` on the Patroni API (8008) shows the
   promoted member; `patronictl list` if available.
2. Confirm every instance re-admits: `/api/ready` and `/ws/ready` green on
   all instances.
3. Watch `flowdoc_document_store_seconds{outcome="error"}` and
   `flowdoc_postgres_probe_failures_total` — both must fall back to zero
   rate after recovery.
4. The old primary must not be allowed back as an unplanned second primary:
   Patroni fences it (DCS lock); with vendor HA, follow the vendor's
   rejoin procedure before restarting the old host.

A graceful Patroni switchover (maintenance) is near-seamless — the demote
happens before the socket closes, and clients may only see one in-flight
request fail. Plan switchovers in a quiet window; expect nothing else.

## Data-centre failure and witness partitions

Topology (Phase 2): Nomad/Consul/etcd, Patroni, and OpenBao quorums span
DC1, DC2, and a **witness** DC that runs quorum services and no application
traffic. The witness breaks ties — both application DCs can never claim
primary at once.

- **DC loss**: the surviving DC's instances continue (its ingress admits
  clients via GSLB/DNS failover). The failed DC's instances become unready
  and are replaced when the DC returns. RTO ≤ 15 minutes is the SLO — it is
  dominated by DNS/GSLB propagation and instance replacement, not by the
  application.
- **Partition with the witness on the minority side**: the minority's
  instances lose Postgres and/or Redis; their readiness checks fail and the
  Redis heartbeat fence closes their sockets with 1013. A minority must
  never serve: no readiness → no ingress routing → no writes. Verified by
  `npm run test:chaos -- partition` (the minority is unready on both probes,
  its own fence log fires, a client cannot sync through its cut ingress
  path, the majority keeps serving, and after the heal the minority serves
  the complete majority state — no dual-primary divergence).
- **Capacity**: each DC must be sized to carry the full 500-editor load for
  the DC-failure SLO. The initial three-VM phase is capacity-degraded for a
  DC failure — that is a documented, measured limitation, not an HA claim;
  size each DC for the full load before claiming DC-failure HA.

Drill regularly (staging): `npm run test:chaos -- partition` on the compose
stack models the minority cut; the Nomad/Consul/Patroni witness behavior
must be drilled at the platform level on staging clusters.

## Dependency checklist

Check all four before declaring an incident healthy — and before every
deploy:

| Dependency | Probe (per instance) | When it is down (shipped behaviour) | Recovery |
| --- | --- | --- | --- |
| **Postgres** | `/api/ready` and `/ws/ready` (`postgres` check, fed by the background health monitor); `SELECT 1` via psql | Readiness false within ~4–6 s (monitor detection bound); **collaboration sockets closed 1013, new connections refused**; writes fail closed (500); stores keep the room in memory; API metadata reads fail | Patroni promotion; the monitor's next successful probe re-admits; automatic |
| **Redis** | `/ws/ready` (`redis` check); `redis-cli -h <host> ping` through the ACL | `/ws/ready` false in ≤ ~6 s (heartbeat fence; also fail-closed at boot until the first echo); sockets closed 1013 and re-fenced every silent tick; new connections refused; `/api/ready` stays true; read-only API traffic continues | Sentinel promotion or network heal; automatic resync after a fresh echo |
| **OpenBao** | `bao status` on each host; a document create as a canary | Cached DEKs serve ≤ 60 s, then stores and new wraps fail closed (500); document creation and asset uploads fail; a **cold instance refuses to serve** decrypted documents — no plaintext fallback | Automatic once reachable; rooms re-encrypt on next store |
| **S3 / object storage** | `GET /api/health` stays green; asset read probe; bucket listing from a bastion | Text editing continues; asset writes fail 500; asset reads fail **closed as 404** (never partial plaintext); no impact on document text | Automatic; served bytes must match the stored object |

Platform-level checks (owned by infra, not the app): Patroni cluster health
(`GET /cluster`), Sentinel quorum (`SENTINEL masters`), OpenBao Raft health
(`bao operator raft list-peers`), object-store replication lag.

## Metrics and alerts

`GET /metrics` on **instance port 3000** is intentionally unauthenticated and
must only be reachable from the monitoring network: the shipped ingress
answers **403** for `/metrics` (and every dot-segment or percent-encoded
variant, after URI normalization) — verified live. Scrape each instance
separately; every series carries an `instance` label.

Shipped metric families (`packages/server/src/metrics.ts`):

| Metric | Type | Meaning |
| --- | --- | --- |
| `flowdoc_ws_connections` | gauge | Collaboration connections currently hosted |
| `flowdoc_rooms_loaded` | gauge | Documents loaded in memory |
| `flowdoc_dependency_up{dependency=postgres\|redis}` | gauge | The background fences' view of each dependency (1 = healthy; 0 also during the fail-closed startup window before the first proof) |
| `flowdoc_postgres_probe_failures_total` | counter | Postgres monitor probe failures at/after the fence threshold |
| `flowdoc_document_lifecycle_listener_up` | gauge | The document-lifecycle LISTEN connection (0 = delete/rotation eviction is not being received — page) |
| `flowdoc_document_lifecycle_notify_failures_total` | counter | Post-commit `pg_notify` failures for lifecycle events (each leaves rooms to the reconciliation sweep) |
| `flowdoc_redis_publish_seconds` | histogram | Redis publish duration |
| `flowdoc_redis_publishes_total{outcome=delivered\|error}` | counter | Fan-out publishes by outcome |
| `flowdoc_redis_reconnects_total{client=heartbeat-publisher\|heartbeat-subscriber}` | counter | Heartbeat client reconnect attempts |
| `flowdoc_redis_heartbeat_recycles_total` | counter | Heartbeat transport rebuilds (fires on the bounded recycle cadence while the fence is unhealthy — a persistently climbing value means the transport stays suspect: the outage is real and not healing) |
| `flowdoc_document_store_seconds{outcome=written\|skipped\|error}` | histogram | Transactional revision stores; `skipped` = stale/equal state correctly not written |
| `flowdoc_document_store_lock_wait_seconds` | histogram | Time to acquire the document advisory lock |
| `flowdoc_history_flush_seconds` | histogram | Coalesced history flush duration |
| `flowdoc_http_request_seconds{method,route,status}` | histogram | API latency by declared route pattern |
| `process_*`, `nodejs_*` | — | prom-client defaults (CPU, memory, event loop) |

Alert list (from the design's observability section, mapped to the shipped
signals):

| Alert | Signal | Threshold |
| --- | --- | --- |
| Redis failover | `flowdoc_redis_reconnects_total` rate + `flowdoc_dependency_up{dependency="redis"}` | any sustained reconnect burst > 1 min |
| Postgres failover | `flowdoc_dependency_up{dependency="postgres"}` + `flowdoc_postgres_probe_failures_total` rate + `flowdoc_document_store_seconds{outcome="error"}` rate > 0 | dependency 0 for > 1 min, or any probe-failure/store-error burst |
| OpenBao unavailable | store errors + document-create canary failures | any create failure beyond the 60 s DEK cache window |
| Readiness flapping | per-instance probes of `/api/ready` and `/ws/ready` | any instance not ready > 1 minute |
| Store lock contention | `histogram_quantile(0.99, flowdoc_document_store_lock_wait_seconds)` | > 2 s |
| History flush failure | log-based: `History flush` errors (the shipped histogram has no outcome label — adding one is a documented follow-up) | any occurrence |
| Duplicate-history attempt | not observable in metrics today: the `(document_id, state_sha256)` unique index makes duplicates a no-op in SQL; an explicit counter is a follow-up | — (rely on the invariant + tests) |
| Reconnect spike | `flowdoc_ws_connections` step-down across instances + close-frame waves in logs | > 20 % of connections within 1 min |
| Pool saturation | store lock wait + connection errors in logs (no pool-wait metric shipped) | lock wait gate above |
| Lifecycle listener down | `flowdoc_document_lifecycle_listener_up == 0` + log line `document events: listener reconnected — … cleared the whole document key cache and evicting every live room` (`document-events.ts`) | any occurrence — page: live-room eviction is NOT covered by the DEK TTL |
| Missed lifecycle notification | `flowdoc_document_lifecycle_notify_failures_total` increase + `room reconciliation: evicted …` error logs | any occurrence — the sweep has evicted the stale rooms within one 60 s interval |

Dashboards: one panel per instance and per DC — active rooms
(`flowdoc_rooms_loaded`), connection distribution (`flowdoc_ws_connections`),
store outcomes, lock waits, API latency heat map. Run the synthetic editor
probe (two clients on different instances edit one document and assert
propagation every minute) as the collaboration availability signal.

## Service-level objectives

| SLO | Target |
| --- | --- |
| Collaboration availability | 99.9% monthly |
| API availability | 99.9% monthly |
| Update propagation, same DC, p95 | ≤250ms |
| Update propagation, cross-DC, p95 | ≤500ms |
| Reconnect after instance failure, p95 / p99 | ≤10s / ≤30s |
| API latency, p95 / p99 | ≤300ms / ≤1s |
| Document content RPO (no surviving client) | ≤5s |
| Metadata RPO | 0 (synchronous Postgres commit) |
| History RPO | ≤5s, best effort |
| Instance failure RTO | 0 (remaining capacity) |
| DC failure RTO | ≤15 minutes |
| Restore RTO | ≤4 hours |
| Duplicate history / split brain | 0 |

Measured baselines (local 3-instance proof, 500 clients; Task 16 run and
the Task 17 fresh re-run agree): propagation p95 3–4 ms / p99 4–11 ms
(cross-instance p95 3–5 ms), API p95 11–44 ms / p99 15–120 ms, reconnect
after instance kill 6–7 ms, memory growth ≤ 34 MiB per instance over the
steady window — see
`docs/superpowers/reviews/2026-12-06-multi-instance-proof.md`.

### Acceptance-run launch card (load matrix)

The design's load/soak rows are runnable with `scripts/load-collab.mjs`.
Every row boots its own isolated compose project (`flowdoc-load`), waits
for readiness on all targeted instances, and tears the stack down in
`finally`. All SLO gates from the table above are asserted; a run exits
0 only when every gate passes, exits 2 when a gate is `notEvaluated`
(the staging rows — done-with-unevaluated-gates, never a fake pass),
and exits 1 on a real failure.

| Row | Exact command | Duration | Where the evidence goes |
| --- | --- | --- | --- |
| Full-profile baseline (500 clients, 120 s steady) | `npm run test:load` | ~4 min | proof doc, load section |
| N-1 degraded capacity (full client target on 2 of 3 instances) | `LOAD_SKIP_INSTANCES=server-2 npm run test:load` | ~4 min | proof doc, load section |
| 2-hour soak (same gates over a multi-hour window) | `LOAD_STEADY_SECONDS=7200 npm run test:load` | ~2 h 15 min | wherever it is launched — record the full JSON report verbatim |
| Cross-DC / staging cluster (no local boot) | `LOAD_BASE_URLS="name=server-1,api=http://<host>:3001,ws=ws://<host>:1234,health=http://<host>:1235;name=server-2,…" npm run test:load` | profile-dependent | staging run record; per-instance memory gates are `notEvaluated` without docker access to the remote instances → exit 2 is the honest terminal state |

Controller notes:

- The soak and cross-DC rows are **staging gates** — they must be
  launched by whoever owns a staging/production-like environment; a
  local Docker Desktop run is the wrong place to claim them.
- Record for every launched row: the exact command, the run id/timestamp
  line the harness prints, the full JSON report, and whether every gate
  passed. A row with no recorded run has NOT been demonstrated — do not
  let prose imply otherwise.
- The reconnect, failover, and DC-failure SLOs are owned by the chaos
  modes, not the load profile: `npm run test:chaos -- kill-instance`
  (reconnect), `-- redis-failover` / `-- postgres-failover` (failover
  RTO/RPO), `-- partition` (DC split fencing).

## Production TLS and credentials posture

- **Postgres TLS is server-authenticated (verify-full)**: production
  URLs use
  `?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/etc/flowdoc/postgres-ca.pem`
  (Nomad renders the same CA from `kv/data/flowdoc/postgres` to
  `/secrets/postgres-ca.pem` — for **both** the API job and the
  **migration job**: the DDL-owner credential is held to the same
  standard as the runtime one, and `deploy/validate.sh` plus
  `nomad-production-config.test.ts` fail any Nomad DSN that regresses
  to encryption-only `sslmode=require`), so the server certificate and
  its hostname are verified — a misrouted or impostor endpoint fails
  the connection.
  A URL with only `sslmode=require` encrypts without verifying the
  server and is not acceptable outside disposable lab clusters.
  (Historical note: the interim form was
  `?uselibpqcompat=true&sslmode=require`, because a bare `sslmode=require`
  under the pinned pg driver meant verify-full and could not reach a
  private-CA cluster without the CA mounted; the CA is now wired, so the
  strict form ships.)
- **Redis ACL**: the application authenticates with a bare-password `AUTH`
  (`REDIS_PASSWORD`, grants on the ACL's `default` user — no named user is
  defined) and `REDIS_SENTINEL_PASSWORD` for the Sentinels. The grants are
  pub/sub-only; there are no keyspace or admin commands.
- **`@sesamecare-oss/redlock`** ships as a transitive dependency of
  `@hocuspocus/extension-redis` and declares `UNLICENSED` license metadata in
  its published package. **Flagged for legal review — it is a release
  gate:** publishing `@lexical-collab/server` or shipping a release
  image is blocked until legal records a disposition (the tarball does
  carry an MIT `LICENSE.md`, but only counsel can rule that it grants
  what the metadata denies) or the dependency is replaced/removed; see
  the blocker entry in `docs/runbooks/release-packages.md`. It is not
  used at runtime: the extension is configured with `lockTimeout: 0`,
  which disables the Redis Redlock entirely — Postgres advisory locks
  are the only write authority. Do not re-enable the Redlock without a
  proof that it cannot skip stores during failover.
- `/metrics` is unauthenticated by design and must never be public; the
  shipped ingress denies it (verified live, including normalization-bypass
  variants) and the firewall restricts port 3000 to ingress + monitoring.
- Rate limiting is layered. The **per-instance, in-memory layer** is a
  per-client token bucket (600 tokens, 100/s refill, a 401 costs 24 extra)
  plus a stricter budget on expensive endpoints (live-room opens,
  translation), and `MAX_WS_CONNECTIONS` as the per-instance connection
  cap. The shipped ingress makes the per-client key **real**: it deletes
  any client-supplied `X-Forwarded-For` and writes the observed client
  address (`option forwardfor` — verified end to end by
  `scripts/ingress-rate-limit.mjs`: two clients get independent buckets
  through the shipped config, and a spoofed forwarded-for cannot merge
  them). Without that, every client would share the proxy's single
  address as its bucket key.
  **Distributed edge rate limiting (aggregate caps across the fleet) is
  still delegated to the production ingress and is NOT configured in the
  shipped example config** (`deploy/haproxy/haproxy.cfg` contains no
  stick-table or 429 rules): enable and size ingress-side rate limiting
  (or an equivalent edge control) before exposing the fleet publicly.
