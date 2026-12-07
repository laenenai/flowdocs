# Key rotation runbook

How to rotate FlowDoc's encryption keys without ever serving stale plaintext.
Related: ADR 0013 (envelope encryption),
[`disaster-recovery.md`](disaster-recovery.md) (snapshot restore),
[`multi-instance-operations.md`](multi-instance-operations.md) (day-2
operations).

## The key model

- **OpenBao transit key `lexical-documents`** (mount `transit/` by default,
  `OPENBAO_DOCUMENT_KEY`) is the key-encrypting key. It never leaves OpenBao.
- Every document owns a random 32-byte **DEK** stored only as
  `document_keys.wrapped_dek` + `key_version` (transit-wrapped with the
  context `lexical-document-dek:v1:<documentId>`). The DEK encrypts the
  stored Yjs state and every history version, AEAD-bound to per-kind
  contexts (`<documentId>\0state\0<schema>` and
  `<documentId>\0history\0<schema>`).
- Assets are separately encrypted: every variant row
  (`document_asset_variants`, plus the pre-variant `document_assets` row)
  carries its own wrapped DEK (`asset-dek:v1:<assetId>:<variant>` wrap
  context) and its bytes are AEAD-bound to a context of asset id, document
  id, MIME type, byte size, schema version, and variant.
- Each application instance keeps an in-process DEK cache with a **60 s TTL**
  (`packages/server/src/crypto-cache.ts`) — the backstop described below.

Two different operations are called "rotation"; do not confuse them:

1. **Rotating the OpenBao transit key** — routine, online, zero client
   impact.
2. **Re-wrapping / rotating a document's DEK** (per-document crypto-shred
   semantics) — invalidates caches and **evicts live rooms on every
   instance** through the `document_lifecycle` notification.

## 1. Rotating the OpenBao transit key (routine)

```bash
bao write -f transit/keys/lexical-documents/rotate
bao read transit/keys/lexical-documents     # latest_version incremented
```

- New DEK wraps immediately use the new key version (the next document
  create/first-wrap after the rotation).
- **Existing wrapped DEKs remain decryptable**: transit keeps prior key
   versions and decrypts by ciphertext version. No re-wrap storm, no
   restart, no client impact.
- Verify with a canary: create a document, confirm history/assets work, and
  confirm a pre-rotation document still opens (a cold instance unwraps its
  old-version DEK).
- This rotation does **not** require the `document_lifecycle` notification:
  nothing cached changes (the DEKs themselves are unchanged).
- Schedule full rotation cadence per policy; transit key versions are kept
  indefinitely unless `min_available_version` is deliberately raised — raising
  it requires re-wrapping every DEK first (see §2), or old documents become
  permanently undecryptable.

## 2. Rotating a document's DEK (per-document re-wrap)

Use when a DEK is suspected exposed, for crypto-shred of a tenant's material,
or before raising `min_available_version`. The invalidation contract is what
makes this safe with multiple instances:

### The invalidation contract (shipped behavior)

- The re-wrap is a Postgres transaction under the **document advisory lock**
  (`document:<id>`) — the same lock the revision store takes, so no store can
  interleave.
- **After commit**, publish the lifecycle event:

  ```sql
  SELECT pg_notify('document_lifecycle', $1::text);
  -- $1 = {"documentId":"<uuid>","kind":"key-rotated"}
  ```

  (in application code: `publishDocumentLifecycleEvent` from
  `packages/server/src/document-events.ts`.)
- Every instance holds one dedicated `LISTEN document_lifecycle` connection.
  On `key-rotated` (and on `deleted`) each instance:
  1. **clears the DEK cache entry** for that document, and
  2. **evicts the live room** — all its collaboration connections are closed
     (the Hocuspocus "Reset Connection" close).
- A live room already holds decrypted state in memory; eviction is what stops
  it from serving and accepting edits against the old key material. Clients
  reconnect, re-authenticate, and the room re-loads under the new DEK.
- On listener **reconnect** the instance clears its whole DEK cache and logs a
  warning (it may have missed events) —
  `packages/server/src/document-events.ts`.

### The 60 s backstop

If the `LISTEN` bridge is down when a rotation commits, the notification is
lost. Two bounds close the gap:

- The DEK cache TTL (**60 s**) bounds how long a stale DEK can still be
  served: after the TTL, the next unwrap fetches the new wrapped key and
  the plaintext stops flowing. Live-room eviction is NOT covered by the
  TTL on its own — an already-open room keeps its in-memory state.
- The **room-reconciliation sweep** (60 s cadence, the same bound)
  re-checks every loaded room against `document_keys.key_version`.
  A room whose cached DEK version is **unavailable** (cache entry
  expired — the missed-rotation case once the TTL has passed) or
  **mismatched** is evicted as `key-rotated`, so the stale room is gone
  within one sweep interval regardless of whether it would ever reload.
  **Trade-off, accepted deliberately:** a room whose clients neither
  edit nor reload for a full interval has no live cache entry either, so
  it is closed once per 60 s and its clients reconnect (reconnect for
  safety over serving a room whose key state cannot be proven). Active
  rooms are unaffected — every debounced store refreshes the cache
  entry.

Therefore:

- A lifecycle-listener outage is a **paging alert**, not a wait-and-see
  (alert on the listener's reconnect warning log line; see the operations
  runbook's alert table).
- During any rotation, watch for the eviction: the closed rooms show up as a
  `flowdoc_ws_connections` step-down and "Reset Connection" closes in the
  logs. If the notification was missed, the sweep evicts the stale room
  within one 60 s interval — no instance restart is needed.

### Procedure (staging drill it first)

```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtextextended('document:<id>', 0));
-- decrypt + re-encrypt with a NEW DEK, inside the same transaction:
--   documents.state (+ nonce/tag) and every document_versions row, both
--   AEAD-bound to the document DEK; then store the new wrap:
UPDATE document_keys SET wrapped_dek = '<new transit-wrapped DEK>',
                        key_version = <version>, provider = 'openbao'
 WHERE document_id = '<id>';
-- For a full crypto-shred also rotate the independently-keyed asset
-- variants: each document_asset_variants (and the pre-variant
-- document_assets) row carries its own wrapped DEK with the wrap context
-- asset-dek:v1:<assetId>:<variant> — re-wrap those and re-encrypt the
-- object bytes the same way.
COMMIT;
SELECT pg_notify('document_lifecycle',
                 '{"documentId":"<id>","kind":"key-rotated"}');
```

In practice this is a small maintenance script/application job (the
operation is intentionally not interactive SQL); it must use the same crypto
helpers (`packages/server/src/crypto.ts`) so contexts and AEAD parameters
cannot drift. The notification is fired **after** commit and is best-effort
from the writer's perspective — the 60 s TTL plus the reconciliation sweep
bound a lost one.

Verification checklist (per rotated document, across at least two instances):

1. Live editors on **every** instance saw the room close ("Reset
   Connection") and can reconnect.
2. A cold instance (fresh process or after cache expiry) can open the
   document — new DEK unwraps.
3. History previews and asset reads still decrypt (versions and variants
   were re-wrapped too).
4. No plaintext in the database: `documents.state` and
   `document_versions.state` remain opaque.

### Honest status note

The application currently ships **no REST endpoint that triggers per-document
key rotation** — the `key-rotated` event kind, the cache invalidation, and
the live-room eviction are implemented and unit-tested
(`packages/server/src/document-events.test.ts`), and the identical bridge is
exercised end-to-end twice: by document **deletion** (proven across
instances by `npm run test:multi`) and by a **synthetic `key-rotated`
notification** issued through Postgres (`pg_notify`) in the security harness
(`node scripts/security-multi-instance.mjs`: live rooms evicted on both
instances, and the document immediately readable again on reconnect). Until
a rotation endpoint ships, run §2 as a maintenance job and treat §1 as the
routine operation; when it ships, it must publish the notification after
commit exactly like the delete path does.

## 3. Rotating service credentials

Rotating these does **not** touch the DEK caches (they are connection
credentials, not data keys):

- **Postgres role passwords** (`flowdoc_runtime`, `flowdoc_migrate`): rotated
  by the OpenBao database engine; Nomad templates re-render
  `DATABASE_URL` and restart the allocs (`change_mode = "restart"`). Drain
  windows apply as with any rolling restart.
- **Redis ACL password** (`REDIS_PASSWORD`, `REDIS_SENTINEL_PASSWORD`):
  update the ACL file and the OpenBao KV entry; instances pick it up on
  restart. A wrong password fails closed at connect (NOAUTH/WRONGPASS) —
  the heartbeat fence flips readiness within ~6 s, so a botched rotation is
  loud, never a split room.
- **JWT signing keys / JWKS**: rotate at the identity provider; instances
  verify through `AUTH_JWKS_URL` (or a pinned `AUTH_PUBLIC_KEY_FILE`).
  Overlap the old and new keys at the provider for the token TTL window —
  tokens are short-lived and stateless; there is no server-side token cache
  to invalidate.
- **S3 keys**: rotate at the object store; instances re-read credentials on
  restart. Asset operations fail closed (writes 500, reads 404) while the
  credentials are wrong — text collaboration is unaffected.

## 4. Drills

- The eviction path is proven live end-to-end twice: by `npm run test:multi`
  (delete eviction) and `npm run test:chaos -- openbao-down` (DEK cache +
  fail closed), plus the security harness's **synthetic `key-rotated`
  drill** (`node scripts/security-multi-instance.mjs`), which publishes the
  real notification through Postgres and asserts the eviction on two
  instances — with the unit tests covering the kind's handler matrix.
- Quarterly (staging): run §1 end-to-end, then §2 on one document with live
  editors on two instances, and record: time-to-eviction (expected: the
  LISTEN round-trip, well under a second), time-to-reconnect, and that no
  pre-rotation state is served afterwards (attach a client with a captured
  old token/room and confirm it re-loads under the new key).
- Attach drill evidence to the release record alongside the
  disaster-recovery drill (`docs/runbooks/disaster-recovery.md`).
