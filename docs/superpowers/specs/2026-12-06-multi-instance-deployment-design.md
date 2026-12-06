# Multi-instance FlowDoc deployment: no-affinity rooms and failure resilience

**Status:** proposed (approach A; C retained as a future seam)
**Date:** 2026-12-06
**Related:** ADR 0004, ADR 0013, ADR 0019, ADR 0020, ADR 0021
**Supersedes for deployment:** ADR 0020's document-affinity recommendation is
retained as the fallback if Redis fan-out proves unsuitable; this design chooses
shared rooms with Redis fan-out instead.

## Intent

FlowDoc must run as several application instances with one live copy of each
document visible to every connected editor. A client may connect to any healthy
instance, and a reconnect may land on a different instance. No load balancer
cookie, session affinity, or document-to-instance routing table is required.

The deployment starts on three VMs, then moves to Nomad across two data centres
with a third witness data centre. The target is up to **500 concurrent editors**.
Postgres and open-source Redis are HA, multi-AZ, on-premises services.

The same design must survive:

- an application instance crashing or being replaced during a deploy;
- Redis failover;
- Postgres failover;
- loss of one data centre;
- a network partition between the two application data centres;
- OpenBao or object-storage unavailability without silent data corruption.

This document is the design; the implementation plan follows separately.

## Goals

- Any instance can accept any document connection. Reconnects can land
  anywhere.
- Users on different instances editing the same document see each other's
  updates and presence.
- Postgres remains the source of truth. Redis is transport, not storage.
- Exactly one durable snapshot writer and at most one history row per document
  revision, coordinated with Postgres locks rather than Redis locks.
- A single instance failure costs at most the current debounce window of
  history and, when no client survives, at most a few seconds of document
  content. A surviving client recovers the content.
- Graceful shutdown drains connections, flushes state, and does not lose
  acknowledged edits.
- The system fails closed rather than splitting a document across isolated
  instances.
- Every claim above is proved by automated multi-instance, failure-injection,
  load, security, and restore tests.

## Non-goals

- Multi-region active-active writes or per-customer data residency.
- Zero-loss durability of every Yjs update independent of client state. That
  is approach B in the discussion and requires a durable update log and
  per-update acknowledgement; it is out of scope.
- Redis Cluster. At 500 editors, Sentinel-managed Redis/Valkey is sufficient.
- NATS, Kafka, or a custom Yjs provider.
- Document affinity as the primary routing model.
- Replacing the existing FlowDoc import/export quotas or archive format.
- Building a control plane for on-prem customer installations.

## Constraints and assumptions

- Three application VMs initially; each runs the Node server (API + Hocuspocus).
  Postgres, Redis, OpenBao, and S3-compatible storage are separate HA services.
  If the three VMs are also expected to host data services, that is a different
  topology and must be decided before implementation.
- Later, Nomad servers run in DC1, DC2, and a witness DC; Nomad clients run in
  DC1 and DC2 only. The witness carries quorum services, not application
  traffic.
- Postgres is primary in one DC with a synchronous standby in the other;
  failover is automatic. A witness/quorum service prevents split brain.
- Redis is open-source (Valkey or Redis OSS) with Sentinel, TLS, and ACLs.
  It is not the source of truth.
- OpenBao is an HA Raft cluster; object storage is S3-compatible and replicated.
- Authentication is JWT in production (`AUTH_MODE=jwt`); dev mode is forbidden.
- The ingress supports WebSocket upgrades and does not require cookies.
- Network latency between DCs is assumed to be low single-digit milliseconds;
  the design must be measured, not assumed.

### First multi-instance cutover

The current single-instance version has no Redis subscription, no state vector,
and no Postgres document lock. A mixed-version window would therefore allow a
v1 blind `UPDATE` to land after a v2 vector-aware write, leaving `state` and
`state_vector` inconsistent, and would still split rooms because v1 cannot
subscribe to v2's Redis channel.

**Preferred decision:** the first cutover is a stop-the-world maintenance
window. Drain all v1 instances, run migration `0007`, then start v2. Mixed
v1/v2 collaboration is not supported. A zero-downtime cutover would need a
separate compatibility epoch and fencing design; it is not part of this plan
unless the maintenance window is rejected.

## Current state

The server is single-process in the following places:

| Area | Current behaviour | Multi-instance consequence |
| --- | --- | --- |
| Hocuspocus rooms | One process owns each live `Y.Doc` (`collab.ts`) | Separate rooms and split edits |
| Snapshot store | Debounced full-state `UPDATE documents` (`db.ts`) | Last writer wins; stale instance can regress state |
| History | In-process timers and snapshots (`history.ts`) | Duplicate versions from every instance |
| Agent writes | In-process `Map` chain (`locks.ts`) | Concurrent imports on different instances interleave |
| DEK cache | Per-process, 60s TTL (`crypto-cache.ts`) | Deletion/rotation can leave stale keys on peers |
| FlowDoc import/export leases | Postgres-backed (`flowdoc/concurrency.ts`) | Already shared; keep |
| Migrations | Postgres advisory lock (`migrations.ts`) | Already safe; keep |
| Health | `/api/health` checks only `SELECT 1` | No readiness or drain signal |
| Rate limiting | None at the edge or app | Multi-instance abuse is unbounded |

## Approaches considered

### A. Shared rooms with Redis fan-out — chosen

Any instance may host any document. The Hocuspocus Redis extension publishes
Yjs updates and awareness on a per-document channel. Instances that have the
document open apply the updates and forward them to their clients. Postgres
locks coordinate snapshot, history, and agent writes.

- Matches no-affinity routing.
- Reconnect anywhere works.
- Redis is a correctness dependency only for liveness of cross-instance
  collaboration; Postgres resolves conflicts durably.
- A hot document costs one copy of each update per instance that has it open.

### B. Document affinity without Redis — rejected

The ingress consistently routes each document ID to one instance. That instance
is the only live room and the only writer.

- No Redis dependency and simpler single-writer logic.
- Conflicts with "any instance, reconnect anywhere".
- Requires a routing table, rebalancing, and redirect on reconnect.
- A hot document is pinned to one instance.
- Failure recovery is slower and more manual.

### C. Fan-out with an elected document owner — future seam

Redis still carries updates, but one instance holds a per-document lease and is
the only instance allowed to persist, record history, or run agent writes.
Others forward updates and stand by.

- Avoids duplicate persistence/history work and lock contention.
- Adds lease renewal, fencing tokens, failover, and split-brain handling.
- Premature at 500 editors unless measurements show contention.

**Decision:** build A now, and shape the persistence interface so C can be added
without changing the client protocol or Redis topology.

## Architecture

### Topology

```
                    ┌──────────────────────────────┐
   editors ────────►│  ingress / TLS / L4-L7       │
                    │  no cookies, no affinity     │
                    └──────────────┬───────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                    ▼
        ┌───────────┐        ┌───────────┐        ┌───────────┐
        │ instance 1│        │ instance 2│        │ instance 3│
        │ API + WS  │        │ API + WS  │        │ API + WS  │
        └─────┬─────┘        └─────┬─────┘        └─────┬─────┘
              │                    │                    │
              └────────────┬───────┴────────────┬───────┘
                           ▼                    ▼
                    ┌────────────┐       ┌─────────────┐
                    │ Redis/Valkey│      │  Postgres   │
                    │ pub/sub +   │      │ source of   │
                    │ Sentinel    │      │ truth/locks │
                    └────────────┘       └─────────────┘
                           │                    │
                    ┌──────┴──────┐       ┌─────┴──────┐
                    │ OpenBao     │       │ S3-compatible│
                    │ keys        │       │ object store │
                    └─────────────┘       └──────────────┘
```

### No-affinity routing semantics

- The ingress does not set a session cookie and does not hash a client or
  document to an instance.
- An open WebSocket is necessarily pinned to one instance for the lifetime of
  that TCP connection. That is connection-level, not session affinity.
- A new WebSocket, a reconnect, an API call, or an SSE request may go to any
  healthy instance.
- If an instance disappears, clients reconnect through the same ingress and
  land wherever the load balancer chooses.
- The ingress must support WebSocket upgrades, preserve `Upgrade` and
  `Connection` headers, and have an idle timeout longer than the client
  heartbeat.

### Document lifecycle with Redis fan-out

1. A client opens a document on instance A. Hocuspocus authenticates the token
   and loads the document from Postgres if it is not already open.
2. The Redis extension subscribes to `hocuspocus:<documentId>` and, if another
   instance already has the document, exchanges state with it. It waits up to
   `awaitInitialSyncTimeout` (design default 2000ms) for a peer to send state
   that has not yet been persisted.
3. Local edits are applied to A's `Y.Doc`, broadcast to A's clients, and
   published to the document channel.
4. Instance B receives the publish, applies the update with a Redis transaction
   origin, and broadcasts to its clients. It must not re-publish that update.
5. Presence/awareness is published and applied the same way.
6. On debounce, an instance stores a snapshot. Snapshot and history writes take
   a Postgres advisory lock and resolve stale/concurrent states there.
7. When the last local client disconnects, Hocuspocus unloads the document after
   a delay. The extension unsubscribes from the channel. Another instance may
   still have the document open.

### Why Redis is not authoritative

Redis pub/sub is lossy during a disconnect and does not persist history. If
Redis is unavailable, instances cannot see each other. The design therefore:

- keeps Postgres as the durable source of truth;
- merges concurrent snapshots in Postgres rather than trusting the last Redis
  message;
- fails readiness and stops accepting new collaboration connections while Redis
  is unavailable;
- relies on the Redis extension's reconnect/resync behaviour when Redis returns.

### Redis subscription liveness fence

Reachability is not the same as a working subscription. A socket can be
blackholed or stop delivering while `PING` still succeeds. The design therefore
adds an application-level fence:

- Each instance publishes a heartbeat on a control channel and subscribes to
  its own heartbeat.
- If the heartbeat is not received for three intervals (6s at 2s intervals),
  the instance marks Redis unhealthy, flips readiness, and closes collaboration
  sockets with `1013`. It must not keep accepting edits that no peer sees.
- On every resubscribe, for each open document the instance publishes a
  `SyncStep1` and asks for awareness from peers. It waits for peer state up to
  the configured timeout and records the outcome. A room that cannot reconcile
  is closed rather than served as a split copy.
- The extension's reconnect resync is treated as a first line, not the proof.
  The heartbeat and the post-resubscribe reconciliation are tested
  independently.

## Correctness model

### Postgres locks as the authority

All mutating paths that can race across instances take a Postgres advisory
lock. The key is derived from the document id, not the instance.

- Snapshot + history: `pg_advisory_xact_lock(hashtextextended('document:' || id, 0))`
  inside the transaction that writes the revision.
- Agent writes: `pg_advisory_lock(hashtextextended('agent:' || id, 0))` on a
  dedicated pooled connection, released in `finally` with the same key.
- FlowDoc import/export leases keep their existing table and advisory lock.

Redis's per-document Redlock is **not** the authority. The Hocuspocus Redis
extension takes a Redlock before `onStoreDocument`; this design disables it
(`lockTimeout: 0`) and lets Postgres decide. The Redis lock may be re-enabled as
an optimization only after a proof that it cannot cause a skipped store during
failover.

### Snapshot write and stale-state guard

A full-state `UPDATE` from a lagging instance can regress a document. The store
path therefore:

1. Begins a transaction and takes the document advisory lock.
2. Reads the current encrypted state and its Yjs state vector.
3. Compares the stored vector with the incoming vector:
   - stored dominates incoming: skip the incoming store (stale);
   - incoming dominates stored: store incoming;
   - concurrent: merge the two Yjs states with `Y.mergeUpdates`, then store the
     merge.
4. Encrypts and updates `documents` with the resulting state, vector, and
   revision.
5. Computes a SHA-256 of the resulting plaintext state for history dedupe.
6. Commits.

The merge path is rare; the dominant-vector path is the normal case. This is
the guard that makes "last writer wins" safe across instances and partitions.

Schema additions (`0007_multi_instance.sql`):

- `documents.state_vector bytea` — encoded Yjs state vector, nullable for
  legacy rows; set on the next store.
- `documents.state_revision bigint not null default 0` — monotonically
  incremented per successful store; used for diagnostics and future fencing.
- `documents.history_seq bigint not null default 0` — per-document monotonic
  history counter, incremented under the same document lock.
- `document_versions.state_sha256 text` — plaintext state hash.
- `document_versions.version_seq bigint` — per-document history sequence;
  backfill in `created_at, id` order during the migration, then `not null`.
- Partial unique index
  `document_versions_document_state_sha256_idx (document_id, state_sha256)
  WHERE state_sha256 IS NOT NULL` — one history row per distinct state.
- Unique index `document_versions_document_seq_idx (document_id, version_seq)`.
- `document_versions.instance_id text` — writer instance, nullable for old rows.

### History recording

- `HistoryRecorder.record` ignores payloads whose `transactionOrigin.source` is
  `redis`. A remote update must not create a second pending version.
- The coalescing window stays at 1.5s quiet / 5s maximum.
- **History records the post-merge persisted state, not an instance-local
  snapshot.** The store transaction returns the merged state it wrote; the
  history flush consumes that state, re-encodes it, and hashes it. If a store
  and a history flush are separate paths, the history flush reads the current
  stored state under the document lock and uses that. This prevents two
  instances that edited in the same window from recording two partial versions
  where the newest one is missing the other editor's text.
- A flush writes at most one version for the current state hash. The unique
  index makes a duplicate flush a no-op.
- `version_seq` is assigned by incrementing `documents.history_seq` while
  holding the document lock. History is ordered and compared by
  `(document_id, version_seq)`, not by each instance's wall clock. Imported
  versions keep their original `created_at` but receive sequence numbers in
  import order.
- If the instance crashes before a flush, the last coalesced history version is
  lost. Document content is not lost while a client survives; the next store
  writes a snapshot. This is the accepted history RPO (≤5s) and must be stated
  in the runbook.

### Agent writes

`withDocumentLock` is replaced by `withPostgresDocumentLock`:

- obtains a session advisory lock on `agent:<documentId>`;
- opens the Hocuspocus direct connection **while holding the lock** and waits
  for the local room to finish initial peer/Postgres sync;
- if the room cannot confirm a current base before the timeout, aborts with a
  retryable 503 rather than applying a destructive write to a stale base;
- runs the existing write;
- releases the lock in `finally`;
- has a bounded wait/timeout and returns a retryable 409/503 when the lock is
  not acquired.

Every server-side mutating path takes this lock, including Markdown/block
endpoints, FlowDoc imports, and history restore (`restoreDocumentFromJSON`).
FlowDoc's own concurrency leases remain unchanged.

### DEK cache invalidation and live-room eviction

- The 60s TTL remains as a backstop.
- Document deletion and key rotation publish
  `pg_notify('document_lifecycle', documentId, event)` where `event` is
  `deleted` or `key-rotated`.
- Each instance holds one `LISTEN` connection. On `deleted` or `key-rotated` it
  clears the local DEK cache **and** evicts the live room, closing its
  connections with `1013`/`1008` as appropriate. A live room already holds
  decrypted state and would otherwise keep serving and accepting edits until it
  unloads.
- The delete transaction takes the document advisory lock, so an in-flight
  store either commits before the delete or sees no row and becomes a no-op
  afterwards. The notification is sent after commit.
- On listener reconnect the instance clears the whole cache and logs that it
  may have missed notifications.
- If the listener is down, the TTL bounds key staleness; the runbook records
  the 60s window. Live-room eviction is not covered by the TTL, so a listener
  outage is a paging alert.

### Idempotency and duplicate suppression

- History is deduped by `(document_id, state_sha256)`.
- Snapshot stores are idempotent for the same state.
- Agent writes keep their existing per-document serialization; a retry after a
  timeout must be safe or rejected with a clear conflict.
- FlowDoc transfer leases are released in `finally`; expired leases are swept.

## Failure and resilience behaviour

### Application instance failure

- The ingress health check fails and stops routing new connections.
- Existing clients on the failed instance disconnect and reconnect elsewhere.
- A surviving instance already has the document if any client was there; if
  not, it loads the last Postgres snapshot.
- The Redis extension's initial sync gets any unpersisted state from a peer.
- Postgres merge prevents a stale snapshot from regressing the document.
- History may skip the last coalesced version (≤5s); content is recovered by
  clients.
- No operator action is required.

### Graceful shutdown and rolling deploy

On `SIGTERM`:

1. Set `draining = true`; `/api/ready` returns 503.
2. Wait `DRAIN_DELAY_MS` (default 30s) so the ingress removes the instance.
3. Stop accepting new WebSocket connections.
4. Flush pending history and snapshot stores.
5. Close remaining WebSockets with code `1012` (service restart) and a
   reconnect hint.
6. Destroy Hocuspocus and the Redis clients, close the pool, exit 0.

Nomad: `kill_timeout` 90s; update stanza `max_parallel = 1`;
`healthy_deadline` and `progress_deadline` set so a stuck rollout stops.
Kubernetes/VM equivalent: preStop sleep plus termination grace period.

### Readiness surfaces

The API and collaboration listeners have separate readiness:

- `/api/ready` checks Postgres (`SELECT 1`), migration status, and that the
  process is not draining. Redis is not required for read-only API traffic.
- `/ws/ready` checks Postgres, Redis reachability, and the heartbeat fence.
- `/api/health` is liveness only and does not touch dependencies.
- The ingress health-checks each listener on its own path and removes the
  instance from that pool accordingly.
- Any Hocuspocus-backed API write (Markdown, block writes, restore) requires
  both Postgres and Redis readiness; it fails closed with a retryable 503 if
  either is unavailable.

### Redis outage or failover

- `/ws/ready` fails; no new collaboration connections are accepted.
- Existing sockets are closed with `1013` (try again later) rather than
  silently diverging. Read-only API traffic that does not need Redis continues.
- Sentinel promotes a replica; the extension reconnects and resyncs each open
  document; the heartbeat fence confirms delivery.
- Postgres merge repairs any concurrent state that was persisted during the
  outage.
- The runbook records the expected 30s-scale failover and the client reconnect
  wave.

### Postgres outage or failover

- `/api/ready` and `/ws/ready` fail; new writes fail closed.
- Existing collaboration sockets are closed with `1013` rather than left
  editing state that cannot be persisted. Hocuspocus must not pretend the
  document is durable.
- Patroni/HA promotes the standby; the pool reconnects.
- Clients reconnect after the instance becomes ready.
- Snapshot writes are retried; history dedupe prevents duplicates on retry.

### Data-centre failure and partitions

- Nomad/Consul/etcd/Patroni and OpenBao quorums span DC1, DC2, and the witness.
  The witness breaks ties and prevents both application DCs from claiming
  primary.
- The surviving DC's instances continue. The failed DC's instances become
  unready and are replaced when it returns.
- Capacity: each DC should be sized to carry the full 500-editor load for the
  target SLO. If the initial three VMs cannot do that, the degraded-capacity
  window is documented and measured; do not claim full HA until it is fixed.
- A network partition with the witness on the minority side must fence the
  minority application instances (readiness false, no writes), not run them as
  a second primary.

### OpenBao and object storage

| Dependency | If unavailable | User impact | Control |
| --- | --- | --- | --- |
| OpenBao | New DEK unwrap/rotation fails; cached DEKs last ≤60s | New documents/assets or cache misses fail | HA Raft, auto-unseal, alert, fail closed after cache |
| S3-compatible storage | Asset reads/writes fail | Images/attachments unavailable; document text continues | Replication/erasure coding, versioning, retries |
| Redis | Cross-instance fan-out stops | Collaboration degrades; fail closed | Sentinel, TLS, ACL, alert |
| Postgres | No durable reads/writes | Service unavailable | Sync standby, automatic failover, PITR |

### Failure-mode invariants

- No document has two independent live histories that are both considered
  current after recovery.
- No snapshot store can regress a document state.
- No history row is duplicated for the same state hash.
- No agent write interleaves with another agent write on the same document.
- No instance serves collaboration while it cannot reach Postgres or Redis.
- No minority partition accepts writes.

## Deployment

### Phase 1: three VMs

- Three application VMs behind an L4/L7 load balancer with TLS.
- No affinity cookie; health check `/api/ready`; drain on deploy.
- Postgres primary + synchronous standby + witness/quorum; Patroni or vendor
  equivalent.
- Redis/Valkey primary + replica + three Sentinels across the two DCs and the
  witness.
- OpenBao three-node Raft cluster; S3-compatible storage replicated.
- Migrations run as a separate job before the app rollout; `AUTO_MIGRATE=false`
  and `ALLOW_PENDING_MIGRATIONS=false` in production.
- Instance identity comes from `INSTANCE_ID` or the hostname; include the DC.

### Phase 2: Nomad, two DCs plus witness

- Nomad servers: one per DC/witness (three total) for Raft quorum.
- Nomad clients: DC1 and DC2 only; the witness runs no application jobs.
- App job: one group per DC, `count` sized per DC, `spread` across clients,
  `update.max_parallel = 1`, `kill_timeout = "90s"`, service check
  `/api/ready`.
- Ingress per DC with health-checked global DNS or GSLB. Clients prefer the
  local DC; failover goes to the other DC. No cookies.
- Migration batch job runs once, with the existing advisory lock.
- Use Nomad templates for OpenBao-issued secrets; do not bake secrets into job
  files.
- `stop_after_client_disconnect` and `disconnect` are set so a lost Nomad
  client does not leave a zombie allocation accepting traffic.

### Configuration contract

New or changed environment:

| Variable | Purpose | Default |
| --- | --- | --- |
| `INSTANCE_ID` | Unique instance identity in logs/metrics/audit | hostname |
| `INSTANCE_DC` | Data-centre label | empty |
| `REDIS_URL` / `REDIS_SENTINELS` | Redis/Valkey connection | required in production |
| `REDIS_TLS_*` | TLS CA/cert/key | required if TLS |
| `REDIS_PREFIX` | Pub/sub key prefix | `hocuspocus` |
| `REDIS_AWAIT_INITIAL_SYNC_MS` | Peer state wait | `2000` |
| `REDIS_HEARTBEAT_MS` | Subscription liveness interval | `2000` |
| `REDIS_HEARTBEAT_MISSES` | Misses before fencing | `3` |
| `DB_POOL_MAX` | Pool size per instance | `20` |
| `DRAIN_DELAY_MS` | Readiness-to-close delay | `30000` |
| `SHUTDOWN_TIMEOUT_MS` | Hard stop bound | `80000` |
| `MAX_WS_CONNECTIONS` | Per-instance guard | `2000` |
| `REQUIRE_REDIS` | Fail readiness without Redis | `true` in production |

Production config must also keep `AUTH_MODE=jwt`, `ENCRYPTION_PROVIDER=openbao`,
`STORAGE_PROVIDER=s3`, `AUTO_MIGRATE=false`, and an explicit `CORS_ORIGIN`.

### Connection pooling

- The first multi-instance release connects directly to Postgres with a bounded
  pool per instance (`DB_POOL_MAX=20`). At 500 editors this is comfortably
  within Postgres connection limits and avoids pooling-mode surprises.
- If PgBouncer is introduced, use **session pooling** for the application.
  Transaction pooling is incompatible with the session advisory lock used by
  agent writes and with the `LISTEN` connection used for lifecycle
  notifications.
- The agent-lock connection and the `LISTEN` connection must bypass PgBouncer
  (direct endpoint) regardless of mode. The normal request pool may use
  PgBouncer in session mode.

### Migrations

- `0007_multi_instance.sql` adds the columns and indexes above.
- Expand/contract only: add nullable columns and partial indexes; no table
  rewrite while instances are serving.
- The migration runner keeps its advisory lock; only one migration job runs.
- Existing rows keep `state_vector` and `state_sha256` null until their next
  write. The first store after upgrade fills them.
- Rollback drops only the new index/columns after the old application version
  is fully drained; it must not run while the new version is active.

## Security (CISO view)

### Threat model

| Threat | Control |
| --- | --- |
| Compromised app instance reads Redis/Postgres traffic | Private network, mTLS/TLS, per-service ACLs, least-privilege roles |
| Stolen Postgres backup | Envelope encryption at rest; encrypted backups; separate key custody |
| Stale DEK after deletion/rotation | Postgres invalidation notification plus 60s TTL; audit |
| Split brain accepts writes in a minority partition | Witness quorum, readiness fencing, no writes without DB/Redis |
| Replay or stolen JWT | Short-lived tokens, audience/issuer checks, document binding; no dev mode |
| Cross-bucket or cross-document access | Existing scope checks; negative tests in multi-instance mode |
| Redis channel injection | Redis ACL limits commands; app authenticates before subscribing; TLS |
| DoS on WebSocket or API | Ingress rate limits, per-IP/actor limits, connection caps, body limits |
| Supply-chain compromise | Pinned image digests, SBOM, signed images, vulnerability scanning, non-root runtime |
| Unauthorized admin/failover action | Audit log, least privilege, break-glass procedure |

### Key management

- OpenBao remains the only production key provider; no local keys.
- Document DEKs are wrapped per document; rotation and crypto-shred cover the
  document and every asset variant.
- The cache is per process, bounded, zeroed on eviction, and invalidated by
  Postgres notification.
- Backups contain wrapped keys and ciphertext; the master key is not in the
  backup.
- Key rotation is a runbook with a measured cache-invalidation window.

### Audit and logging

- Every document access, mutation, export/import, role change, key rotation,
  failover, and drain event is logged with instance id, DC, actor, document id,
  action, result, and request id.
- Logs go to a central, append-only store; retention follows policy.
- Secrets, tokens, DEKs, and document bodies are never logged.
- Alerts cover Redis/Postgres/OpenBao failover, readiness flapping, lock waits,
  history flush failures, and duplicate-store attempts.

### Supply chain and runtime

- Build once, deploy the same image digest everywhere.
- SBOM and image signing in CI; scan before promotion.
- Non-root container, read-only root filesystem where possible, no shell in the
  runtime image.
- Secrets mounted from OpenBao/Nomad, not baked into images or job files.
- Network policies allow only ingress → app, app → Postgres/Redis/OpenBao/S3,
  and telemetry egress.

## Observability and SLOs

### Service-level objectives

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

### Metrics

- `ws_connections`, `rooms_loaded`, `rooms_unloaded`;
- `redis_publish_seconds`, `redis_errors`, `redis_reconnects`;
- `document_store_seconds`, `document_store_lock_wait_seconds`,
  `document_store_skips`, `document_merge_total`;
- `history_flush_seconds`, `history_flush_failures`, `history_duplicate_skips`;
- `db_pool_wait_seconds`, `db_errors`;
- `http_request_duration_seconds`, `ws_reconnect_total`;
- `dependency_up{dependency="postgres|redis|openbao|s3"}`;
- `instance_draining`, `instance_start_time`.

### Dashboards and alerts

- Per-instance and per-DC view; active rooms and connection distribution.
- Alert on any Redis/Postgres/OpenBao failover, readiness false for >1 minute,
  store lock wait >2s, history flush failure, duplicate-history attempt,
  reconnect spike, and pool saturation.
- Synthetic editor probe: two clients on different instances edit and assert
  propagation every minute.

## Capacity and performance

- Baseline: 3 app instances, 4 vCPU / 8 GB each; measure before sizing.
- Target: 500 concurrent editors, 50 in one hot document, 20% actively typing.
- Redis publishes one message per changed document per event-loop turn; the
  extension coalesces publishes. A hot document with users on K instances costs
  K applies per update.
- Postgres stores are debounced: worst case one store per active document per
  1–5s. At 500 active documents this is ~100–500 writes/s; measure and tune
  `DB_POOL_MAX`, PgBouncer, and disk.
- If per-instance CPU is dominated by Redis fan-out or merge, that is the
  trigger to evaluate approach C (per-document owner) rather than adding
  instances blindly.
- Each DC must be sized for the full load for the DC-failure SLO. The initial
  three-VM phase may be capacity-degraded; that is explicit, measured, and
  reported.

## Proof plan

The work is not complete until the following are automated and their output is
attached to the release record.

### Functional multi-instance tests

1. Three app instances, two clients on different instances, same document:
   bidirectional edits, awareness, and no duplicate history.
2. A client connects to A, edits, disconnects; reconnects to B; sees the edit.
3. A has unsaved edits; B loads the same document; B receives A's state before
   serving (initial sync).
4. Concurrent agent writes on A and B: serialized, no interleaved blocks.
5. Concurrent snapshot stores from A and B: final state is the merge, no
   regression.
6. Two editors on A and B typing in the same coalescing window: history
   records the post-merge persisted state, one version, and the newest version
   contains both edits.
7. History: one version per coalesced edit; Redis-origin updates do not create
   versions; duplicate flush is a no-op; ordering follows `version_seq`, not
   wall clocks.
8. Agent write and version restore on A while a block write runs on B: both
   take the Postgres lock, the base is current, and no destructive overwrite
   occurs.
9. Delete and key rotation while a room is open on another instance: the room
   is evicted and connections close on every instance.
10. FlowDoc import/export lease still shared across instances.
11. First cutover: v1 fully drained before v2 serves; a mixed v1/v2 window is
    refused by the deployment procedure.

### Failure-injection tests

1. `kill -9` an app instance mid-edit; clients reconnect; content and presence
   recover; no split room.
2. `SIGTERM` drain during a rolling deploy; no client loses an acknowledged
   edit; readiness flips before close.
3. Redis primary stop / Sentinel promotion; readiness fails, clients reconnect,
   documents resync, no duplicate history.
4. Redis subscription blackhole while `PING` still succeeds: heartbeat fence
   trips within 6s, `/ws/ready` fails, sockets close `1013`, and no further
   edits are accepted.
5. Postgres primary stop / Patroni promotion; writes fail closed, existing
   sockets close `1013`, then recover; no data loss under synchronous commit.
6. Network partition between DC1 and DC2; witness keeps quorum; minority
   instances become unready; no dual primary.
7. OpenBao unavailable: cached DEKs serve until TTL, then fail closed; no
   plaintext fallback.
8. Object storage unavailable: document text continues, asset operations fail
   with clear errors.
9. Clock skew and delayed Redis messages: no state regression, no duplicate
   history, and version ordering remains correct.
10. API-only read traffic during a Redis outage continues; WebSocket and
    Hocuspocus-backed writes fail closed.

### Load and soak tests

- Ramp to 500 concurrent editors across 3 instances; 50 in one hot document.
- Run 2 hours at target; measure p95/p99 propagation, CPU, memory, Redis ops,
  DB pool, store latency, history lag, error rate.
- Repeat with one instance down (N-1 capacity) and with cross-DC clients.
- Acceptance: SLO table met; no unbounded memory growth; no dropped
  connections beyond the planned reconnect wave.

### Security tests

- Authz negative matrix in multi-instance mode: wrong document, wrong bucket,
  wrong role, expired token, replayed token.
- TLS/ACL verification for Redis, Postgres, OpenBao, S3.
- Key deletion/rotation under live editing; cache invalidation across
  instances.
- Rate-limit and connection-cap behaviour.
- Backup restore with encryption; verify no plaintext leaks.
- External penetration test focused on WebSocket auth, cross-tenant access,
  SSRF, and upload/archive handling.

### Restore and disaster-recovery drill

- Restore Postgres to a point in time into an isolated environment; verify
  documents, history, keys, and assets.
- Restore OpenBao from snapshot; verify DEK unwrap and rotation.
- Fail over a DC in staging; measure RTO/RPO against the table.
- Record evidence in `docs/superpowers/reviews/` and update the runbooks.

### Acceptance gates

- All functional and failure tests pass in CI or a repeatable staging job.
- Load and soak results meet the SLO table.
- Security review and penetration test have no open critical/high findings.
- Restore drill meets RTO/RPO.
- Runbooks exist for instance loss, Redis failover, Postgres failover, DC
  failover, OpenBao loss, key rotation, and restore.
- Dashboards and alerts are live before the first multi-instance production
  rollout.

## Delivery phases

1. **Instrumentation and lifecycle (no behaviour change):** instance id,
   `/api/ready`, drain, metrics, structured logs, dependency checks.
2. **Multi-instance correctness:** add Redis extension; disable Redis lock;
   Postgres snapshot merge and state vector; history origin filter and dedupe;
   Postgres agent lock; DEK invalidation; migration 0007.
3. **Deployment:** three-VM ingress, HA Postgres/Redis/OpenBao/S3, Nomad jobs,
   migration job, no-affinity checks.
4. **Proof harness:** multi-instance e2e, chaos scripts, load/soak, restore
   drill; wire into CI where possible.
5. **Security and operations:** rate limits, mTLS/ACLs, audit, dashboards,
   alerts, runbooks, penetration test.
6. **Pilot and rollout:** three VMs in production; then Nomad DC1/DC2/witness;
   measure and tune.

## Future seam: approach C

If measurements show contention or fan-out cost, add a per-document owner
without changing clients or Redis topology:

- a `document_owners` table with `document_id`, `owner_instance`, `lease_until`,
  `fencing_token`;
- the owner renews the lease and is the only instance that persists/history;
- non-owners forward updates and keep a read-only copy;
- Postgres rejects stores whose fencing token is older than the current one;
- takeover waits for lease expiry or an explicit revoke;
- the existing `document:` advisory lock remains the final guard.

The current design must keep the persistence interface (`storeDocumentRevision`,
`appendHistory`) independent of the caller so this can be added later.

## Risks and open decisions

| Risk | Mitigation |
| --- | --- |
| Redis fan-out cost on hot documents | Measure; coalesced publishes; approach C seam |
| History gap on hard crash | Accepted ≤5s; documented; content recovers from clients |
| Postgres merge cost on large documents | Dominant-vector fast path; measure; limit document size if needed |
| Cross-DC latency and failover storms | DC-local ingress preference; jittered reconnect; load test |
| Single Redis primary across DCs | Sentinel promotion; fail closed; measure RTO |
| Redlock semantics if re-enabled | Keep disabled; Postgres is authority |
| On-prem witness/quorum operations | Runbooks, fencing, regular partition drills |
| Initial three-VM capacity cannot survive one DC | Document degraded mode; size each DC for full load before claiming HA |

Open decisions for the implementation plan:

- **First cutover:** accept the stop-the-world maintenance window, or fund a
  separate compatibility/fencing design for a mixed v1/v2 rollout.
- Postgres HA tooling (Patroni versus vendor-managed) and fencing method.
- Valkey versus Redis OSS; Sentinel topology and TLS certificate issuance.
- Ingress product (HAProxy, Traefik, Envoy) and global DNS/GSLB.
- Nomad/Consul versions and whether Consul Connect provides service mTLS.
- Exact instance sizing after the first load test.
- Whether `document_versions` needs a retention/compaction policy before this
  rollout (currently an open risk in the decision log).

## References

- `docs/adr/0004-hocuspocus-and-agent-writes.md`
- `docs/adr/0013-envelope-encryption.md`
- `docs/adr/0019-versioned-migrations.md`
- `docs/adr/0020-single-region-document-affinity.md`
- `docs/runbooks/flowdoc-import-export.md`
- `docs/PLATFORM.md`
- `packages/server/src/collab.ts`
- `packages/server/src/history.ts`
- `packages/server/src/locks.ts`
- `packages/server/src/crypto-cache.ts`
- `packages/server/src/flowdoc/concurrency.ts`
- Hocuspocus Redis extension documentation and `@hocuspocus/extension-redis@4.9.0`
  source (`onChange`, `onStoreDocument`, initial sync, reconnect resync).
