# Tree v1 Reset — Single Tree-Only Template Model

**Status:** design for approval
**Date:** 2026-12-09
**Plan baseline:** `github/main` `e407416` (includes PR #16 tree-adoption readiness docs and PR #17 `packages/template-authoring`)
**Supersedes (model):** `2026-12-08-template-tree-blueprints-design.md`, `2026-12-08-tree-section-features-design.md`
**Invalidates premises of:** `2026-12-09-tree-authoring-adoption-design.md` (schema 3)

## Intent

Reset FlowDoc to one document model: a **tree** built from a **tree template v1**. Delete the legacy document-template v1/v2 model and its per-document workflow, requirements, sign-off, locks, and checks. Fold review into the tree model as section-level status, checks, and sign-off with a tree-level aggregate. All existing data and templates are wiped; the schema is a fresh baseline, and the tree manifest moves from schema `3` to schema `1` because it is now the only template kind.

The product keeps everything that makes the tree engine useful — structure authoring, canonical grants, history/restore, collaboration, lifecycle/privacy — and drops the second, document-scoped template stack.

## Why now

- Two template models and two authorization models (`templateRoles` vs `treeGrants`) double the security surface, the API, the UI, and the tests.
- Tree sections currently depend on nested document templates for review behavior, so the tree model is not self-contained.
- The product direction is tree-structured authoring. Carrying flat/sectioned document templates preserves a model with no owner.
- Nothing in production must survive: the reset is a deliberate, announced wipe.

## Goals

1. One template kind: `schema: 1`, `kind: 'tree'`; one document kind: tree.
2. Section types own content blocks and checks; review is section-level with a tree aggregate.
3. Delete document-template v1/v2 code, routes, claims, tables, UI, fixtures, and docs.
4. Delete the legacy-tree migration feature: with no legacy rows, there is nothing to migrate.
5. A permissive built-in blank template is the deployment default; a structured starter remains.
6. Fresh baseline schema and migrations containing only the final model.
7. Tree creation, authoring, section review, history, collaboration, and lifecycle work end to end in the Go app. `apps/web` is retired at the end of the reset; the Go BFF + React SPA is the only client.

## Non-goals

- Full-size Compose load/soak (still the one post-merge release follow-up).
- Removing `AUTH_MODE=dev` (separate design, `2026-12-09-dev-auth-mode-removal-design.md`).
- New comment/anchor/asset capabilities; existing ones stay.
- Multi-tree documents, tree-in-tree, host-rendered section review.
- Importing legacy FlowDoc archives built from document templates (data is wiped; archive import keeps its current asset/comment/tombstone rules for v1 documents only).
- A visual tree-template authoring UI.
- Scoped recipient grants in the Go app: both demo Dex users are tree-wide owners; section-scoped grants remain server-complete but are not exposed in the app this phase.
- User-facing archive import/export. Tree-level export/import is a follow-up; the reset keeps no public archive surface for a model that no longer has a reachable standalone document.
- Changing the Go app's Dex/session model beyond what tree access requires.

## Anti-goals

- Keeping a compatibility shim that accepts schema-3 manifests after the rename.
- Inferring tree grants from document roles or bucket roles.
- Preserving document-template tables "just in case".
- A review model that can accept a tree while a required section is unaccepted.
- Reintroducing block-scoped sign-off as a parallel mechanism.

## Constraints

- **Nothing survives**: dev, test, and any deployed database are recreated. No in-place upgrade path is promised.
- Migrations are a fresh baseline; no `0007`–`0017` compatibility is retained.
- Tree access is only through canonical `treeGrants`; the BFF mints a tree-wide grant only after verifying the document is a tree in the session's bucket/prefix, and never from client input.
- Tokens: the 15-minute admission cap stays; `templateRoles` is removed from claims.
- Built-in templates are hash-pinned and reissued under the new schema; their `(id, version)` identities remain valid but old hashes are irrelevant after the wipe.
- No new runtime dependency.
- Server remains authoritative for policy, checks, review, and limits.

## Approaches considered

### Reset mechanics

1. **Forward purge migration (`0018`)** — keep `0007`–`0017` and add a destructive migration. Deployable, but keeps dead DDL and hash/checksum history for a model that no longer exists.
2. **Fresh baseline (chosen)** — delete `0007`–`0017` and replace them with a small v1 schema; every database is recreated. Cleanest end state, no legacy DDL, matches "nuke everything".
3. **Fresh baseline but keep history** — squash only template tables. Leaves split numbering and a half-legacy chain for no benefit.

### Section content and checks

1. **Free-form sections with presence/word checks only** — smallest, but loses required-table and required-cell checks the showcase depends on.
2. **Optional structured tables over free-form text** — middle ground with weaker guarantees.
3. **Section types own blocks and checks (chosen)** — moves today's block/check model into the tree manifest. Existing check kinds survive; the editor and projection are reused, re-keyed from document to section node.

### Review granularity

1. Tree-level only — simple, but legal/finance reviewers cannot sign different sections.
2. **Section-level with tree aggregate (chosen)** — per-section status/checks/sign-off, required sections gate tree acceptance.
3. Checks only, no sign-off — smallest surface, drops the review product.

### Bare documents

1. Keep an untemplated document surface — a second user-facing model.
2. **Trees only, plus a permissive blank template (chosen)** — one code path; scratch authoring is a permissive tree.

## Target model

### Template manifest v1

`TreeTemplateManifest` becomes:

```ts
{
  schema: 1;
  kind: 'tree';
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  acl: Record<string, {label: LocalizedText; capabilities: TreeCapability[]}>;
  authoring: TreeAuthoringPolicy;
  workflow?: {id: string; version: number};      // omit for no review
  sectionTypes: Record<string, TreeSectionType>;
  tree: {root: TreePlacement};
}
```

`TreeSectionType` gains content-definition fields and a review mode:

```ts
{
  label; instructions?;
  content: {kind: 'document'} | {kind: 'host'; ...};
  blocks: TemplateBlock[];           // ordered; keys unique per section type
  checks: TemplateCheck[];           // same kinds as today, block-targeted
  lockOverrideRoles?: string[];
  review: 'required' | 'optional' | 'none';   // default 'required' when workflow exists
  authoring?; acl?; hostTypes?;
}
```

- Nested document-template pins (`content.template`) are removed; section content is instantiated from the section type itself.
- Placement-level `blocks`/`checks` overrides are not supported in v1; a placement chooses a section type.
- Existing limits (depth, placements, roles, manifest bytes) stay. Validation rejects schema 3, unknown kinds, and any `content.template`.

### Review model

**Section states** (stored as the latest transition in `tree_review_events`, not a mutable column):

- `draft` — no submit yet, or acceptance invalidated.
- `submitted` — a principal submitted the section at a recorded content digest.
- `accepted` — a different principal accepted that exact digest.
- `returned` — a reviewer returned it with a reason; the section is editable again.
- `changed` — derived: the section had an accepted digest but its current digest differs. It behaves as `draft` for gating and requires resubmission.

**Section transitions:** `submit`, `accept`, `return`, `reopen`. A submit records the section digest (content + block rows + lock state) and the submitting principal. Accept binds to that digest; returning records a reason and clears the pending submit but keeps history. Reopen clears the acceptance and marks the section `changed` until resubmitted.

**Invalidation:** any of these makes an accepted section `changed`: content update, block add/remove/lock/unlock, label change, placement change (reorder/reparent), section-type change, or a template upgrade that changes its blocks/checks/workflow. An edit followed by an undo stays invalidated because the digest changed and history is append-only. Structural changes elsewhere in the tree do not invalidate unrelated accepted sections; they do invalidate tree acceptance until the tree is accepted again.

**Tree aggregate** (derived, with `tree_review_events` recording each decision):

- `draft` — no required section submitted.
- `in_review` — at least one required section submitted and not all accepted.
- `accepted` — every `review: 'required'` section is `accepted` and every blocking check passes.
- `returned` — at least one required section returned and no acceptance since.
- Tree routes: `accept`, `return` (node ids + reason), `reopen`. There is no tree `submit` route; submitting the first required section puts the tree in review.

**Self-approval:** a principal may not accept a section they submitted or were the last substantive editor of. The author is the last editor recorded on the section, not the document's `created_by` (tree content documents are seeded under the tree owner). The tree-level accept requires `manage_tree` and may be performed by an owner who did not author the tree's content; section acceptance still requires a different principal. The demo uses the two Dex users for author and reviewer.

**Host sections:** `review` is forced to `none`; manifest validation rejects `review: 'required'` or `'optional'` on a host section, so a host section can never gate tree acceptance.

**Workflow:** reuse the `flowdoc/single-review@1` transition vocabulary, scoped to a tree with section targets. No new workflow engine. A template without `workflow` has no review transitions, all sections are `review: 'none'`, and the tree has no aggregate status beyond `draft`.

**Checks:** evaluated on demand over the section's blocks (the five existing kinds). Blocking checks prevent section submit and accept; advisory checks are reported only. Checks bind to the manifest `block_key`, resolved to the live block through `tree_section_blocks`.

**Locks:** block-level locks remain, keyed to the section node (`locked`, `readonly`); `lockOverrideRoles` come from the section type. Lock/unlock appends to `tree_section_block_lock_events` and invalidates acceptance.

### Data model (fresh baseline)

Keep the unrelated baseline (`0001`–`0006`: buckets/keys/transfers/concurrency/audit). Replace `0007`–`0017` with three migrations:

**`0007_templates_v1.sql`**
- `templates` without `schema_version`; manifest must be `schema: 1, kind: 'tree'` (CHECK on `manifest->>'kind'`).
- Immutability/hash rules unchanged.

**`0008_tree_v1.sql`**
- `document_trees` (pin, status, workflow columns, `accepted_at`, `acceptance_invalidated_at`), `document_nodes`, `document_tree_content`, `document_tree_events`, `document_tree_snapshots` (snapshot format `kind: 'tree-snapshot', version: 1`; no schema-1/2 discrimination), `document_tree_migration_*` **deleted**.
- `tree_section_blocks` keyed by `(tree_document_id, node_id, block_id)` plus `block_key` (the manifest key checks target), with type/label/instructions/required/readonly/locked/placement/section-type, FK to `document_nodes` CASCADE. Restore re-seeds these rows from the snapshot/current manifest, preserving `block_key` and any surviving live `block_id`.
- `tree_section_checks` are manifest-only (no table).
- `documents` loses `template_id`, `template_version`, `template_schema_version`, `workflow_id`, `workflow_version`, `digest_version`, `acceptance_invalidated_at`; keeps identity, bucket/key, encryption, versions, `created_by`.
- Delete `document_blocks`, `document_sections`, `document_block_signoffs`, `document_status_events`, `document_block_lock_events`, `comment_blocking_events`; keep `comment_threads.block_id` for block-anchored comments and remove only the blocking columns.

**`0009_tree_review_lifecycle.sql`**
- `tree_section_signoffs` (`seq`, tree, node id, decision, digest, workflow id/version, actor, reason, created_at; insert-only; **no FK cascade** — evidence survives node removal and is redacted on erasure).
- `tree_review_events` (`seq`, tree, from/to state, node ids, transition, guard results, decision context; insert-only).
- `tree_section_block_lock_events`.
- Lifecycle/privacy/ledger tables from `0017` carry over, with the new review tables enrolled in shredding, holds, export, and erasure: erasure keeps the sign-off decision, digest, and actor id but redacts reason text and document locators, matching the ledger policy.
- Indexes for required-section gating and pending-review queries.

Removal order for fixtures/tests: `document_tree_content` → snapshots → events → nodes → trees → documents, as today.

### Template upgrade

Preview/apply now diffs placements **and** each section's blocks, checks, review mode, and workflow:

- Blocks are matched by `block_key`: existing rows keep their live `block_id`, new keys are seeded, removed keys are retired while their text stays in the content document.
- Required/readonly/label changes update the block row; checks and workflow changes are policy-only.
- Any accepted section whose blocks, checks, review mode, or workflow changed becomes `changed`; the tree acceptance is invalidated. The plan hash covers these diffs, and an unresolvable conflict fails closed.

### Restore

Restore preserves node ids where the snapshot has them, re-seeds `tree_section_blocks` from the snapshot/current manifest, retains sign-off evidence (no cascade), and marks tree acceptance invalidated after a structural restore.

### Authorization

- `treeGrants` remains the only tree authorization input.
- `templateRoles` is removed from `AccessClaims`, the Go BFF issuer/claims, tests, and docs. If any non-tree code still needs a role, it uses the document role/capability, not template roles.
- The legacy migration-grant routes, evidence table, service issuer, and `flowdoc/owner-only-migration-tree` are deleted.
- Section ACL comes from the section type/placement; owner-only `manage_tree` semantics are unchanged.

### API and protocol

- Tree templates: `GET /api/templates`, `GET /api/templates/{id}/versions/{version}` return `kind: 'tree'` only.
- Tree creation: existing tree endpoints; the default template becomes `flowdoc/blank-tree@1.0.0`.
- New tree review routes:
  - `GET /api/documents/{id}/tree/requirements` — per-node blocks, checks, status, and aggregate.
  - `POST /api/documents/{id}/tree/sections/{nodeId}/submit|accept|return|reopen`.
  - `POST /api/documents/{id}/tree/sections/{nodeId}/blocks/{blockId}/lock`.
  - Tree-level `POST /api/documents/{id}/tree/accept|return|reopen`.
- Delete all `/api/documents/{id}/requirements`, `/blocks/*`, `/submit|accept|return|reopen`, and comment-blocking routes.
- Document archive export/import is removed from the public API, OpenAPI, and UI. The server modules remain support-only until a tree-level archive replaces them; standalone imported documents are not reachable through the product.
- OpenAPI: regenerate the template schemas (`schema: 1, kind: 'tree'`), add tree review paths, delete the 9 document-review operations.
- MCP: replace the 11 document-template/review tools with tree equivalents (`list_templates`, `create_tree`, `get_tree_requirements`, `submit_tree_section`, `accept_tree_section`, `return_tree_section`, `reopen_tree_section`, `set_tree_block_lock`); regenerate `docs/mcp-tools.json`.

### Built-in templates

- `flowdoc/blank-tree@1.0.0` — one `section` type, no blocks/checks, no workflow, `review: 'none'`, `addChildren: 'any'`, unlimited children, root rename allowed, root removal forbidden, add at root and as children.
- `flowdoc/default-tree@1.0.0` — structured starter retained, now schema 1 with section blocks/checks and section review.
- `flowdoc/owner-only-migration-tree@1.0.0` — deleted.
- `FLOWDOC_DEFAULT_TREE_TEMPLATE` defaults to `flowdoc/blank-tree@1.0.0`; readiness verifies the pinned hash.

### Clients

`apps/flowdoc-app` (Go BFF + React SPA) is the only product client and the adoption target:

- **BFF tree grants.** The BFF verifies the requested document is a tree in the session's bucket/prefix, then mints a canonical tree-wide `treeGrants` entry for that tree with a ≤5-minute TTL. It never infers a grant from the bucket role and never accepts a client-supplied grant. The SPA holds no tokens; collab and API tokens stay server-side and cookie-scoped.
- **Gallery and creation.** The template gallery lists `kind: 'tree'` templates; "New document" creates a blank tree from `flowdoc/blank-tree@1.0.0`; structured templates are selectable.
- **Tree page.** Outline with add-at-root and add-child, rename, reorder/reparent, remove, driven only by server-returned policy; one section editor at a time bound to its collab token; outer editor/scroll and 128-node stability preserved.
- **Section review.** Status, blocking/advisory checks, submit/accept/return, block list, and block locks driven by the tree requirements projection. Owner cannot accept a section they submitted or last edited.
- **Live updates.** Tree SSE subscription for structure and review changes, with reconnect/replay and no hidden counts.
- **Removal.** Delete the Phase 1 template gallery, requirements panel, sectioned-document page, and their API/hooks/types.
- **`apps/web`:** remains as a reference only while the Go app reaches parity within this reset, then is deleted with its workspace entry, CI job, scripts, and docs. No new work lands there.
- `packages/react`: unchanged except review-panel presentation primitives if needed; no template protocol types.
- `packages/template-authoring`: the manifest preview/publish package added on main must move to schema-1 tree manifests (its fixtures, model, preview, and publish http client). It is the only manifest-authoring UI and keeps its own suite plus app e2e coverage.

## Deletion inventory (server)

Delete: `templates/checks.ts`, `lock.ts`, `policy.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `workflow.ts`, `registry.ts`, `instantiate.ts` (after tree seeding moves), the document-template parts of `validate.ts`/`types.ts`/`manifest.ts`/`routes.ts`, `access.ts` document paths, `tree/migration*.ts`, `tree/upgrade.ts` legacy paths, the document-review MCP tools, and — at the end of the reset — `apps/web` entirely (workspace entry, CI job, scripts, docs references, and its e2e suites).

Rewrite: `tree/instantiate.ts` (section blocks/checks from the section type), `tree/authoring.ts` (add seeds blocks; review invalidation), `tree/restore.ts`, `tree/upgrade.ts` (v1 pins only), `tree/snapshot.ts` (format version), `templates/db.ts` (kind check), `collab.ts` (remove template section authorization), `db.ts`/`markdown.ts` (no `document_blocks`; block projection re-keyed to nodes), `comments-db.ts` (no block blocking).

Tests: delete the ~222 document-template review/requirements/check/policy cases and their fixtures; rewrite the template registry/create/validate suites for tree-only manifests; add section review lifecycle, block checks, section locks, acceptance gating, and invalidation tests. Delete the app-web 117 template/review cases and the web template gallery suite; add tree template gallery/review panel cases.

Fixtures/scripts: delete `templates/vendor-policy/1.0.0.yaml`, `scripts/templates/controlled-policy.json`, and the `vendor-policy` publish steps in `ci.mjs`, `app-stack.mjs`, `e2e-run.mjs`, `e2e.mjs`; add tree v1 fixtures (blank + structured) and update the four tree proof scripts to schema 1.

## Staged cutover

Each stage ends green and can be reviewed independently.

1. **Schema + model.** Fresh baseline migrations, manifest/type changes, delete document-template server modules, section blocks/checks on instantiate, tree snapshot format. Gates: server suite (rewritten), empty-DB migration, typecheck/build.
2. **Review engine.** Section sign-offs/events, gating, invalidation, locks, requirements projection, review routes. Gates: review lifecycle + real-Postgres tests, OpenAPI coverage.
3. **Protocols.** OpenAPI regeneration, MCP tools, docs drift checks. Gates: openapi/mcp suites, docs checks.
4. **Clients.** Go adoption: BFF tree grants, tree gallery, tree page with authoring and section review, SSE, and browser proof; remove the Phase 1 template/requirements UI. `apps/web` stays as a reference until the Go browser proof passes, then is deleted. Gates: Go BFF tests, app-web suite, React/web suites where still present, browser proof (create blank tree → add root-level and nested sections → edit → submit → return → accept → tree accepted), builds.
5. **Cleanup + proof.** Delete `apps/web`, migration/legacy paths, and fixtures; update tree proof scripts and seeds to schema 1; run all four live proofs, release checker, and a whole-project review.

## Verification

- Full server suite with `TEST_DATABASE_URL` (0 skips), React, app-web, MCP, typecheck, build, docs drift, `templates:validate` on a tree template. `apps/web` is gone from the workspace, CI, and docs.
- Go BFF: `go test ./...` plus the SPA suite, and a test proving a tree grant is minted only for a verified tree in the session's bucket/prefix and never from a client-supplied id.
- Empty-database migration applies the fresh baseline; `db:migrate:status` clean; a second apply is idempotent.
- Grep assertion: no `AUTH_MODE` dependency introduced here; no `templateRoles`, no `schema: 3`, no document-template routes, no `/api/documents/{id}/requirements`, no document `blocks/*` review routes.
- Browser proof in the Go app: blank tree with root-level and nested sections; structured tree with a required section, a failing check, submit, return, accept, and tree acceptance only after required sections pass. A self-accept attempt is rejected; a host section declared required is rejected at manifest validation.
- Upgrade proof: a block/check/workflow change marks an accepted section `changed`, invalidates tree acceptance, and preserves live block ids for unchanged keys.
- Erasure proof: section sign-offs/events survive as audit with reason and locators redacted; holds and shred still behave.
- Collaboration/lifecycle proofs rerun on the v1 model; release checker passes.
- Whole-project review before merge (security + UX/accessibility), same gate as schema 3.

## Risks and open questions for approval

1. **Deleting the legacy migration feature** follows from a full wipe, but it removes a shipped capability. Confirm it is acceptable (recommended: delete).
2. **`templateRoles` removal** touches the Go BFF claims surface. If any external host still mints template roles, this is a breaking token change — accepted as part of the reset.
3. **Review vocabulary:** states `draft/submitted/accepted/returned/changed`, section return reasons, and tree `accept/return/reopen` (no tree submit). Confirm this is the desired product vocabulary.
4. **Block-level sign-off** is dropped in favor of section-level sign-off; block checks and block locks remain. Confirm.
5. **Archive deferral** means exported archives produced before the reset cannot be imported into v1. Content is recoverable only from backups taken before the wipe. Confirm that is acceptable.
