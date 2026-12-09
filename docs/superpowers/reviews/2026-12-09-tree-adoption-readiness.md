# Schema-3 tree adoption readiness (B2.0)

**Date:** 2026-12-09
**Base:** `ce91f7d` (docs-only plan commit on `feat/tree-adoption-b2`; `main` merge `aeab084`)
**Verified tree baseline:** 0578e5c (release review `2026-12-08-template-tree-blueprints-security.md`)
**Status:** **B2.0 PASS — B2.1 may start; one open post-merge load item**

## Baseline

- Branch: `feat/tree-adoption-b2`
- `git diff --name-only 0578e5c..HEAD` for tree paths: (empty)

No tree code changed since the verified baseline. At baseline `ce91f7d`, the full
`0578e5c..ce91f7d` diff consisted of the app-side encrypted image upload commit
`8c4a73c` (merged to `main` in `aeab084`) and the docs commits `9567307` and
`ce91f7d`. Later readiness commits through final HEAD are docs-only, so no
`packages/server/src/tree`, `packages/server/src/collab.ts`,
`packages/server/src/collab-config.test.ts`, `packages/react/src`, or `migrations`
path appears in the final `0578e5c..HEAD` diff. Gates verified at `0578e5c`
therefore still apply unchanged.

## Traceability

| Task | Commit | Database |
| --- | --- | --- |
| 1 Baseline | 9ea8ad3 | — |
| 2 Migrations | b4572cf | `postgres://lexical:lexical@127.0.0.1:5435/lexical` (disposable `lexical-ci`) |
| 3 Find bounds | b090d61 | — |
| 4 Canonical CI | 1792856 | `postgres://lexical:lexical@127.0.0.1:5435/lexical` (CI-managed) |
| 5 Live proofs | c4f7288 | proof-provisioned Docker stacks |
| 6 Viewer read-only | 03a1d63 | `.env`: `postgres://lexical@127.0.0.1:55432/flowdoc_showcase` |
| 7 Close record | faa7df1 | — |

## Migrations

- Command: `npm run db:migrate`, `npm run db:migrate:down -- 16`, then `npm run db:migrate`; migration states were checked with `npm run db:migrate:status`.
- Result: applied `0001`–`0017` (17 migrations, `Pending: 0`); reverted `0017_tree_lifecycle_security.sql` and `0016_template_tree_blueprints.sql` (latest applied `0015`, `Pending: 2`); re-applied `0016_template_tree_blueprints.sql` and `0017_tree_lifecycle_security.sql`; `Pending: 0`.
- Recovery: the first attempt's `db-e2e` startup was blocked by a stale, idle `lexical-pg-tests` container from a sibling worktree holding port 5435. It was verified to have no clients and removed with its runbook teardown, the `lexical-ci` stack was recreated, and the recorded apply/down/re-apply cycle ran on the fresh database; the first attempt did not produce the recorded results.
- Teardown: `docker compose -p lexical-ci -f docker-compose.yml --profile e2e down -v`; verified cleanup: `docker volume ls --filter name=lexical-ci` currently returns no volumes.

## Find bounds

- Constants: `packages/react/src/find/findMatches.ts:56:export const FIND_MAX_SCAN_BYTES = 2 * 1024 * 1024;` and `packages/react/src/find/findMatches.ts:62:export const FIND_MAX_MATCHES = 2_000;`.
- Command: `npm test -w flowdoc -- src/find`.
- Result: `Test Files 2 passed (2)`, `Tests 41 passed (41)`, 0 failed.

## Canonical CI

- Initial `mise run ci`: 1; this repo's local `lexical-redis-1` dependency (started by `npm run up`) held port 6379, so disposable Redis startup failed with `Bind for 0.0.0.0:6379 failed: port is already allocated`; no suites or migration idempotency ran.
- Authorized recovery: `docker stop lexical-redis-1` succeeded and `lsof -nP -iTCP:6379 -sTCP:LISTEN` produced no output. After the gates, `docker start lexical-redis-1` succeeded; `docker ps --filter name=lexical-redis-1` showed the container running and `lsof` confirmed `TCP *:6379 (LISTEN)`.
- `mise run ci` after the temporary stop: 0; totals across five workspaces were 207 test files passed (207) and 2,966 tests passed (2,966): MCP 2 files/37 tests, React 35/264, server 147/2,315, web 8/182, FlowDoc app 15/168. Built-server smoke: `FlowDoc smoke: all checks passed`. Migration idempotency rerun: `Database schema is up to date`, `Applied: 17`, `Pending: 0`; `ci database: migrate, status, tests, FlowDoc smoke, and idempotent rerun are clean`.
- `node scripts/tree-security-release-checks.mjs`: 0; `Result: PASS (manifests unchanged, 0 high/critical vulnerabilities, 0 blocking license violation(s), 2 accepted-risk exception(s), 1 license-file resolution(s))`.

## Live proofs

| Proof | Command | Result | Key markers |
| --- | --- | --- | --- |
| Authoring | `node scripts/tree-authoring-e2e.mjs` | pass (exit 0) | `PASS owner add/rename/drag/keyboard/remove/restore, restrictions, hostile text`<br>`[browser] PATCH node HTTP 409`<br>`PASS stale write refresh, server value retention and payload-limit copy`<br>`PASS scoped live SSE, revoked-row drop, independent content scope and forged-request denials`<br>`PASS owner-only exact migration grant approval with mandatory review`<br>`PASS pending/unrepresentable migration denial and explicit recovery`<br>`[browser] expired-reconnect tree HTTP 401`<br>`PASS expired signing key rejection and canonical browser reconnect/re-mint`<br>`PASS independent erasure, owner Content erased UI and no-restore enforcement`<br>`PASS two-tab 128-node update with stable outer editor and scroll`<br>`PASS tree authoring real browser proof complete` |
| Collaboration security | `node scripts/tree-collaboration-security-e2e.mjs` | pass (exit 0) | `rename: both instances closed every admitted tree room`<br>`reorder/reparent: both instances closed every admitted tree room`<br>`add/content-bond creation: both instances closed every admitted tree room`<br>`subtree remove/detach: both instances closed every admitted tree room`<br>`restore/reattach: both instances closed every admitted tree room`<br>`template apply: both instances closed every admitted tree room`<br>`legacy migration/content-bond+ACL change: both instances closed every tree room`<br>`migration grant approval: both instances closed every admitted tree room`<br>`dropped LISTEN wake-ups: immediate close + durable reconciliation/reopen within 1119ms`<br>`dropped Redis subscription: rooms closed, admission paused, heartbeat/reconciliation recovered`<br>`dropped Postgres: rooms closed, admission denied, health/reconciliation recovered within 2185ms`<br>`stale debounced/history stores: old-generation revision and history sequence remained unchanged`<br>`fresh provider after stale-store fence: valid update persisted and remained readable on the peer`<br>`real replacement transport: estimatedBytes=1 cannot bypass >64 KiB; exact 64 KiB commits both targets`<br>`hostile raw update: >256 KiB rejected before Yjs decode`<br>`exact 256 KiB valid update: admitted/committed once (not falsely rejected)`<br>`post-merge 16 MiB + 1: isolated rejection, no live/broadcast/history/cache/index/revision/debounced commit`<br>`exact 16 MiB resulting state: committed once, persisted, and remained readable`<br>`two concurrent valid origins: peer observer retained exactly one legal side, never the over-limit merge`<br>`remote replay: revision/history/cache/index/debounced store stayed at baseline; later valid work committed`<br>`all collaboration mutation fences, dropped-bus recovery, stale-store and byte-limit checks passed; logs token-free` |
| Multi-instance SSE | `npm run test:tree-multi` | pass (exit 0) | `one tab stream: ok (tree A recipient invalidation, documentId=0942a25e-ff31-4462-9838-13ef6222a567, opaque cursor)`<br>`multiplexed documents: ok (tree B change on the same stream, fresh opaque cursor)`<br>`hidden structure: ok (zero events and zero hidden metadata for a hidden-only move)`<br>`Last-Event-ID replay: ok (fresh recipient cursor recovers visible state; hidden-only rows stay silent)`<br>`host stop: ok (server-2 stream closed: terminated)`<br>`instance failover: ok (server-3 recovered the move missed while server-2 was down)`<br>`filtered snapshot: ok (contiguous positions, no hidden fields on server-3)`<br>`missed publish: ok (periodic catch-up invalidated a change committed without a bus wake-up)`<br>`owner history: ok (server-3 returned baseline 1 and move 2, newest first)`<br>`cross-instance restore: ok (server-1 restored, server-2 reads the seed; owner tree.restored, viewer metadata-free invalidation)`<br>`tree multi-instance e2e: all checks passed` |

## Viewer read-only

- Seed: `url: http://localhost:5173/tree/04f08eba-67fb-482e-918a-4c95bef7177e`; `viewer: http://localhost:5173/tree/04f08eba-67fb-482e-918a-4c95bef7177e?scoped=viewer&bindings=9cb2b470-d20c-4752-97cc-316971d4f57e:5f8f00dc-1de7-4485-8e63-5b025b583c4b,42183ea6-dc03-4293-bf58-dc8cc9149ecb:2c0651ac-1dc9-496c-a284-66c10b10d77c,5a1334eb-3702-4ce9-b7dc-1c62057089c8:a3a62ed5-2c32-456d-a725-8f9e60fa2573`.
- Command: `TREE_VIEWER_URL='http://localhost:5173/tree/04f08eba-67fb-482e-918a-4c95bef7177e?scoped=viewer&bindings=9cb2b470-d20c-4752-97cc-316971d4f57e:5f8f00dc-1de7-4485-8e63-5b025b583c4b,42183ea6-dc03-4293-bf58-dc8cc9149ecb:2c0651ac-1dc9-496c-a284-66c10b10d77c,5a1334eb-3702-4ce9-b7dc-1c62057089c8:a3a62ed5-2c32-456d-a725-8f9e60fa2573' node scripts/tree-viewer-readonly.mjs`.
- Result: pass (exit 0); all three bound sections (`9cb2b470-d20c-4752-97cc-316971d4f57e`, `42183ea6-dc03-4293-bf58-dc8cc9149ecb`, `5a1334eb-3702-4ce9-b7dc-1c62057089c8`) rendered `contenteditable=false`, left their text unchanged after the typed marker, and reported `read-only and connected`; `viewer read-only: ok (3 connected sections, all non-editable)`.
- Recovery: the initial `mise run dev` hit a worktree-specific Redis port conflict and left two never-started `feat-go-bff-dex-app-*` containers plus a volume. The proof was run with `npm run dev` directly, and the controller later removed the leftovers with `docker rm` and `docker volume rm`. Go app ports 5273, 3100, and 1334 stayed up.

## Disposition

- Automated, migration, find-bound, canonical CI, and security gates: pass.
- Live proofs: all re-run and passed.
- Tree code changed since 0578e5c: no.
- The release review's whole-branch security and UX/accessibility disposition still applies; no tree code changed after `0578e5c`, so no new whole-branch review was required.
- B2.1 may start: yes.

## Open release follow-up

| Item | Owner | Trigger | Revert condition |
| --- | --- | --- | --- |
| Full-size Compose load/soak + container-memory growth | Pascal Laenen (maintainer) | Post-merge, supported host with container-memory measurement | Revert the tree merge if the gate regresses |

This item does not gate B2.1.
