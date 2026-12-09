# Tree v1 reset — Stage 5 whole-project proof

Date: 2026-12-09
Branch: `feat/tree-v1-reset`
Base: `949c859` (rebased onto `github/main`)
Worktree: `/Users/plaenen/.local/share/opencode/worktree/e4d59a/tree-v1-reset`

This record covers the final stage: retiring `apps/web`, moving every live tree
proof, seed, fixture, and release check to schema 1, and re-running the
whole-project gates on a fresh database and isolated Compose projects.

## Gates

### Fresh database

`flowdoc_treev1_test` was dropped and recreated on the test container at
`127.0.0.1:5435` (never `:5434`).

| Check | Result |
| --- | --- |
| First `npm run db:migrate` | **PASS** — applied `0001`–`0010` |
| Second `npm run db:migrate` | **PASS** — `Database schema is up to date.` |
| `npm run db:migrate:status` | **PASS** — `Applied: 10`, `Pending: 0` |

### Test and build gates

CI environment: `NODE_ENV=test AUTH_MODE=dev ENCRYPTION_PROVIDER=local`,
local storage, mock translation, `TEST_DATABASE_URL` and `DATABASE_URL` on
`flowdoc_treev1_test`.

| Gate | Result |
| --- | --- |
| Server suite | **140 files / 1677 tests passed**, 0 failed, 0 skipped |
| React package | **37 files / 269 tests passed** |
| MCP package | **2 files / 13 tests passed** |
| `@flowdoc/app-web` | **17 files / 125 tests passed** |
| `flowdoc-template-authoring` | **4 files / 82 tests passed** |
| Root `npm run typecheck` | **PASS** |
| Root `npm run build` | **PASS** |
| Go suite (`go test -count=1 ./...`) | **PASS** for all `apps/flowdoc-app` packages |
| `templates:validate -- templates/tree-starter/1.0.0.yaml` | **PASS** — schema 1, canonical hash printed |
| `docs:html` + `docs:html:check` | **PASS** — guide current |
| `docs:mcp:check` | **PASS** — 23 tools current |
| Release checks (`node --test scripts/tree-security-release-checks.test.mjs`) | **17 tests passed** |
| `git diff --check` | **PASS** |

### Live proofs

All proofs used their own isolated Compose project and free ports. Foreign
containers on the documented stacks were not stopped. Shared Redis rate keys
(`flowdoc:rate:v1:*`) were cleared before browser proofs.

| Proof | Result |
| --- | --- |
| `node scripts/app-tree-e2e.mjs` | **PASS** — Dex → Go BFF → Node API → Vite; blank-tree authoring persisted across reload; structured review submit/return/resubmit; self-accept `403`; second identity accepted every required section; tree accepted |
| `node scripts/tree-two-tab-sync.mjs` | **PASS** — two tabs in one Go app session kept one live Hocuspocus socket each and received the typed marker within 5 s |
| `node scripts/tree-multi-instance-e2e.mjs` | **PASS** — all three instances; recipient SSE reset/replay, hidden-node silence, instance failover/catch-up, owner history (`baseline 1` + `move 2`), cross-instance restore |
| `node scripts/tree-collaboration-security-e2e.mjs` | **PASS** — both instances closed every admitted room on rename/reorder/reparent/add/remove/restore/template apply; dropped wake-up recovery, stale-store and 16 MiB wire/document limits all passed; logs token-free |

`npm run e2e` and `npm run app:e2e` both resolve to
`node scripts/app-tree-e2e.mjs`.

## Whole-branch review fixes (2026-12-09, follow-up)

The Stage 5 review found five server-side blockers. They are fixed on the same
branch; the BFF/SPA round has not started.

| Gate | Result |
| --- | --- |
| Focused review-defect suites | **PASS** — 14 files / 99 tests |
| Full server suite | **PASS** — 142 files / 1700 tests, 0 failed, 0 skipped |
| Full Go suite | **PASS** — all `apps/flowdoc-app` packages |
| Fresh `0001`–`0010` migrate, status, idempotent rerun | **PASS** — `Applied: 10`, `Pending: 0` |
| `db:migrate:down -- 10`, then up again | **PASS** — reverted and reapplied 0010 |
| Root typecheck / build | **PASS** |
| `git diff --check` | **PASS** |

### Blockers closed

1. **Canonical capabilities.** `submitSection` now requires the canonical
   `edit` capability from `resolveNodeCapabilities`; accept/return/reopen
   already required `review`, and tree transitions require `manage_tree`.
   HTTP prechecks for review/lock/tree transitions now authorize only top-level
   `read`, so the canonical grant wins in both directions (top-level owner with
   a reviewer grant cannot submit; top-level viewer with an editor grant can).
   Service and HTTP disagreement tests cover both directions.
2. **SSE fail-closed.** Admission resolves the tree address and pin, requires a
   canonical grant for pinned trees, and rejects grantless owner tokens with
   `403 TreeForbidden`. `hasCanonicalTreeGrant` accepts a section grant without
   widening it. Replay/live delivery closes a pinned subscriber when
   `loadSnapshot` returns `null`; unpinned legacy documents keep the
   legacy-owner path. Tests cover grantless owner, mixed pinned/unpinned
   documents, pinned-null replay silence, and hidden-section recipient behavior.
3. **Durable review/lock/invalidation stream.** Submit/accept/return/reopen,
   block lock/unlock, tree accept/return/reopen, and content invalidation append
   one `document_tree_events` row in the same transaction as the mutation, then
   publish its `eventSeq` after commit. Review/lock rows use
   `type='tree.changed'`, `review_only=true`, do not bump `tree_version`, and do
   not close editing rooms (`invalidateRooms:false`; room head ignores
   review-only rows). A real Postgres two-hub proof covers immediate delivery,
   second-instance delivery, disconnect/replay, and a replay cursor that does
   not repeat the acknowledged event.
4. **Atomic content invalidation.** `tree_content_invalidations` is a mandatory
   transactional outbox written in the content store transaction, including
   no-history stores. Review/read/lock paths drain it under the tree lock and
   fail closed if an unprocessed row appears after the pre-drain. The captured
   section digest is compared to the latest accept digest, so edit-then-undo
   stays invalidated. An unref'd sweeper retries failed drains; failures are
   logged. Tests cover post-submit edit, edit/undo, no-history stores,
   tree-invalidation draining, and an injected pending row.
5. **Restore body closed.** The restore route uses `bodyFields(req.body,
   ['version'])`; an unknown field returns `422 InvalidRequest`.

### Schema/event design

- Migration `0010_tree_review_stream.sql` drops the
  `(document_id, tree_version)` uniqueness (several review rows may share a
  version), adds `document_tree_events.review_only` and a partial room-head
  index, and creates the `tree_content_invalidations` outbox with a pending
  unique index and a drain index.
- `event_seq` remains the only replay cursor. Review rows are delivered by SSE
  but excluded from `loadTreeRoomEventHead`, which drives room fencing and
  admission generation checks.
- The outbox owns the edit-to-invalidation transition. Review paths never accept
  over a pending row; the sweeper closes a missed-drain gap without rolling back
  committed content.
- Migration `0009`'s role-grant loop now enumerates `current_schema()` instead
  of hard-coded `public`, so isolated-schema migration tests remain correct.
- `0010` grants the outbox to `flowdoc_tree_runtime` (SELECT/INSERT/UPDATE/
  DELETE) and `flowdoc_tree_retention` (SELECT only). Its down migration deletes
  the review-only rows it introduced before restoring the one-event-per-version
  constraint.

### Review-defect follow-up (2026-12-09)

- **Outbox permissions.** The fresh-schema migration test asserts runtime DML
  and retention read-only privileges; the restricted-role probe inserts,
  selects, updates, and deletes an invalidation row as the runtime member.
- **History uniqueness.** The history snapshot/event join filters
  `review_only=false`; a regression writes review activity at a structural
  version and proves `listTreeHistory` paginates one row per version.
- **Unpinned legacy content.** Content stores for unpinned trees skip the
  schema-1 digest/outbox work; a regression stores legacy content and then
  consumes a pre-existing invalidation row after the tree is unpinned.
- **Rollback with review data.** The down migration deletes 0010 review rows
  before restoring uniqueness; the migration test commits shared-version review
  rows, rolls back 0010, and asserts one structural row survives.
- **Outbox atomicity.** An injected outbox write failure proves the content
  bytes and history row roll back together and no invalidation row appears.

### BFF/listing follow-up (2026-12-09)

| Gate | Result |
| --- | --- |
| Focused Go (`go test ./internal/httpserver`) | **PASS** |
| Full Go suite | **PASS** — all `apps/flowdoc-app` packages |
| Full server suite (fresh DB) | **PASS** — 142 files / 1700 tests, 0 failed, 0 skipped |
| `@flowdoc/app-web` tests | **PASS** — 17 files / 125 tests |
| `@flowdoc/app-web` typecheck / build | **PASS** |
| `node scripts/app-tree-e2e.mjs` | **PASS** — gallery reload listing and two-tab review SSE assertions |
| Root typecheck / build | **PASS** |
| `git diff --check` | **PASS** |

- **SSE grants through the BFF.** The token source now recognizes
  `/api/events?documents=…`, verifies each unique document with its own
  viewer-scoped metadata call, and mints one token carrying an independent
  tree-wide grant per resolved tree. It dedupes documents/trees, rejects more
  than the eight-grant limit before any metadata call, ignores client-supplied
  grants, and refuses the whole stream when any document is non-tree, unknown,
  out of scope, or unverifiable. Event tokens are not cached.
- **Go regressions.** Tests cover per-tree grants with per-document viewer
  credentials, duplicate collapse, mixed good/bad documents, >8 rejection,
  non-tree/unknown/forbidden/outage verdicts, forged `treeGrants`, and the
  empty/absent parameter edge.
- **Gallery visibility.** A bucket/prefix-scoped `read` token may now list a
  pinned tree's summary without a per-tree grant. Section-scoped grants and
  out-of-scope prefixes remain excluded, and content/section data is never
  part of the summary. Opening the tree still mints a verified grant.
- **Browser proof.** `app-tree-e2e` reloads the gallery and asserts the created
  tree is still listed, and asserts the author tab updates the Overview state to
  accepted when the second identity accepts it, without a reload (BFF-proxied
  review SSE).

### Remaining for the BFF/SPA round

- Comments and history UI. The server/history reads and their pagination are
  covered, but the SPA has no comments or version-history surfaces yet.
- Expanded proofs beyond the single-tree author/reviewer flow: multi-instance
  review replay, restore/erasure, and section-recipient SSE grants.

## Proof/fixture migration

- Tree manifests in the live proofs, seeds, and the committed starter use
  `schema: 1`, `kind: tree`, section-owned `blocks`/`checks`, and `review`/
  `workflow` as required by the schema-1 parser.
- Seeded node content bonds are exactly `{"kind":"document"}`. The temporary
  `template: null` field from the pre-reset shape made the snapshot loader fail
  closed with HTTP 500.
- Seeded nodes use the pinned placement keys (`root`, `overview`, `details`,
  etc.) so `presence: required` placement checks pass.
- Proof SQL no longer writes the removed `templates.schema_version` or
  `document_trees.migration_state` columns.
- The baseline history row is now `source: "mutation"` (the version writer’s
  first-writer baseline), not `source: "backfill"`; the multi-instance proof
  asserts that actual contract.
- Removed obsolete Phase-1 proof scripts and fixtures:
  `scripts/e2e*.mjs`, `scripts/app-e2e.mjs`, `scripts/app-showcase-e2e.mjs`,
  `scripts/app-two-tab-sync.mjs`, `scripts/tree-authoring-e2e.mjs`,
  `scripts/tree-viewer-readonly.mjs`, `scripts/tree-outline-navigation.mjs`,
  and `templates/vendor-policy/`.

## Dead-surface matrix

The exact plan matrix was run; negative tests that assert a symbol is gone are
the only remaining hits.

| Check | Result |
| --- | --- |
| `apps/web` / `@lexical-collab/web` / `dev:web` outside historical docs | Only retirement notes in ADR 0002 and `DECISION_LOG.md`, plus release assertions that `dev:web` is undefined |
| `templateRoles` in packages/apps/scripts/templates/openapi | Only Go assertions that the claim is absent and server route/openapi assertions that it is gone |
| `schema: 3` / `schema-3` in packages/apps/scripts/templates | Only negative parser/route tests; no live manifest or comment |
| Public archive routes/tools (`/api/documents/{id}/export`, `/api/buckets/{bucket}/documents/import`, `export_flowdoc`, `import_flowdoc`) | No live route, OpenAPI operation, script, or MCP tool. The dead unmounted `flowdoc-routes.ts` was deleted; support-only `flowdoc/export-service` and `import-service` remain as planned. Negative tests still assert the routes are absent |
| `owner-only-migration-tree`, legacy migration fixtures, removed columns | None in packages/apps/scripts/templates |
| Old proof entry points and `vendor-policy` | None |
| Docs (current guides, excluding historical `docs/superpowers/`, `docs/adr/`, and `DECISION_LOG.md`) | Reconciled for trees/section review/tree grants; no live `templateRoles`, schema-2 template guide, or archive runbook reference |
| `kind: 'tree'` / `schema: 1` declarations | Present in the tree manifest parser, template-authoring fixtures, starter, and live proofs |

## Deviations from the written plan

1. **The four plan-named browser proofs changed identity.** Deleting
   `apps/web` removed the sandbox that `tree-authoring-e2e.mjs`,
   `tree-viewer-readonly.mjs`, and `tree-outline-navigation.mjs` drove. The live
   set is now `app-tree-e2e` (authoring + review), the rewritten
   `tree-two-tab-sync` (Go app two-tab sync), `tree-multi-instance-e2e`, and
   `tree-collaboration-security-e2e`. No live proof was skipped or weakened:
   authoring/review coverage moved to the real Go app, and the two-tab proof
   asserts one steady-state live socket per tab plus marker propagation.
2. **`yaml` moved from server devDependencies to dependencies.** The production
   Docker image runs `npm ci --omit=dev`; without the move every multi-instance
   server crashed on import with `ERR_MODULE_NOT_FOUND: yaml`.
3. **Dead archive surface cleanup extended beyond the task's explicit file
   list.** `packages/server/src/flowdoc-routes.ts` was unmounted but still
   declared the retired public routes, and three smoke scripts still called
   them. The file and `smoke:flowdoc` / `smoke:mcp` scripts were removed, and
   the CI database script now stops after migrate/status/templates/tests/
   idempotence. This was required for the plan's own archive grep to pass.
4. **Broader current docs were reconciled.** The tree reset had left
   `docs/templates.md`, `docs/concepts.md`, `docs/glossary.md`,
   `docs/SECURITY.md`, `docs/troubleshooting.md`, `docs/operations.md`,
   `docs/getting-started.md`, and the embedding guide describing schema-2
   templates, `templateRoles`, and `.flowdoc` routes. They now describe schema-1
   trees, section review, tree grants, and database/asset backups. Historical
   decision records under `docs/adr/` and `docs/superpowers/` were left intact.
5. **Release-check tests assert the new shape.** They now cover the committed
   schema-1 starter, the absence of `vendor-policy`, schema-1 proof manifests,
   `app:e2e`/mise retargeting, removal of the Phase-1 showcase/two-tab scripts,
   and `apps/web` removal.

## Whole-branch review should scrutinize

- The two-tab proof counts **live** sockets (transient StrictMode/retry sockets
  may open and close); confirm that is the intended steady-state invariant.
- `tree-local-seed.mjs` is now a manual dev seed only; confirm no remaining doc
  claims that it drives a deleted viewer proof.
- Support-only `flowdoc/export-service` and `import-service` modules remain in
  the tree v1 branch by plan, with no HTTP route or MCP tool. Confirm no future
  mount reintroduces the retired surface accidentally.
- Historical `docs/adr/0017` and `DECISION_LOG.md` still describe `.flowdoc`;
  they are decision history, not current guides.
- `scripts/ci.mjs` now runs the database/test gate without the retired FlowDoc
  smoke. Confirm the live tree proofs are sufficient CI substitutes.
- The multi-instance proof seeds directly through SQL; confirm its manifest
  hash and placement keys stay in lockstep with the schema-1 parser.
- No auth/JWT surface was changed in this stage; confirm the parallel auth
  branch still rebases cleanly on the deleted `apps/web`/smoke scripts.

## Remaining release follow-up

Only the full-size Compose load/soak run remains outside this stage's gate.
