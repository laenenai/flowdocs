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
| First `npm run db:migrate` | **PASS** — applied `0001`–`0009` |
| Second `npm run db:migrate` | **PASS** — `Database schema is up to date.` |
| `npm run db:migrate:status` | **PASS** — `Applied: 9`, `Pending: 0` |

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
