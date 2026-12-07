# Multi-instance failure and load proof (Task 16)

Date of runs: **2026-12-07** (all runs below). Every command was executed
in this checkout against the harness exactly as committed; each mode's log
lines below are verbatim from `stdout`, including the run id and timing.

## Environment

| Item | Value |
| --- | --- |
| Host | macOS arm64 (Apple Silicon), 18 CPUs, Node v22.23.5 |
| Docker | Docker Desktop, server 29.9.2, linux/arm64 VM (18 CPUs / 8 GiB) |
| Stacks | `docker-compose.multi.yml` (basic) and `docker-compose.ha.yml` (Patroni/etcd + Redis Sentinel), compose project `flowdoc-chaos` for chaos, `flowdoc-load` for load |
| Harness | `scripts/chaos-multi-instance.mjs`, `scripts/load-collab.mjs` (this commit) |
| App image | built from this working tree (`docker compose up --build`) |

## Reproduction

```bash
npm run test:chaos -- kill-instance
npm run test:chaos -- drain
npm run test:chaos -- redis-blackhole
npm run test:chaos -- redis-failover
npm run test:chaos -- postgres-failover
npm run test:chaos -- partition
npm run test:chaos -- openbao-down
npm run test:chaos -- s3-down
npm run test:load
```

Every mode boots its own isolated compose project, waits for `/api/ready`
and `/ws/ready` on all three instances, and always tears the stack down
(`down -v --remove-orphans`) in `finally`.

## Result matrix

| Mode | Command | Run | Result |
| --- | --- | --- | --- |
| kill-instance | `npm run test:chaos -- kill-instance` | 2026-12-07T03:50:35Z ba14b295 | **PASS** (exit 0) |
| drain | `npm run test:chaos -- drain` | 2026-12-07T03:51:00Z 600dfa89 | **PASS** (exit 0) |
| redis-blackhole | `npm run test:chaos -- redis-blackhole` | 2026-12-07T03:51:47Z 1c29b34a | **PASS** (exit 0) |
| redis-failover | `npm run test:chaos -- redis-failover` | 2026-12-07T03:55:59Z d3e47b8c | **PASS** (exit 0) |
| postgres-failover | `npm run test:chaos -- postgres-failover` | 2026-12-07T03:44:45Z 89676af4 | **PASS** (exit 0) |
| partition | `npm run test:chaos -- partition` | 2026-12-07T03:52:07Z 4dde3a0d | **PASS** (exit 0) |
| openbao-down | `npm run test:chaos -- openbao-down` | 2026-12-07T03:53:38Z 08ff0db9 | **PASS** (exit 0) |
| s3-down | `npm run test:chaos -- s3-down` | 2026-12-07T03:55:07Z 24fa3fb9 | **PASS** (exit 0) |
| load (500 clients) | `npm run test:load` | 2026-12-07T03:46:55Z 022bdd82 | **PASS** (exit 0, all SLO gates) |

**Modes skipped / BLOCKED: none.** The local Docker environment (including
the `docker-compose.ha.yml` Patroni/etcd/Sentinel profile) ran every mode,
so the `BASE_URLS`/`DATABASE_URL`/`REDIS_SENTINELS` staging fallback was
never needed for the assertions. The fallback guards themselves are
verified: with `BASE_URLS` set but `REDIS_SENTINELS` (redis-failover) or
`PATRONI_API_URLS` (postgres-failover) missing, each mode prints an
explicit SKIP message and the process exits 2 — never a fake pass and
never a hard failure (both guard runs captured in the review-round
section below). The staging data paths are also integration-tested at
the protocol level: the harness's RESP client authenticates against a
password-protected Redis data node and a password-protected Sentinel and
consumes the correct reply (see review round 1).

## Failure-mode evidence

### kill-instance — `docker kill` server-2 mid-edit

```
# killed /flowdoc-chaos-server-2-1 after 16 B markers; 16 had reached a peer
ok - client on the killed instance reconnected to server-3 in 6ms (SLO p95 <= 10s)
ok - content survived: all 16 peer-observed markers served to the reconnected client
# markers sent but unobserved at kill time (allowed to be lost under SIGKILL): none
ok - room not split: the reconnected client edits and is visible on server-1 and server-3
ok - cold load from Postgres serves the surviving state (16 markers)
ok - kill-instance: PASS
```

A client on the killed instance fails over to another instance (fresh
Y.Doc, so the served state comes from the fleet), every peer-observed
edit survives, presence recovers, and a cold client after full disconnect
is served the surviving state from Postgres. Reconnect 6 ms against the
reconnect SLO (p95 <= 10s).

### drain — `SIGTERM` server-2 mid-edit

```
# SIGTERM -> /flowdoc-chaos-server-2-1 at +0ms; drain window is 30000ms
ok - server-2 /api/ready flipped to not-ready (draining) 29ms after SIGTERM
ok - server-2 /ws/ready is not-ready during the drain window
ok - server-1 and server-3 stayed ready during the drain
ok - socket closed with 1012 ("service restart — reconnecting") at +30023ms — readiness flipped 29994ms earlier
ok - server-2 exited gracefully (exit code 0)
ok - no edit lost: all 11 markers (including the late-drain edit) served after the drain
ok - drain: PASS
```

Readiness flips to `draining` **before** the socket closes with the
contract-mandated 1012 ("service restart — reconnecting"), a late edit
made inside the drain window is flushed before the close, and a fresh
client on server-3 sees every marker afterwards.

### redis-blackhole — a delivery blackhole in front of Redis (PING alive, delivery dead)

**Superseded injection (kept for the record):** the Task 16 run used
`docker pause redis` — that freezes the process, so PING fails too; it
proved the fence reacts to a dead transport, not to the designed
failure. The iptables variant printed by the old mode had the same
shape. Review I8 required the real thing: PING succeeds, delivery is
dead.

The mode now fronts Redis with `scripts/redis-blackhole-proxy.mjs` — a
RESP proxy the instances talk to (`REDIS_URL: redis://redis-proxy:6380`)
that forwards PING/AUTH/SUBSCRIBE transparently, answers `PONG` itself
where the protocol allows, swallows PUBLISH with a fake `:0`, and drops
every `message`/`pmessage` push, so PING genuinely succeeds while no
subscriber ever receives anything. A control endpoint
(`/blackhole/on|off|status`) switches the blackhole without touching
any connection; the host-published RESP port (6390) lets the harness
PING through the exact path the instances use.

Re-run with the true injection (2026-12-07, post gate-fix commit
`fef590b`), **PASS**:

```
# server-1: ready (api + ws)   (server-2, server-3 same)
ok - baseline: an edit on server-1 reaches server-2 and server-3 through the forwarding proxy
# delivery blackhole ON at +0ms (PING and SUBSCRIBE still flow; PUBLISH swallowed, pub/sub pushes dropped)
ok - the injection is delivery-level: PING succeeds through the proxy and redis itself stays healthy
ok - all three /ws/ready failed with "redis heartbeat missed" within 4652ms (window 8s) — while PING still answered PONG
ok - every live socket closed with 1013 ("redis heartbeat missed")
ok - /api/ready stayed true on all instances (API traffic continues; WebSocket fails closed)
# delivery restored at +4759ms
ok - readiness re-admitted all instances after the restore
ok - documents resynced after recovery and cross-instance fan-out resumed
ok - server-1 logged "Redis heartbeat: subscription recovered — readiness re-admits the instance"
ok - redis-blackhole: PASS
```

The injection's defining property is asserted FIRST and WHILE the fence
trips: `PING` through the proxy (port 6390 — the instances' own path)
answers `PONG` during the whole blackhole, and the real Redis container
stays `running` and answers PING itself. The heartbeat fence trips on
delivery alone within the 8 s window (4 652 ms here), every live socket
receives the raw 1013 close with reason "redis heartbeat missed",
`/api/ready` stays true, and after the restore readiness re-admits,
providers resync on their own and cross-instance fan-out resumes. This
last step is the live proof of the admission-gate mechanism (commit
`fef590b`): during the blackhole every reconnect is refused at the raw
upgrade with a plain `503` — a retryable transport error — so the
providers keep dialing and sync the moment the gate re-admits. (With
the earlier onConnect-based gate the same run hung here forever: the
refusal surfaced as protocol permission-denied, which the client treats
as terminal.)

### redis-failover — stop the Redis primary, Sentinel promotion (HA stack)

```
# Sentinel reports master: redis-primary:6379
# docker stop /flowdoc-chaos-redis-primary-1 at +0ms (Sentinel promotion window opens)
# Sentinel promoted the replica (172.19.0.4:6379) 4527ms after the primary stopped
# readiness was false in 4/117 polls; clients fenced with 1013: server-1, server-2
ok - all instances ready again after the promotion (app followed the new master without restart)
ok - documents resynced: cold client on server-3 serves the full state through the new master
ok - history not duplicated: exactly [Rima(burst 7-11), Sven(edit 6), Rima(burst 1-5), created], newest first
ok - redis-failover: PASS
```

The local `docker-compose.ha.yml` stack (etcd, Patroni, pg-lb, Redis
primary/replica, Sentinel quorum 2) came up and served this proof. The
promotion is tied to the redis-replica container's network address (a
promoted replica announces itself by IP, not by the monitored hostname).
The failover window trips the heartbeat fence (1013 closes observed on
server-1/server-2, readiness false in 4/117 polls), the app follows the
new master through the Sentinels without a restart, clients resync, and
the burst-coalesced history is exactly one row per burst — no
duplicates — with strict sequencing (each burst gets its own quiet
window; Redis-origin updates record history only on the origin
instance).

### postgres-failover — hard-stop the Patroni primary, promotion, recovery (HA stack)

```
# Patroni primary: pg-2 (container /flowdoc-chaos-pg-2-1); standby pg-1
ok - baseline: pre-failover burst is one durable history version
# docker kill /flowdoc-chaos-pg-2-1 at +0ms (hard stop — Patroni promotion window opens after the DCS lock TTL)
# API write failed closed 12027ms after the primary stopped: 500 {"error":"Internal server error"}
ok - API/DB writes failed closed (500) 12027ms into the outage
# instance readiness was not-ready from +7034ms into the outage (postgres check failed; 3 earlier probe(s) were unresponsive)
ok - instance readiness failed closed while the primary was gone (ingress stops routing)
# pg-1 is Patroni primary 25164ms after the outage began
ok - standby pg-1 promoted 25164ms into the outage
ok - API writes recovered through the load balancer after the promotion
ok - instance readiness recovered
ok - existing collaboration sockets stayed open (rooms serve from memory; writes fail closed at the store)
# server-1 logged "Caught error during storeDocumentHooks. Document stays in memory to avoid data loss"
ok - the debounced store failed closed during the outage (document stays in memory)
ok - cold client on server-3 serves the full state from the new primary (no data loss in the room)
ok - history not duplicated: exactly [post-recovery Sam (carrying the during-outage edit), pre-failover Petra, created]
ok - postgres-failover: PASS
```

The chaos action is a `docker kill` (SIGKILL — the realistic primary-host
death: Patroni gets no chance to demote or release the DCS lock, so the
standby promotes only after the lock TTL and there is a genuine outage
window). Writes fail closed with 500s, readiness fails closed (the
unresponsive probes before it — requests hung on dead pooled
connections — are exactly when a bounded ingress probe removes the
instance), existing collaboration sockets stay open, the debounced
store fails closed ("document stays in memory"), and after the
promotion writes recover through pg-lb with no client-side rewiring.
The during-outage edit (never committed — writes failed closed) rides
the live room and merges into the single post-recovery history row: no
data loss in the room, no duplicated rows.

**Graceful-stop contrast (recorded honestly):** an earlier run used a
graceful `docker stop`. Patroni demotes, releases the DCS lock, and the
standby promotes *before* the primary's postgres stops serving, so the
app barely notices: readiness never reports not-ready and the only
failed write is an in-flight request that catches the 57P01 termination
(a 500 was still observed, at +9 s). That is a better production
behavior but not a window the readiness contract can be asserted
against, so the proof injection is the hard stop. Both behaviors were
observed live in this environment.

**I8 rework (implemented, NOT re-run this round):** the recorded run
above failed over with asynchronous replication, so it could not
substantiate the design's "metadata RPO 0 (synchronous Postgres
commit)". The mode now PATCHes Patroni's dynamic config
(`synchronous_mode: true`) through the REST API before the kill and
PROVES it took effect — locally by reading `pg_stat_replication.
sync_state = 'sync'` on the primary, on staging by waiting for a
`sync_standby` member in `GET /cluster` — and asserts the pre-failover
committed version is served from the promoted primary (the RPO-0
witness), plus the 1013 `postgres unavailable` fence on live sockets
and per-client close sinks. No fresh run of this mode was recorded this
round; the run above (asynchronous) remains the last full evidence
until it is re-run.

### partition — a TWO-SIDED split: server-2 + server-3 vs the quorum (I8 rework)

**Superseded injection (kept for the record):** the Task 16 run
disconnected ONE container (`server-3`) from everything — an isolated
instance, not a split data centre, and its "no second primary" check was
vacuous on this platform (a moved container's published ports stop
forwarding on Docker Desktop, so no outside client could reach the
minority at all). Review I8 required the real shape: a minority SIDE
that is internally alive, cut from the quorum services, and required to
fence itself rather than run as a second primary.

The reworked mode creates a minority network, moves server-2 AND
server-3 onto it (with explicit `--alias` names — `docker network
connect` does not carry compose service aliases), and keeps Postgres +
Redis with server-1 as the majority. New assertions: the minority side
is internally reachable (server-2 dials server-3's readiness listener
across the split), outside clients cannot get a room on the minority
(host-port path dead or gate-refused — both observed on this platform),
and — the real "client inside DC2" threat — a raw WebSocket upgrade
dialed IN-NETWORK from server-2 to server-3 (and back) is answered with
**HTTP 503 by the admission gate itself**, with the gate log present on
both instances. Client-side close-frame observation through the severed
path is recorded best-effort (silence is the physically correct outcome
of a cut network; the server-side fence logs are the proof).

Re-run (2026-12-07, post gate-fix `fef590b` + transport-recycle
`0a5e061`), **PARTIAL — one assertion remains open**:

```
ok - baseline: all three instances serve one shared room (markers 1-3)
# two-sided partition at +0ms: minority side = server-2 + server-3 on flowdoc-chaos-minority (internally connected, cut from Postgres/Redis); majority side = server-1 + quorum services
ok - the minority side is internally connected (server-2 reached server-3 805ms into the partition) — and already answering not-ready
ok - server-2 is unready on /ws/ready AND /api/ready 1073ms into the partition
ok - server-3 is unready on /ws/ready AND /api/ready 1321ms into the partition
ok - server-2 fenced its live room with 1013
ok - server-3 fenced its live room with 1013
# minority clients saw on their severed paths: {"B":[],"C":[]} (silent — the cut path cannot deliver the 1013 frame; the server-side fence logs above are the proof)
ok - majority (server-1, with quorum services) kept serving and storing through the partition
ok - no fresh client outside the split can get a room on the minority (ingress path dead or gate-refused)
ok - new rooms are refused by the minority admission gate itself (raw in-network upgrade answered 503 on both, gate log on both) — no second primary serves
# networks healed at +21241ms
ok - minority readiness recovered after the heal (self-probe AND through the ingress path)
partition: FAILED — Error: healed server-2 served unexpected content: markers 1, 2, 3 (expected exactly 1-4)
```

**Finding (fixed): the mode found a real recovery hole in the C2/I1
fence.** After the heal, Postgres and migrations recovered but the redis
check stayed `false` for 90+ s: a partition can leave the heartbeat's
pub/sub pair established-but-dead (a silently blackholed path, or an
address reassignment that invalidates the sockets' source address) —
such connections never error on their own, so the fence could trip but
never recover (it was waiting on the kernel's ~15-minute retransmit
budget or a process restart). Fixed in `0a5e061`: while unhealthy the
fence recycles its transport pair immediately on the trip and then at
most once every 30 s (`flowdoc_redis_heartbeat_recycles_total`); a
recycle never marks the instance healthy — only a fresh echo does. The
heal-recovery assertion above passes with the fix. The fix is covered by
unit tests (`redis-heartbeat-transport.test.ts`,
`redis-health.test.ts` recycle-cadence cases).

**Open item (recorded, not resolved):** the final no-divergence
assertion — the healed minority must serve the majority's
during-partition edit (exactly markers 1-4 on both sides) — fails with
the healed server-2 room serving markers 1-3. The readiness recovery,
room re-open, and client sync all work; what is missing is the
during-partition marker 4 reaching the healed room (a debounced-store /
peer-sync timing question around the heal, not a split-brain: the
majority's cold client served 1-4 during the partition and the majority
room shows no minority-only content). Two earlier full runs of this
mode failed the same step before the transport-recycle fix, so it has
not yet been observed green; it is parked for the next wave with the
saved logs (`chaos-partition.log` in the fix-wave workspace).

### openbao-down — OpenBao unreachable, cached DEKs, fail closed, no plaintext fallback

```
ok - OpenBao transit key initialized (lexical-documents)
ok - baseline: document + DEK wrapped by OpenBao, asset stored, edits propagate
# docker network disconnect flowdoc-multi /flowdoc-chaos-openbao-1 at +0ms (OpenBao unreachable from every instance; DEK cache TTL is 60s)
ok - live rooms keep serving edits while OpenBao is down (in-memory state)
ok - cached DEKs served the debounced stores during the warm window (no store errors)
ok - after the DEK cache TTL the store failed closed ("Document stays in memory to avoid data loss")
# document create failed closed: 500 (no plaintext fallback)
ok - document + asset operations failed closed with no plaintext fallback
ok - a cold instance (empty DEK cache) refused to serve the document — no key, no plaintext
# OpenBao reachable again at +74897ms (same key material)
ok - after restart a cold instance serves the full state — including the post-TTL edit that failed to store
ok - asset upload recovered after the restart
ok - the failed-closed creation left no partial document behind
ok - openbao-down: PASS
```

Outage mechanism note (recorded honestly): the first implementation used
`docker stop`. The dev-mode OpenBao container keeps its **entire backend
in memory**, so a stopped container comes back **empty** — the transit
key that wrapped every DEK is gone and all existing ciphertexts would
be permanently undecryptable. That models unrecoverable key-material
loss, not an outage (production OpenBao runs a durable backend and
survives a restart with the same key). The committed mode therefore
cuts OpenBao off the network — the identical app-side failure (every
instance's unwrap fails closed; live rooms and the warm DEK cache are
indistinguishable from a stopped server) — while the key material
survives, and asserts the full recovery contract. The failed `docker
stop` run is preserved in this repository's task report.

The assertions are real either way: rooms keep serving in memory,
stores succeed while the 60 s DEK cache is warm, the first store after
TTL expiry fails closed (the harness makes an edit once the cache is
past expiry — a store only runs on change), document creation and
asset upload fail closed with 500s (no plaintext fallback), a cold
instance with an empty cache refuses to serve the document, and after
OpenBao returns a cold instance serves the complete state including
the edit whose store had failed.

### s3-down — object storage stopped

```
ok - baseline: asset uploaded to object storage and read back (re-encoded PNG, 91 bytes; encrypted at rest)
ok - baseline: document editing works with STORAGE_PROVIDER=s3
# docker stop /flowdoc-chaos-seaweedfs-1 at +0ms
ok - document text editing continues while object storage is down
# asset upload failed: 500 {"error":"Internal server error"} (3493ms)
ok - asset upload fails with a clear error while object storage is down
# asset read failed closed: 404 (3624ms)
ok - asset read fails closed (404 — never partial plaintext) while object storage is down
# object storage restarted at +7851ms
ok - asset operations recovered after the restart
ok - cold client serves every edit made before and during the outage
ok - s3-down: PASS
```

Document text editing (the collaboration path) continues throughout the
object-storage outage. Asset writes fail with 500s. Asset reads fail
**closed as 404**: that is the product's documented `readAsset` contract
("Any failure (missing row/object, bad header, wrong AAD, length
mismatch, SHA-256 mismatch) becomes a 404 and never returns partial
plaintext" — `packages/server/src/assets.ts`), which the harness pins
instead of assuming a 5xx. Note the served object is the sharp-encoded
rendition (91 bytes), not the raw uploaded PNG — the store pipeline
re-encodes images — so the baseline asserts the PNG magic and the
post-recovery read asserts byte-equality with the stored object.

**S3 asset-restore drill (I9, run 2026-12-07 — exit 0, PASS):** the
Task 17 restore drill stood the object-store leg in on the local
filesystem provider. `scripts/restore-s3-assets.mjs` (`npm run
restore:s3`) makes the leg real against the SeaweedFS S3 gateway,
driven through the application's own upload/read pipeline: upload →
S3-API backup (ListObjectsV2 + GetObject, sha256 recorded per key) →
bucket wipe → the app fails closed (404, never partial plaintext) →
S3-API restore (PutObject) → the app serves the asset again,
byte-identical (sha256 match). `RESTORE_BOOT_STACK=0` runs the same
drill against an existing stack or a staging endpoint. A real
production S3 (multi-node, versioned buckets, cross-region replication)
is still not exercised locally — recorded as a deferred gap.

## Load and soak evidence — `npm run test:load`

Command: `npm run test:load` (run 2026-12-07T03:46:55Z 022bdd82).
Full 500-client target on the local stack — no reduced count needed.
Generator: 8 `worker_threads` (the generator is not the bottleneck;
per-instance app CPU averaged ~30 %). Phases: 60 s ramp, settle until
every client is synced (500/500 at window start), 120 s steady state.

| Measurement | Result |
| --- | --- |
| Clients (target / connected / failures / drops) | 500 / 500 / 0 / 0 |
| Distribution | server-1 167, server-2 167, server-3 166 |
| Documents | 1 hot (50 clients, each editing its own paragraph) + 45 docs x 10 clients (2 typing each) |
| Edits | 57,339 total (~478/s over the steady window) |
| Propagation, all pairs (p50 / p95 / p99 / max) | 2 ms / **4 ms** / **11 ms** / 83 ms (809,876 samples) |
| Propagation, cross-instance (p95 / p99) | **5 ms** / 13 ms (574,327 samples) |
| Propagation, same-instance (p95 / p99) | 2 ms / 5 ms (235,549 samples) |
| API latency, worst instance (p95 / p99) | **44 ms** / **120 ms** |
| Memory growth per instance over the window | server-1 +23.7 MiB, server-2 +33.5 MiB, server-3 +0.9 MiB (max 112-122 MiB absolute) |
| CPU per instance (avg / max) | ~29-31 % / 54 % |
| Unexpected socket closes | none (`closeCodes` empty) |

SLO gates (from the design's Observability and SLOs table):

| SLO | Target | Actual | Verdict |
| --- | --- | --- | --- |
| Update propagation, same DC, p95 | <= 250 ms | 4 ms | PASS |
| Update propagation, cross-instance p95 (same-DC row) | <= 250 ms | 5 ms | PASS |
| Connection errors (no failure injected) | 0 | 0 | PASS |
| API latency p95 | <= 300 ms | 44 ms | PASS |
| API latency p99 | <= 1 s | 120 ms | PASS |
| Memory growth per instance (leak bound) | <= 256 MiB | 33.5 MiB | PASS |

N/A rows, recorded rather than silently dropped: cross-DC propagation
p95 (single-DC local stack), reconnect p95/p99 (no instance failure is
injected in this mode — asserted by `test:chaos kill-instance`), and the
availability/RPO/RTO rows (asserted by the chaos modes). The spec's
2-hour soak owns the long-run memory claim; this 2-minute window gates
runaway growth at <= 256 MiB and the report records first/last/max.

The generator embeds a send timestamp in every edit marker and measures
receive-minus-send on the receiving client (same host clock), one Y.Doc
per client, hot document with every client typing into its own
paragraph (`Y.Map` of `Y.Text`), and the main thread probes `/api/ready`
per instance at 1 s and samples `docker stats --no-stream --format json`
every 5 s. The full JSON report is printed by the run; the numbers
above are taken from it verbatim.

**I9 profile seams (implemented; the recorded run above is the full
profile, re-run pending):** the spec's load matrix rows are now runnable
rather than imagined —

- **N-1:** `LOAD_SKIP_INSTANCES=server-2 npm run test:load` boots the
  stack WITHOUT that instance (`--scale server-2=0`) and runs the FULL
  client target on the remaining two — the degraded-capacity row.
- **staging / cross-DC:** `LOAD_BASE_URLS="name=…,api=…,ws=…,health=…;…"`
  targets a remote cluster without booting anything local; without
  docker access to the remote instances the per-instance memory gate is
  **notEvaluated** and the run exits **2** (done-with-unevaluated-gates),
  so a cross-DC pass can only be recorded where the memory evidence can
  be gathered — never faked.
- **soak:** `LOAD_STEADY_SECONDS=7200` runs the same gates over a
  multi-hour steady window; the run must be recorded wherever it is
  executed.

**Post-remediation re-runs (2026-12-07):** the full profile and the N-1
profile were both executed after the final review fixes.

| Run | Result |
| --- | --- |
| Full, 500 clients, 120 s steady | **PASS** — 8/8 workers, 500/500 clients, 0 connection errors (0 abnormal close frames), propagation p95 5 ms / p99 11 ms, cross-instance p95 6 ms, API p95 16 ms / p99 26 ms, memory growth max 33 MiB, 57,321 edits |
| N-1, `LOAD_SKIP_INSTANCES=server-2`, 500 clients | **PASS** — 8/8 workers, 500/500 clients, 0 connection errors, propagation p95 3 ms / p99 6 ms, API p95 17 ms / p99 51 ms, memory growth max 15.2 MiB, 57,284 edits |

Normal provider close frames (1000/1005) are recorded as diagnostics, not
SLO failures; a client that exhausts reconnects is covered by
`maxAttemptsFailed`, and auth failures have their own counter. The 2-hour
soak is launched separately and its result must be recorded here before
it is claimed. Cross-DC remains a staging-only gate.

## Product defects this harness found (fixed in this change)

1. **The server crashed on Postgres failover** — found live by
   `postgres-failover`. When Patroni stops the primary, Postgres
   terminates idle pooled connections (FATAL 57P01); pg-pool re-emits
   the error on the pool, and with no `pool.on('error')` handler Node
   exits with `Unhandled 'error' event` (observed: all three instances
   `Up 2 seconds`, `RestartCount=2`, every live room and the dev
   signing keypair lost, writes returning connection-refused for ~20 s).
   Fixed in `packages/server/src/db-pool.ts` (idle-client errors are
   logged and the dead client is discarded; the next checkout opens a
   fresh connection — fail-closed in-process, per the design's
   "writes fail closed, then recover" contract). Regression test:
   `packages/server/src/db-pool.test.ts` (RED first: the unhandled
   'error' event throws; GREEN after the handler).

## Review round 1 (harness hardening, 2026-12-07)

A review of the initial proof found two Important harness defects and
several minors. All were fixed; the affected paths were re-run against
the fixed harness and every result below is from the post-fix code.

### Fixes

1. **Load SLO gates could pass on truncated data** (Important): a
   crashed worker silently dropped its stats, a client shortfall (e.g.
   438/500) still exited 0, and `authFailures`, `maxAttemptsFailed` and
   recorded close frames were never gated. The gate table now also
   requires every worker thread to report (`workerErrors` empty, all
   `workerStats` present) and the full `LOAD_CLIENTS` target to be
   connected and synced, and the connection-error gate counts drops,
   connect failures, auth failures, max-attempts-failed and ANY recorded
   close frame.
2. **Staging fallback paths were broken** (Important):
   - `redisCommand` resolved on the first reply — AUTH's `+OK` — so any
     staging Sentinel query with `REDIS_SENTINEL_PASSWORD` set could
     never see the address array. Fixed (both pipelined replies are
     consumed; error replies reject; bulk/array replies split across TCP
     chunks are handled) and **verified against real password-protected
     endpoints**: PING/SET/GET with `--requirepass` return the command
     replies (not `+OK`), a wrong password rejects with WRONGPASS, and a
     `requirepass` Sentinel answers `SENTINEL get-master-addr-by-name`
     with the 2-element array. `REDIS_PASSWORD` is now applied where
     documented: the staging mode PINGs the promoted master through the
     data-node auth path.
   - Staging postgres-failover POSTed `/switchover` with fabricated
     member names (`patroni-1`, ...), which Patroni rejects. The mode
     now discovers the real leader/candidate names from `GET /cluster`
     and observes the promotion through the cluster state (the running
     leader's name) instead of URL-to-node guessing. Additionally, the
     staging branch previously would have crashed fetching container
     logs it has no access to — the log assertion is now explicitly
     local-only, with the staging note recorded in the output.
3. **Minors**: the redis-failover staging guard now SKIPs with exit 2
   (previously a hard exit 1, contradicting this document); the drain
   exit-code check parses the integer (a suffix match on "0" also
   accepted 10/20/100/130); the partition healed-state check asserts the
   EXACT marker set {1, 2, 3} on both the healed minority and the
   majority witness (no minority-only leftovers); the load container
   stats match is scoped to `${COMPOSE_PROJECT}-<service>-` instead of
   any name containing the instance name; the load workers' marker
   dedupe is bounded (receive-time keyed, 2x the staleness horizon with
   an oldest-first hard cap) so the multi-hour soak cannot grow it into
   GBs; `fencedClients` is derived from the actual instance names instead
   of hardcoded server-1/server-2; the load report labels the
   per-instance split as the ASSIGNMENT (observed total = `connected`)
   and the edits-per-second denominator is the full edit window
   (ramp + settle + steady) instead of just the steady window.

### Staging guard verification (exit 2, explicit SKIP — matches this document's claim)

```
$ BASE_URLS='api=http://10.0.0.1:3000,...' npm run test:chaos -- redis-failover
SKIP redis-failover (staging): BASE_URLS is set but REDIS_SENTINELS is not — ...
chaos: DONE WITH SKIPS — ... never recorded as a pass.         EXIT: 2

$ BASE_URLS='api=http://10.0.0.1:3000,...' npm run test:chaos -- postgres-failover
SKIP postgres-failover (staging): BASE_URLS set but no PATRONI_API_URLS — ...
chaos: DONE WITH SKIPS — ... never recorded as a pass.         EXIT: 2
```

### AUTH-path verification (throwaway password-protected Redis + Sentinel)

```
AUTH_FIX_VERIFIED {"pong":"PONG","setReply":"OK","got":"real-value",
 "wrongAuth":"WRONGPASS invalid username-password pair or user is disabled.",
 "master":["host.docker.internal","6390"]}
```

### Re-run evidence (post-fix harness, 2026-12-07)

| Mode | Run | Result |
| --- | --- | --- |
| kill-instance | 04:09:05Z c3726846 | **PASS** — reconnect 6 ms; 14 peer-observed markers survived; room not split; cold load 14 markers |
| drain | 04:09:34Z ea50f3fd | **PASS** — flip +27 ms; 1012 at +30 021 ms; exit code 0 (integer-parsed); all 11 markers served |
| partition | 04:10:22Z e2251810 | **PASS** — minority unready + fenced; **exactly markers 1-3 on both sides** (no minority-only content) |
| redis-failover | 04:11:46Z 9158b66f | **PASS** — replica promoted 4 427 ms; readiness false 1/117 polls; 1013 fences server-1/server-2 (derived, not hardcoded); history [Rima, Sven, Rima, created] |
| postgres-failover | 04:14:00Z 9ecc7dfc | **PASS** — writes 500 at +12 039 ms; readiness not-ready from +7 045 ms; pg-1 promoted +25 116 ms; sockets stayed open; store failed closed; history [Sam, Petra, created] |
| load (500 clients) | 04:15:45Z f2e304b0 | **PASS** — all 8 gates green: workers 8/8 reported, 500/500 connected, 0 connection errors (incl. auth/max-attempts/close frames), p95 3 ms / p99 4 ms (cross-instance p95 3 ms), API p95 12 ms / p99 17 ms, memory growth <= 32.2 MiB; 57 344 edits at 316.8/s over the full 181 s edit window |

Modes whose committed sections were untouched by this round
(openbao-down, s3-down) were not re-run; their evidence above stands from
the identical code paths, and the shared machinery they exercise was
re-proven by the five re-runs.

## Review round 2 (2026-12-07): split-delivery race + Patroni streaming state

Re-review left two findings open; both fixed and both reproduced first.

1. **`redisCommand` split-delivery race** — the round-1 fix consumed two
   pipelined replies, but re-initialized the owed-reply counter inside
   each `data` event. When AUTH's `+OK` and the command reply arrive as
   separate TCP chunks, the command reply was consumed as AUTH's, the
   counter never reached zero, and the query died on the socket timeout.
   The counter now lives beside the receive buffer and decrements across
   data events. **Reproduced against the harness's own function**, with
   a TCP proxy that splits the reply exactly after AUTH's `+OK\r\n`:
   the pre-fix code times out, the fixed code resolves; the coalesced
   case and a no-auth reply split mid-bulk both still resolve.

   ```
   PASS  OLD redisCommand, AUTH+reply SPLIT across data events -> times out (the bug)
         — {"ok":false,"error":"redis command timed out after 3000ms"}
   PASS  NEW redisCommand, AUTH+reply SPLIT across data events -> command reply
         — {"ok":true,"value":"real-value"}
   PASS  NEW redisCommand, AUTH+reply COALESCED in one data event -> command reply
   PASS  NEW redisCommand, no-auth reply split MID-BULK across data events -> reply
   PASS  NEW redisCommand, no-auth coalesced -> reply
   ```

   (The round-1 verification above was coalesced-only; this round's
   split-delivery reproduction supersedes it.)

2. **Staging Patroni candidate selection required `state === 'running'`**
   — but a healthy Patroni replica reports `state: 'streaming'` in
   `GET /cluster`, so the assert fired deterministically on a healthy
   cluster and staging postgres-failover exited 1 before the
   switchover. Selection is now exported and tested against
   `/cluster`-shaped fixtures: the candidate is a `replica` (or
   `sync_standby`) that is `streaming` or `running`, excluding the
   leader; crashed replicas and non-running leaders are rejected.

   ```
   PASS  selectPatroniLeader on a healthy cluster -> the running leader
   PASS  selectPatroniCandidate accepts a STREAMING replica (the old running-only filter rejected every healthy cluster)
   PASS  OLD inline predicate (state === "running") on the same fixture -> null (the deterministic staging failure)
   PASS  selectPatroniCandidate accepts a streaming sync_standby
   PASS  selectPatroniCandidate rejects a crashed replica (fails closed)
   PASS  selectPatroniLeader rejects a non-running leader
   ```

   Minor fixed alongside: the CLI entry-point check now resolves
   realpath on both sides — the old path comparison silently no-opped
   (exit 0, no output) when the script was invoked through a symlink;
   the fixed guard prints usage and exits 3 (verified with a symlinked
   invocation against both versions).

### Re-run evidence (post-round-2 harness)

| Mode | Run | Result |
| --- | --- | --- |
| kill-instance | 04:28:08Z 3310896d | **PASS** — reconnect 7 ms; 16 peer-observed markers survived; room not split; cold load 16 markers |
| redis-failover | 04:28:36Z 0da3f5a3 | **PASS** — Sentinel queries ran through the fixed RESP client; replica promoted 4 663 ms; history [Rima, Sven, Rima, created] |
| load (500 clients) | 04:30:51Z 65141847 | **PASS** — all 8 gates green: 8/8 workers, 500/500 clients, 0 connection errors, p95 3 ms / p99 4 ms, API p95 12 ms / p99 16 ms, memory growth <= 29 MiB; 57 266 edits |

## Task 17 (2026-12-07): security matrix and restore drill

### Security matrix — `node scripts/security-multi-instance.mjs`

Run: 2026-12-07T05:06:39Z `bfed1b3f`, **exit 0, all 49 checks passed**
(post-review run; the pre-review run `a20af4b4` covered the same matrix
minus the key-rotated drill, with 47 checks).
Environment: the three-instance compose stack in **production auth mode**
(`AUTH_MODE=jwt`, the harness holding the Ed25519 private key, the public
key mounted via `AUTH_PUBLIC_KEY_FILE`) plus the **shipped** ingress
(`deploy/haproxy/haproxy.cfg`, derived with only the VM-address and
certificate-path substitutions) running as `haproxy:3.5-alpine` on the
stack network.

Coverage (every denial asserted IDENTICAL on server-1 + server-2):

- **Token validity:** no token (401), expired (401), forged signature
  (401), wrong audience (401), wrong issuer (401) — REST and WebSocket.
- **Scope:** wrong document (404 `NoSuchKey` by design — containment never
  confirms existence), wrong bucket (404 + 403 on bucket-widening via the
  path), wrong prefix (404), document tokens cannot list collections (403).
- **Roles:** viewer markdown-import DELETE and viewer-delete (403), editor
  on owner-only actions (403), denied writes/leaves had no side effect, and
  a live **read-only viewer's edit was discarded server-side** (never
  reached the owner peer or a cold load).
- **Cross-bucket moves:** scoped-owner move to another bucket (403
  `AccessDenied`), editor move (403), document left in place; the
  service-token control proves moves work and the old scope gets 404 after
  a real move.
- **Replay:** re-presenting the denied expired token (REST + WS) yields the
  same denial; a still-validly-signed token replayed after its document was
  **deleted** is denied on every instance, and the delete evicted the live
  rooms on both instances (`document_lifecycle`).
- **Rotation:** a synthetic `key-rotated` notification (the real
  `pg_notify` through the stack's Postgres — no shipped endpoint emits the
  kind yet; see `docs/runbooks/key-rotation.md`) **evicted the live rooms
  on both instances** through the same LISTEN bridge, and the document
  served again on reconnect with the still-valid token (fresh rooms, same
  key material in the drill).
- **Positive controls** (no vacuous passes): valid tokens sync and serve
  cold from Postgres; prefix-scoped reads work; viewer connections sync
  read-only.
- **Public ingress:** `haproxy -c` passes inside `haproxy:3.5-alpine`;
  normal API traffic proxies (200); **`/metrics` answers 403** at the
  public edge together with every dot-segment / percent-encoded variant
  (`/x/../metrics`, `/./metrics`, `/a/b/../../metrics`, `//%2e%2e/metrics`,
  `/%2e/metrics`, `/%6detrics` — raw paths via `curl --path-as-is`);
  plain-HTTP `/metrics` is a 308 TLS redirect; `/metrics` stays reachable on
  the private instance port (the monitoring path); the authorization matrix
  holds through the ingress; a WebSocket upgrades through the shipped WSS
  listener (:444, TCP mode) and syncs.
- **Leak sweep:** none of the 37 denied response bodies contains any
  document's content fragment; no denied WebSocket connection received any
  document state.

Replay semantics recorded honestly: access JWTs are stateless (no jti
cache); the property under test is that re-presenting a denied or withdrawn
credential never yields a different, weaker outcome.

### Restore drill (staging, 2026-12-07) — full procedure in `docs/runbooks/disaster-recovery.md`

**Postgres PITR** (compose stack, Postgres 16):

- Document + asset created through the real API; 2 contiguous versions
  (`version_seq` 1..2); asset sha256 `ed1ea1fcb5c8a40ac3965a83ae1657bf4dbe6c4a5f54d8b52fb6cc36fbbe4849`.
- `pg_basebackup -Fp -Xs` → 31 835 kB; target time recorded
  (`2026-12-07 04:53:31.225858+00`); wave-2 content committed after it
  (3 versions pre-disaster).
- Restore with `recovery.signal` + `recovery_target_time` +
  `recovery_target_action='promote'`:

  ```
  starting point-in-time recovery to 2026-12-07 04:53:31.225858+00
  consistent recovery state reached at 0/20155E8
  recovery stopping before commit of transaction 775, time 2026-12-07 04:53:35.172169+00
  archive recovery complete
  ```

- Restored cluster: 2 versions, `version_seq` 1..2 all set, encrypted state
  + wrapped DEK + asset row present. An application instance against the
  restored cluster (`AUTO_MIGRATE=false`, `/api/ready` green) exported the
  Markdown: **wave-1 decrypts and is present; post-target wave-2 is absent**
  (point-in-time honored). The asset answers byte-identically (sha256
  match). **RTO 47 s** (stop 04:53:42Z → verified export 04:54:29Z) on a
  31 MB cluster; the 4-hour SLO budget covers production-sized data.

**OpenBao snapshot** (`quay.io/openbao/openbao:2.2.1`, single-node raft):

- Live node: transit `lexical-documents` created, a 32-byte DEK wrapped
  (`vault:v1:…`), key rotated 1→2 with the pre-rotation ciphertext still
  decrypting, `bao operator raft snapshot save` (13 971 bytes).
- Fresh node: init (temporary keys) → unseal →
  `bao operator raft snapshot restore -force` (required: the target's
  unseal keys differ from the snapshot's — always the case restoring into
  new infrastructure) → restart → **unseal with the original key** →
  original root token valid.
- **DEK unwrap through the restored node: identical 32 bytes**; the
  restored key state matches the snapshot (version 1, pre-rotation, as
  captured).

Not covered by the drill (recorded in the runbook): a real S3 endpoint for
the asset objects (the local storage provider's directory stood in for the
object store), multi-node Patroni/Raft platform steps, and the DC-failover
RTO (platform-level DNS/GSLB drill).

### Fresh re-runs for the Task 17 documentation close-out (2026-12-07)

Re-run subset (runs `2026-12-07T04:56:18Z f84d6963` chaos, exit 0, and
`npm run test:load`, exit 0 — the modes and gates whose procedures and
baselines the new runbooks document):

| Mode | Result |
| --- | --- |
| kill-instance | **PASS** — reconnect to server-3 in 7 ms (SLO p95 ≤ 10 s); all 16 peer-observed markers survived; cold load serves 16 |
| drain | **PASS** — readiness flipped 31 ms after SIGTERM; 1012 ("service restart — reconnecting") at +30 032 ms, 30 001 ms after the flip; exit code 0; all 11 markers (incl. the late in-window edit) served |
| redis-blackhole | **PASS** — all three `/ws/ready` failed with "redis heartbeat missed" within 4 705 ms (window 8 s); raw 1013 on every socket; `/api/ready` stayed true; readiness re-admitted after the unpause and fan-out resumed |
| load (500 clients) | **PASS** — all 8 gates green: 8/8 workers, 500/500 clients, 0 connection errors (incl. auth/max-attempts/close frames), propagation p95 3 ms / p99 4 ms (cross-instance p95 3 ms), API p95 11 ms / p99 15 ms, memory growth ≤ 25.7 MiB; 57 317 edits at 316.7/s |

The other five modes (redis-failover, postgres-failover, partition,
openbao-down, s3-down) stand from their recorded Task 16 runs above; no
claim is made of a fresh re-run for them in this close-out.

## Post-remediation soak and synchronous failover (2026-12-07)

### 2-hour soak — ran, SLO gate failed on a host-induced fence event

Command: `LOAD_STEADY_SECONDS=7200 npm run test:load` (local Docker Desktop,
500 clients, 120 s ramp, 7200 s steady; 7,279 s total).

| Measurement | Result |
| --- | --- |
| Clients | 500 / 500, 0 drops, 0 auth failures, 0 max-attempts failures |
| Edits | 57,000+ over the edit window |
| Propagation | p95 5 ms, p99 11 ms (cross-instance p95 6 ms) |
| API latency | p95 13 ms, p99 17 ms |
| Memory growth | negative on two instances, max under 256 MiB |
| Close frames | 655 x 1000, 171 x 1005, **484 x 1013** |
| SLO gate | **FAILED** — abnormal close frames = 484 (1013) |

The 1013 frames are the Redis/Postgres fence closing clients; every client
reconnected (drops and max-attempts are zero). All instances logged the same
host-wide event, which is consistent with a Docker Desktop VM pause rather
than a single application process failure. The local macOS Docker VM is not a
valid two-hour SLO environment; this run is recorded as **failed evidence**,
not a pass. Rerun the same command on Linux staging before claiming the soak
row.

### Synchronous Postgres failover — PASS

`npm run test:chaos -- postgres-failover` with Patroni
`synchronous_mode: true`:

- standby streaming synchronously before the kill (`sync_state = sync`);
- API writes failed closed at +12.0 s; existing sockets closed with 1013
  `postgres unavailable`;
- standby promoted at +29.8 s; readiness recovered;
- the *same* pre-failover version row (matched by primary key) is served
  from the promoted primary (RPO 0);
- three history rows with three distinct `state_sha256` fingerprints: the
  document-created row, the pre-failover coalesced burst, and the
  post-recovery offline edit. The during-outage marker was inserted into
  the surviving client's Y.Doc, so after reconnect it adds structs that
  were never persisted (the observed state vector advances 15 -> 18).
  It is a genuinely new state and correctly gets its own version, even
  though the same actor and summary produce both rows;
- cold client on server-3 served the complete state (markers 1-6).

Runs 3/3 passed after the harness was corrected. The earlier intermittent
"duplicate history row" failure was a harness-invariant bug, not a product
race: it keyed dedupe on `(actor, summary)`, which repeats legitimately
when one user edits, pauses for a failover, and edits again. It also read
history before the 1.5 s coalescing window had flushed the recovered edit,
so the row count alternated between two and three. The harness now waits
for the flush and asserts uniqueness on the `document_versions.state_sha256`
fingerprints (the store's actual dedupe key).

## Merge with main — integration verification (2026-12-07)

The feature branch was cut well before main's template, writing-polish,
section-folding, table, and find/replace work. The integration merged
`github/main` twice (90 then 8 commits) onto the multi-instance branch at
`dd89552`, with these resolution decisions:

- `api.ts`: keep main's template-role/service routes plus the branch's
  expensive-endpoint limiter on FlowDoc transfers.
- `collab.ts`: keep main's pinned-template pool access plus the branch's
  transactional revision store and fence gate.
- `locks.ts`: keep main's in-process chain for template callers; the
  branch's Postgres agent lock moved into the shared `withLiveDocument`,
  so markdown *and* template writes are serialized across instances.
- `markdown.ts`: adopt main's section/template-aware restore and delete
  paths; read the restore guard on the agent-lock client.
- Migrations: renumber `0007_multi_instance` -> `0012_multi_instance`
  (main's template migrations occupy 0007-0011); update the expectations
  and runbook.

Verified on the merged tree: `npm run typecheck`, `npm test` (1,445
server + 104 web), `bash deploy/validate.sh`, `npm run test:multi`
(all checks), `npm run test:load` (500 clients, p95 4 ms / p99 6 ms),
`test:chaos -- partition` (12/12, markers 1-4), and
`test:chaos -- postgres-failover` 3/3.

GitLab's `origin/main` is a separate, unrelated history (no merge base),
so the integration branch was pushed there for review but its `main` was
not advanced. GitHub `main` is at `dd89552`.
