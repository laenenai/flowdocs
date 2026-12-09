# Tree v1 Reset Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make FlowDoc a single tree-only product: schema-1 `kind: 'tree'` templates, section-owned blocks/checks, section review with a tree aggregate, a fresh baseline schema, and `apps/flowdoc-app` as the only client.

**Architecture:** Replace the document-template v1/v2 stack with one tree model. Section types own content blocks, checks, and review mode; `tree_section_blocks` materializes those blocks per node; review is section-level with append-only sign-offs/events and a derived tree aggregate. Migrations `0007`–`0017` become a three-file fresh baseline. The Go BFF verifies a tree in the session's bucket/prefix and mints short-lived canonical `treeGrants`; the React SPA in `apps/flowdoc-app` gains the gallery, tree authoring page, section review, and tree SSE. `apps/web` is deleted at the end.

**Tech Stack:** TypeScript/Node (Express, pg, Lexical, Yjs, Vitest), PostgreSQL, Go 1.27 (BFF), React 19 + Vite, OpenAPI 3.1, MCP SDK.

**Spec:** `docs/superpowers/specs/2026-12-09-tree-v1-reset-design.md`

## Global Constraints

- One template kind: `schema: 1`, `kind: 'tree'`; one document kind: tree. No compatibility reader for schema 3.
- Section types own ordered `blocks` and `checks`; placements choose a section type. No placement-level blocks/checks overrides.
- Review states are exactly `draft`, `submitted`, `accepted`, `returned`, `changed`. Transitions are `submit`, `accept`, `return`, `reopen`. Tree transitions are `accept`, `return`, `reopen`; there is no tree `submit`.
- `review` defaults to `'required'` for a section type when the manifest declares `workflow`; a host section is always `'none'` and may never be `'required'` or `'optional'`.
- No self-approval: a principal may not accept a section they submitted or last edited. Tree accept requires `manage_tree`.
- Tree access is only through canonical `treeGrants`; the BFF mints a tree-wide grant only after verifying the document is a tree in the session's bucket/prefix, never from client input.
- Tokens keep the 15-minute admission cap; `templateRoles` is removed from server claims and Go BFF claims.
- Built-ins: `flowdoc/blank-tree@1.0.0` (deployment default) and `flowdoc/default-tree@1.0.0` (structured starter). `flowdoc/owner-only-migration-tree@1.0.0` is deleted. `FLOWDOC_DEFAULT_TREE_TEMPLATE` defaults to `flowdoc/blank-tree@1.0.0`.
- Existing limits stay: tree depth 16, placements 128, section types 32, ACL roles 50, manifest 256 KiB, label 256 bytes, instructions 4 KiB.
- Migrations are a fresh baseline. Delete `0007`–`0017`; no in-place upgrade. Nothing survives the wipe.
- No new runtime dependency.
- Server remains authoritative for policy, checks, review, and limits.
- `apps/web` receives no new work and is deleted at the end of the reset.
- No user-facing archive import/export: remove the public archive routes, OpenAPI operations, MCP tools, and UI. Keep `flowdoc/export-service` and `flowdoc/import-service` as support-only modules.
- `AUTH_MODE=dev` exists during implementation; tree work must not depend on auth changes. Run DB suites with `TEST_DATABASE_URL` and `AUTH_MODE=dev`.
- Stages are integration boundaries. Each task runs its focused test; full typecheck/build/grep gates run at the end of the stage that completes the cutover.
- Review evidence (sign-offs/events) is append-only and survives node removal. Erasure keeps decision, digest, actor, and node id; reason text and `decision_context` locators are redacted.

## Review Focus

1. **Restore vs sign-off evidence** — restoring a version re-seeds section blocks, preserves node ids where present, and must not delete sign-offs; restoration invalidates tree acceptance instead of silently restoring it. Pinned by `tree/restore.integration.test.ts` in Task 10.
2. **Host sections required** — a host section declared `review: 'required'` or `'optional'` must be rejected at manifest validation so it can never gate tree acceptance. Pinned by `templates/tree-manifest.test.ts` in Task 2.
3. **Upgrade invalidation** — a blocks/checks/review/workflow change must mark accepted sections `changed`, invalidate tree acceptance, and preserve live block ids for unchanged `block_key`s. Pinned by `tree/upgrade.integration.test.ts` in Task 10.
4. **Blank-template root adds** — `flowdoc/blank-tree@1.0.0` must allow creating the first root-level section and nested children, allow root rename, forbid root removal, and have no review gating. Pinned by `templates/default-tree.test.ts` in Task 3 and `tree/authoring.integration.test.ts` in Task 5.
5. **Erasure redaction** — review evidence must survive erasure with reason/locators redacted and decision/digest/actor retained, while holds still block erasure. Pinned by `tree/review-erasure.integration.test.ts` in Task 13.

---

## Stage 1 — Schema + model

### Task 1: Fresh baseline migrations

**Files:**
- Delete: `migrations/0007_templates.sql`, `migrations/0007_templates.down.sql`, and every `0008`–`0017` `.sql`/`.down.sql` pair.
- Create: `migrations/0007_templates_v1.sql`, `migrations/0007_templates_v1.down.sql`
- Create: `migrations/0008_tree_v1.sql`, `migrations/0008_tree_v1.down.sql`
- Create: `migrations/0009_tree_review_lifecycle.sql`, `migrations/0009_tree_review_lifecycle.down.sql`
- Modify: `packages/server/src/migrations.test.ts`
- Replace: `packages/server/src/tree/schema.integration.test.ts`

**Interfaces:**
- Consumes: existing `0001`–`0006` (buckets/keys/transfers/concurrency/audit).
- Produces: tables `templates`, `document_trees`, `document_nodes`, `document_tree_content`, `document_tree_events`, `document_tree_snapshots`, `tree_section_blocks`, `tree_section_signoffs`, `tree_review_events`, `tree_section_block_lock_events`, plus lifecycle/privacy/ledger tables from the retired `0017`.
- Produces columns: `documents.created_by`, `documents.created_by_name`; `comment_threads.block_id`; `document_trees.accepted_at`, `document_trees.acceptance_invalidated_at`, `document_trees.closed_at`.

- [ ] **Step 1: Write the failing migration test**

In `packages/server/src/migrations.test.ts`, add:

```ts
it('applies the tree v1 baseline with no document-template columns', async () => {
  await runMigrations({connectionString: TEST_DATABASE_URL, migrationsDir});
  const columns = await query(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'templates'`,
  );
  expect(columns.map((row) => row.column_name)).not.toContain('schema_version');
  await expect(
    query(
      `INSERT INTO templates (template_id, version, scope, status, label, manifest, manifest_hash)
       VALUES ('x', '1.0.0', 'deployment', 'published', '{}'::jsonb,
               '{"schema":3,"kind":"tree"}'::jsonb, 'h')`,
    ),
  ).rejects.toThrow(/templates_manifest_v1_check/);
});
```

In `packages/server/src/tree/schema.integration.test.ts`, replace the old `0015`/`0016` cases with:
- `tree_section_blocks` has primary key `(tree_document_id, node_id, block_id)` and unique `(node_id, block_key)`.
- `tree_section_signoffs.node_id` has no foreign key to `document_nodes`.
- `document_tree_snapshots.snapshot` rejects a payload not tagged `tree-snapshot`/version `1`.
- `tree_review_events` and `tree_section_signoffs` reject `UPDATE` and `DELETE` for the runtime role.

- [ ] **Step 2: Run it to verify it fails**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/migrations.test.ts src/tree/schema.integration.test.ts
```
Expected: FAIL on the old `templates.schema_version` column and the old `0015`/`0016` snapshot tests.

- [ ] **Step 3: Write the three baseline migrations**

`0007_templates_v1.sql` creates `templates` without `schema_version` and adds:

```sql
CONSTRAINT templates_manifest_v1_check CHECK (
  manifest->>'schema' = '1' AND manifest->>'kind' = 'tree'
)
```

Keep the scope/bucket CHECK and `templates_scope_idx`.

`0008_tree_v1.sql` creates the tree tables with these fixed shapes:
- `document_trees`: `document_id` PK/FK `documents(id) ON DELETE RESTRICT`, `tree_version`, `template_id`, `template_version`, `template_manifest_hash`, `accepted_at`, `acceptance_invalidated_at`, `closed_at`, `created_at`, `updated_at`. Pin columns are all-NULL or all-non-NULL.
- `document_nodes`: root/sibling indexes from the old `0013`; `content_document_id` nullable with `ON DELETE RESTRICT`; `content jsonb`, `placement_key`, `section_type_key`, `acl`.
- `document_tree_content`: `content_document_id` PK, `tree_document_id`, `detached_at`.
- `document_tree_events`: `event_seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE`, `(document_id, tree_version)` unique.
- `document_tree_snapshots`: `source IN ('mutation','restore','instantiate')`, and
  ```sql
  CHECK (snapshot->>'kind' = 'tree-snapshot' AND (snapshot->>'version')::int = 1)
  ```
- `tree_section_blocks`:
  ```sql
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  node_id text NOT NULL REFERENCES document_nodes(id) ON DELETE CASCADE,
  block_id text NOT NULL,
  block_key text NOT NULL,
  block_type text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  required boolean NOT NULL,
  readonly boolean NOT NULL DEFAULT false,
  locked boolean NOT NULL DEFAULT false,
  label jsonb NOT NULL,
  instructions jsonb,
  placement text,
  section_type_key text NOT NULL,
  PRIMARY KEY (tree_document_id, node_id, block_id),
  UNIQUE (node_id, block_key)
  ```
- Add `documents.created_by`, `documents.created_by_name`, and `comment_threads.block_id`; no template/workflow/digest/acceptance columns on `documents`; no blocking columns on `comment_threads`.

`0009_tree_review_lifecycle.sql`:
- `tree_section_signoffs` with `seq bigint GENERATED ALWAYS AS IDENTITY`, `tree_document_id`, `node_id` (no FK), `decision CHECK (decision IN ('accept','return','reopen'))`, `digest`, `workflow_id`, `workflow_version`, `actor_id`, `actor_name`, `reason`, `created_at`; insert-only.
- `tree_review_events` with `seq`, `tree_document_id`, `node_ids text[]`, `transition CHECK (transition IN ('submit','accept','return','reopen','changed','tree_accept','tree_return','tree_reopen'))`, `from_state`, `to_state`, `guard_results jsonb`, `decision_context jsonb`, `actor_id`, `actor_name`, `reason`, `created_at`; insert-only.
- `tree_section_block_lock_events` with `seq`, tree/node/block ids, `action CHECK (action IN ('lock','unlock'))`, actor, reason, `created_at`.
- Carry over `0017` lifecycle/privacy/ledger tables and functions, removing every `document_tree_migration_*` reference. In `tree_shred_document`, before deleting content, redact:
  ```sql
  UPDATE tree_section_signoffs SET reason = NULL
   WHERE tree_document_id = (SELECT tree_document_id FROM document_tree_content WHERE content_document_id = p_document_id);
  UPDATE tree_review_events SET reason = NULL, decision_context = NULL
   WHERE tree_document_id = (SELECT tree_document_id FROM document_tree_content WHERE content_document_id = p_document_id);
  ```
  Keep `node_id`, `decision`, `digest`, and actor ids. Add review indexes for `(tree_document_id, node_id, seq DESC)` and `(tree_document_id, seq DESC)`. Enroll both review tables in the insert-only trigger and runtime grants.

Delete every retired migration and down file with `git rm`.

- [ ] **Step 4: Run the migration and schema tests to verify they pass**

Run the command from Step 2. Expected: PASS. Then:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate:status
```
Expected: no pending and no drifted migrations.

- [ ] **Step 5: Re-apply on the same database to prove idempotence**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate
```
Expected: 0 applied, 9 already applied.

- [ ] **Step 6: Commit**

```bash
git add migrations packages/server/src/migrations.test.ts packages/server/src/tree/schema.integration.test.ts
git commit -m "feat(server): replace 0007-0017 with tree v1 baseline"
```

---

### Task 2: Manifest v1 — tree-only parser, section-owned blocks/checks/review

**Files:**
- Create: `packages/server/src/templates/block-manifest.ts`
- Modify: `packages/server/src/templates/tree-manifest.ts`
- Modify: `packages/server/src/templates/types.ts`
- Modify: `packages/server/src/templates/manifest.ts`
- Modify: `packages/server/src/templates/validate.ts`
- Test: `packages/server/src/templates/block-manifest.test.ts`
- Test: `packages/server/src/templates/tree-manifest.test.ts`

**Interfaces:**
- Consumes: `LocalizedText`, `TemplateBlock`, `TemplateCheck` from `types.ts`.
- Produces:
  ```ts
  export type TreeSectionReview = 'required' | 'optional' | 'none';
  export type TreeContentDescriptor =
    | {kind: 'document'}
    | {kind: 'host'; hostType: string; hostConfig: Record<string, unknown>;
       hostRoleExpectations?: {read?: string[]; edit?: string[]}};
  export type TreeSectionType = {
    label: LocalizedText; instructions?: LocalizedText;
    content: TreeContentDescriptor;
    blocks: TemplateBlock[]; checks: TemplateCheck[];
    lockOverrideRoles?: string[];
    review: TreeSectionReview;
    authoring?: Partial<TreeAuthoringPolicy>;
    acl?: Record<string, TreeCapability[]>;
    hostTypes?: string[];
  };
  export type TreeTemplateManifest = {
    schema: 1; kind: 'tree'; id: string; version: string; defaultLocale: string;
    label: LocalizedText; instructions?: LocalizedText;
    acl: Record<string, TreeTemplateRole>;
    authoring: TreeAuthoringPolicy;
    workflow?: {id: string; version: number};
    sectionTypes: Record<string, TreeSectionType>;
    tree: {root: TreePlacement};
  };
  export function parseTreeTemplateManifest(input: unknown, hostRegistry?: TreeHostRegistry): TreeTemplateManifest;
  export function parseManifestBlocks(value: unknown, path: string): TemplateBlock[];
  export function parseManifestChecks(value: unknown, path: string, blockKeys: ReadonlySet<string>): TemplateCheck[];
  ```
- Produces `parsePinnedTemplateManifest(input: unknown): TreeTemplateManifest` and `parseTemplateManifest(input: unknown): TreeTemplateManifest`; both reject any `schema !== 1` or `kind !== 'tree'`.

- [ ] **Step 1: Write the failing manifest tests**

In `tree-manifest.test.ts`:

```ts
it('accepts schema 1 tree manifests with section-owned blocks and checks', () => {
  const manifest = parseTreeTemplateManifest(validTreeManifest());
  expect(manifest.schema).toBe(1);
  expect(manifest.sectionTypes.overview?.review).toBe('required');
  expect(manifest.sectionTypes.overview?.blocks.map((b) => b.key)).toEqual(['summary']);
});

it('rejects schema 3 and any content.template', () => {
  expect(() => parseTreeTemplateManifest({...validTreeManifest(), schema: 3}))
    .toThrow(/schema must be 1/);
  expect(() => parseTreeTemplateManifest(withTemplatePin(validTreeManifest())))
    .toThrow(/content\.template: unknown field/);
});

it('rejects a host section that declares review required or optional', () => {
  expect(() => parseTreeTemplateManifest(hostTreeManifest({review: 'required'})))
    .toThrow(/host section review must be none/);
});

it('defaults review to required only when a workflow exists', () => {
  expect(parseTreeTemplateManifest(noWorkflowDefaultReview()).sectionTypes.overview?.review)
    .toBe('none');
  expect(parseTreeTemplateManifest(withWorkflowOmittingReview()).sectionTypes.overview?.review)
    .toBe('required');
});

it('rejects duplicate block keys and checks for unknown block keys', () => {
  expect(() => parseTreeTemplateManifest(duplicateBlockKeys())).toThrow(/duplicate block key/);
  expect(() => parseTreeTemplateManifest(checkForUnknownBlock())).toThrow(/unknown block key/);
});
```

In `block-manifest.test.ts`, assert the five check kinds, all block types, table columns, and the 256 KiB/label/instruction limits still apply. Assert an unknown check kind and a missing `table.columns` fail with the authored JSONPath.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/block-manifest.test.ts
```
Expected: FAIL on `schema must be 1` and unknown `content.template`.

- [ ] **Step 3: Implement the parser and shared block validator**

Move block/check validation out of the old document `validate.ts` into `block-manifest.ts`. Keep the existing check kinds and byte limits. In `tree-manifest.ts`:
- `ROOT_FIELDS` drops `legacyMigration`, adds `workflow`.
- `TYPE_FIELDS` adds `blocks`, `checks`, `lockOverrideRoles`, `review`.
- `PLACEMENT_FIELDS` drops `content` (builder call: the section type is the only content source).
- `parseContent` rejects any `template` field on document content.
- `parseSectionTypes` validates `blocks` with `parseManifestBlocks`, then `checks` with `parseManifestChecks` over the block-key set.
- Normalize `review`: explicit value wins; `host` forces `'none'` and rejects `'required'`/`'optional'`; a document section with no `workflow` forces `'none'` and rejects `'required'`/`'optional'`; with `workflow`, omission becomes `'required'`.
- Keep the existing reachability, policy, ACL, host, and byte-limit checks.

In `types.ts`, remove `Schema1DocumentTemplateManifest`, `Schema2DocumentTemplateManifest`, `DocumentTemplateManifest`, `assertDocumentTemplateManifest`, and `TemplateRecord.schemaVersion`. Keep `TemplateBlock`, `CheckKind`, `TemplateCheck`, `TemplateBlockType`, `LocalizedText`, `TemplateRecord`.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates
git commit -m "feat(templates): parse schema-1 tree manifests with section blocks and review"
```

---

### Task 3: Tree-only registry, built-in blank/default templates, template routes

**Files:**
- Modify: `packages/server/src/templates/db.ts`
- Modify: `packages/server/src/templates/default-tree.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Modify: `packages/server/src/env.ts` (only the default-tree reference if its type moved)
- Test: `packages/server/src/templates/db.test.ts`
- Test: `packages/server/src/templates/default-tree.test.ts`
- Test: `packages/server/src/templates/routes.test.ts`

**Interfaces:**
- Consumes: `parseTreeTemplateManifest`, `templateManifestHash`.
- Produces:
  ```ts
  export const BLANK_TREE = {id: 'flowdoc/blank-tree', version: '1.0.0'} as const;
  export const BUILT_IN_DEFAULT_TREE = BLANK_TREE;
  export const BLANK_TREE_MANIFEST: TreeTemplateManifest;
  export const DEFAULT_TREE_MANIFEST: TreeTemplateManifest;
  export async function ensureBuiltInTreeTemplates(): Promise<{
    blankTree: TemplateRecord;
    defaultTree: TemplateRecord;
  }>;
  export function readDefaultTreeTemplate(value?: string): TreeTemplateRef;
  export async function verifyDefaultTreeTemplate(input: {
    ref: TreeTemplateRef; db?: Queryable;
  }): Promise<TemplateRecord>;
  export async function publishTemplate(input: PublishTemplateInput): Promise<TemplateRecord>;
  export async function getExactTemplate(id: string, version: string, options?: {
    bucket?: string; statuses?: TemplateStatus[]; db?: Queryable;
  }): Promise<TemplateRecord | null>;
  export async function listTemplates(input: {
    bucket?: string; statuses?: TemplateStatus[]; db?: Queryable;
  }): Promise<TemplateRecord[]>;
  ```

- [ ] **Step 1: Write the failing built-in tests**

In `default-tree.test.ts`, replace the owner-only/schema-3 cases with:

```ts
it('serves flowdoc/blank-tree@1.0.0 as the default', () => {
  expect(BUILT_IN_DEFAULT_TREE).toEqual({id: 'flowdoc/blank-tree', version: '1.0.0'});
  expect(BLANK_TREE_MANIFEST.schema).toBe(1);
  expect(BLANK_TREE_MANIFEST.workflow).toBeUndefined();
  expect(BLANK_TREE_MANIFEST.sectionTypes.section?.review).toBe('none');
  expect(BLANK_TREE_MANIFEST.tree.root.authoring?.addChildren).toBe('any');
  expect(BLANK_TREE_MANIFEST.tree.root.authoring?.removal).toBe('forbid');
});

it('keeps a structured default with a required section and blocking check', () => {
  expect(DEFAULT_TREE_MANIFEST.workflow).toEqual({id: 'flowdoc/single-review', version: 1});
  expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.review).toBe('required');
  expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.checks[0]?.severity).toBe('blocking');
  expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.checks[0]?.kind).toBe('block_filled');
});
```

In `db.test.ts`, assert `publishTemplate` rejects schema 3 and `listTemplates` returns only tree rows. In `routes.test.ts`, assert `GET /api/templates` returns `kind: 'tree'` and `POST /api/templates` rejects schema 3 with a 422; assert the document review routes are gone.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/templates/default-tree.test.ts src/templates/db.test.ts src/templates/routes.test.ts
```
Expected: FAIL because the built-ins are schema 3 and owner-only still exists.

- [ ] **Step 3: Implement the tree-only registry and built-ins**

`db.ts`: drop `schemaVersion`; reject any manifest that is not `schema: 1, kind: 'tree'`; make `listTemplates` filter `manifest->>'kind' = 'tree'`.

`default-tree.ts`: keep `TreeTemplateRef`, `TreeTemplatePin`, `readDefaultTreeTemplate`, `verifyDefaultTreeTemplate`. Delete `OWNER_ONLY_MIGRATION_TREE` and its manifest. Define the two manifests in code:

- `BLANK_TREE_MANIFEST`: ACL owner/editor/viewer/commenter/reviewer; baseline authoring `{presence:'optional', removal:'subtree', addChildren:'any', minChildren:0, maxChildren:null, renamable:true, movable:{reorder:true,reparent:true}}`; one `section` type `{label:{en:'Section'}, content:{kind:'document'}, blocks:[], checks:[], review:'none'}`; root `{key:'root', type:'section', label:{en:'Tree'}, authoring:{presence:'required', removal:'forbid', addChildren:'any', minChildren:0, maxChildren:null, renamable:true, movable:{reorder:false,reparent:false}}, children:[]}`; no workflow.
- `DEFAULT_TREE_MANIFEST`: same ACL/baseline; workflow `{id:'flowdoc/single-review',version:1}`; `overview` section type with required paragraph `summary` and blocking `block_filled` check, `review:'required'`; `details` section type with required table `items` (`columns:['Item','Owner']`) and blocking `table_min_rows` `min:1`, `review:'optional'`; root `addChildren:['details']`; children `[overview required, details optional initial omitted]`.

`ensureBuiltInTreeTemplates` publishes both deployment-scoped and verifies each stored row's hash against the in-code manifest.

`routes.ts`: remove the document-review routes and handlers; keep `POST /api/templates`, `POST /api/templates/validate`, `GET /api/templates`, `GET /api/templates/:id/versions/:version`. All reads/writes are tree-only.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates packages/server/src/env.ts
git commit -m "feat(templates): ship blank-tree default and structured tree starter"
```

---

### Task 4: Tree creation path — section content, projection, compile, instantiate, snapshot v1

**Files:**
- Create: `packages/server/src/tree/section-content.ts`
- Create: `packages/server/src/tree/section-projection.ts`
- Modify: `packages/server/src/templates/tree-compile.ts`
- Modify: `packages/server/src/tree/instantiate.ts`
- Modify: `packages/server/src/tree/snapshot.ts`
- Modify: `packages/server/src/tree/tree-db.ts` (row loader reads `tree_section_blocks`)
- Modify: `packages/server/src/markdown.ts` (project section blocks through the new module)
- Modify: `packages/server/src/types.ts` (`DocumentSummary.kind: 'tree'`)
- Test: `packages/server/src/tree/section-content.test.ts`
- Test: `packages/server/src/tree/section-projection.test.ts`
- Test: `packages/server/src/tree/instantiate.test.ts`
- Test: `packages/server/src/tree/snapshot.test.ts`

**Interfaces:**
- Consumes: `TreeSectionType`, `TemplateBlock`, `TemplateCheck`.
- Produces:
  ```ts
  export type SectionSeedBlock = {
    blockId: string; blockKey: string; blockType: TemplateBlockType;
    ordinal: number; label: LocalizedText; instructions: LocalizedText | null;
    required: boolean; readonly: boolean; locked: boolean;
  };
  export function buildSectionContent(input: {
    sectionType: TreeSectionType;
    locale?: string;
    createBlockId: () => string;
  }): {state: Uint8Array; blocks: SectionSeedBlock[]};
  export async function projectSectionBlocks(input: {
    contentDocumentId: string;
    blocks: readonly SectionSeedBlock[];
    hocuspocus?: Hocuspocus;
  }): Promise<Map<string, BlockProjection>>;
  export type CompiledTreeNode = {
    id: string; parentId: string | null; position: number; kind: 'section';
    label: string; contentDocumentId: string | null;
    content: TreeContentBond; placementKey: string | null;
    sectionTypeKey: string;
    blocks: TemplateBlock[]; checks: TemplateCheck[]; review: TreeSectionReview;
  };
  export function compileTreeTemplate(input: {
    manifest: TreeTemplateManifest;
    includePlacements?: string[];
    excludePlacements?: string[];
    locale?: string;
    createId(kind: 'node' | 'document'): string;
  }): {rootId: string; nodes: CompiledTreeNode[]; placementMap: Record<string, string>};
  export type SnapshotSectionBlock = SectionSeedBlock;
  export type SnapshotNode = {
    id: string; parentId: string | null; position: number; kind: 'section';
    label: string; contentDocumentId: string | null;
    content: TreeContentBond; placementKey: string | null;
    sectionTypeKey: string; blocks: SnapshotSectionBlock[];
    authoring: TreeAuthoringPolicy; acl: NodeAcl;
  };
  export type TreeSnapshot = {
    kind: 'tree-snapshot'; version: 1; rootId: string;
    template: TreeTemplatePin; nodes: SnapshotNode[];
  };
  export function buildTreeSnapshot(rows: readonly TreeNodeRow[], current: {
    source: 'mutation' | 'restore' | 'instantiate';
    template: TreeTemplatePin; manifest: TreeTemplateManifest;
  }): TreeSnapshot;
  export function parseTreeSnapshot(value: unknown): TreeSnapshot;
  ```

- [ ] **Step 1: Write the failing creation tests**

In `section-content.test.ts`:

```ts
it('seeds blocks in manifest order with unique ids and keys', () => {
  const built = buildSectionContent({
    sectionType: overviewType(),
    locale: 'en',
    createBlockId: ids('b1', 'b2'),
  });
  expect(built.blocks.map((b) => [b.blockKey, b.ordinal])).toEqual([
    ['summary', 0],
  ]);
  expect(built.state.byteLength).toBeGreaterThan(0);
});

it('seeds a heading/table/list and resolves initial text by locale', () => {
  const built = buildSectionContent({sectionType: mixedType(), locale: 'ar', createBlockId: ids('b1', 'b2', 'b3')});
  expect(built.blocks.map((b) => b.blockType)).toEqual(['heading', 'table', 'bulleted-list']);
});
```

In `instantiate.test.ts`:

```ts
it('creates a blank tree with only the required root and no section blocks', async () => {
  const result = await instantiateTree(blankTreeInput());
  expect(result.rootId).toBeTruthy();
  const rows = await query(`SELECT * FROM tree_section_blocks WHERE tree_document_id = $1`, [result.document.id]);
  expect(rows).toHaveLength(0);
  const snapshot = await query(`SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1`, [result.document.id]);
  expect(snapshot.rows[0].snapshot.kind).toBe('tree-snapshot');
  expect(snapshot.rows[0].snapshot.version).toBe(1);
});
```

In `snapshot.test.ts`, replace the schema-1/2 dual-read cases with:
- `buildTreeSnapshot` tags `kind:'tree-snapshot'` and includes each node's block rows.
- `parseTreeSnapshot` rejects missing `kind`, `version !== 1`, a node without `blocks`, and a duplicate `block_key`.

In `section-projection.test.ts`: project a seeded section and assert `blockId` matches `tree_section_blocks.block_id`; an empty section projects to an empty map.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/section-content.test.ts src/tree/section-projection.test.ts src/tree/instantiate.test.ts src/tree/snapshot.test.ts
```
Expected: FAIL because `section-content.ts`/`section-projection.ts` do not exist and snapshots are still `schema: 2`.

- [ ] **Step 3: Implement section content, projection, compile, instantiate, and snapshot**

`section-content.ts`: move the Lexical state construction from `templates/instantiate.ts`. For each manifest block, create the corresponding Lexical node (`heading`, `paragraph`, list, table), call `createBlockId`, and emit the `SectionSeedBlock`. Return the serialized `Uint8Array` and the rows.

`section-projection.ts`: move block projection from `templates/projection.ts`; return a map keyed by `blockId` and reuse it from `markdown.ts`.

`tree-compile.ts`: resolve each placement's section type, attach its `blocks`, `checks`, and `review`, and drop `nestedTemplates`/`treeContentTemplateRefs`. Document content is `{kind:'document'}` only.

`tree/instantiate.ts`:
- Verify the exact registry record is `schema: 1, kind: 'tree'` and hashes match.
- Create the container document, `document_trees` row (no `migration_state`), then for each compiled node create the content document with `buildSectionContent`, insert `document_tree_content`, `document_nodes`, and one `tree_section_blocks` row per seed block.
- Use `writeTreeVersion` with source `instantiate` and the new snapshot.
- Return the same response shape as today.

`tree/snapshot.ts`: replace `LegacyTreeSnapshotV1`/`TemplatedTreeSnapshotV2` with the single `TreeSnapshot` above. `validateTreeSnapshot` keeps the root/sibling/depth/ACL checks and additionally validates each node's block rows (unique `block_key`/`block_id`, ordinal order). `diffTreeSnapshots` compares node order/labels/blocks; template changes are detected by pin.

`types.ts`: add `kind: 'tree'` to `DocumentSummary` and set it in every summary builder used by tree creation.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree packages/server/src/templates/tree-compile.ts packages/server/src/markdown.ts packages/server/src/types.ts
git commit -m "feat(tree): instantiate sections from section-type blocks and snapshot v1"
```

---

### Task 5: Tree mutation v1 — add/rename/move/remove with block rows

**Files:**
- Modify: `packages/server/src/tree/authoring.ts`
- Modify: `packages/server/src/tree/authoring-routes.ts`
- Modify: `packages/server/src/tree/tree-db.ts`
- Modify: `packages/server/src/tree/types.ts`
- Modify: `packages/server/src/tree/restore.ts` (schema-1/no-nested compile pass)
- Modify: `packages/server/src/tree/upgrade.ts` (schema-1/no-nested compile pass)
- Modify: `packages/server/src/tree/template-upgrade.ts` (schema-1/no-nested compile pass)
- Test: `packages/server/src/tree/authoring.integration.test.ts`
- Test: `packages/server/src/tree/authoring-routes.test.ts`
- Test: `packages/server/src/tree/move.integration.test.ts`
- Test: `packages/server/src/tree/restore.integration.test.ts` (schema-1 fixture only; behavior in Task 10)
- Test: `packages/server/src/tree/upgrade.integration.test.ts` (schema-1 fixture only; behavior in Task 10)

**Interfaces:**
- Consumes: `buildSectionContent`, `compileTreeTemplate`, `TreeSnapshot`.
- Produces:
  ```ts
  export function addTreeNode(input: AuthoringInput & {
    parentId: string; sectionTypeKey: string; placementKey: string | null;
    position: number; label?: string;
  }): Promise<{treeVersion: number; node: VisibleTreeNode; nodes: VisibleTreeNode[];
              placementMap?: Record<string, string>}>;
  export function renameTreeNode(input: AuthoringInput & {nodeId: string; label: string}):
    Promise<{treeVersion: number; node: VisibleTreeNode}>;
  export function removeTreeNode(input: AuthoringInput & {nodeId: string}): Promise<{
    treeVersion: number; removal: 'subtree' | 'promote';
    removedNodeIds: string[]; promotedNodeIds: string[];
    retainedContentDocumentIds: string[];
  }>;
  export function transactTreeMove(input: AuthoringInput & {
    nodeId: string; parentId: string; position: number;
  }): Promise<{treeVersion: number; node: VisibleTreeNode}>;
  export type TreeNodeRow = { /* existing fields */ blocks: SectionSeedBlock[] };
  ```

- [ ] **Step 1: Write the failing authoring tests**

In `authoring.integration.test.ts`, create a blank tree and assert:

```ts
it('adds the first root-level section and nested children to a blank tree', async () => {
  const root = treeRootId();
  const first = await addTreeNode({...blankInput, parentId: root, sectionTypeKey: 'section', placementKey: null, position: 0, label: 'First'});
  const nested = await addTreeNode({...blankInput, parentId: first.node.id, sectionTypeKey: 'section', placementKey: null, position: 0, label: 'Nested'});
  expect(nested.node.parentId).toBe(first.node.id);
  const rows = await query(`SELECT id FROM document_nodes WHERE document_id = $1`, [blankInput.documentId]);
  expect(rows.rows).toHaveLength(3); // root + first + nested
  const events = await query(`SELECT count(*) FROM tree_review_events WHERE tree_document_id = $1`, [blankInput.documentId]);
  expect(events.rows[0].count).toBe('0'); // no workflow, no review gating
});

it('renames the root but forbids removing it', async () => {
  await expect(renameTreeNode({...blankInput, nodeId: treeRootId(), label: 'Renamed'})).resolves.toBeTruthy();
  await expect(removeTreeNode({...blankInput, nodeId: treeRootId()}))
    .rejects.toMatchObject({status: 409});
});

it('seeds block rows when a structured section type is added', async () => {
  const added = await addTreeNode({...defaultInput, parentId: rootId, sectionTypeKey: 'details', placementKey: null, position: 0});
  const blocks = await query(`SELECT block_key, locked FROM tree_section_blocks WHERE node_id = $1`, [added.node.id]);
  expect(blocks.rows.map((b) => b.block_key)).toEqual(['items']);
  expect(blocks.rows[0].locked).toBe(false);
});
```

Add a move test: reordering and reparenting preserve `tree_section_blocks` rows and update snapshot positions. Add a route test that a stale `If-Match` returns 409 and a missing header returns 428.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/authoring.integration.test.ts src/tree/authoring-routes.test.ts src/tree/move.integration.test.ts
```
Expected: FAIL because additions still create empty content and no block rows.

- [ ] **Step 3: Implement authoring block seeding**

In `createContentDocument`/`insertCompiledNode`:
- Build state and rows with `buildSectionContent`.
- Insert `tree_section_blocks` with `tree_document_id`, `node_id`, generated `block_id`, manifest `block_key`, type/label/instructions/required/readonly/locked, ordinal, placement key, and section type key.
- Keep the existing policy planning, position normalization, history reservation, and snapshot writer.

`tree-db.ts` `loadTreeRows` reads `tree_section_blocks` per node (ordered by ordinal) and attaches `blocks`. `toVisibleTreeNode` stays unchanged; review code reads blocks from the row.

`authoring-routes.ts` stays owner-only and `If-Match`-gated; no new route.

`restore.ts`, `upgrade.ts`, and `template-upgrade.ts`: remove nested document-template pins and the `templates/instantiate` import; use the new `TreeSnapshot` and `CompiledTreeNode` shapes. Keep their current placement diff/restore behavior; block re-seeding and review invalidation are Task 10. Update their fixtures to schema-1 tree manifests so the files compile and their existing tests run.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree
git commit -m "feat(tree): seed section blocks on add and preserve them on move"
```

---

### Task 6: Delete the document-template stack and `templateRoles`

**Files:**
- Delete: `packages/server/src/templates/checks.ts`, `lock.ts`, `policy.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `workflow.ts`, `registry.ts`, `instantiate.ts`, `projection.ts`, `digest.ts` and their tests/fixtures.
- Delete: `packages/server/src/tree/migration.ts`, `migration-gate.ts`, `migration-grants.ts`, `migration-policy.ts` and their tests.
- Delete: `scripts/migrate-tree-templates.ts`, `scripts/templates/controlled-policy.json`.
- Modify: `packages/server/src/api.ts` (remove old review mounts/imports, comment blocking, `buildTemplateState`, and the public archive export/import route mounts; keep the export/import service modules)
- Modify: `packages/server/src/collab.ts` (remove template-section authorization; use tree claims)
- Modify: `packages/server/src/comments-db.ts` (remove blocking reopen/columns)
- Modify: `packages/server/src/markdown.ts` (no `document_blocks`; project `tree_section_blocks`)
- Modify: `packages/server/src/auth-types.ts`, `auth-jwt.ts`, `auth.ts` (remove `templateRoles`)
- Modify: `packages/server/src/tree/route-coverage.ts`
- Test: `packages/server/src/tree/route-coverage.test.ts`
- Test: `packages/server/src/auth.test.ts`, `auth-jwt-mode.test.ts`, `comments-db.test.ts`
- Modify: `packages/server/src/flowdoc-routes.test.ts` (delete public archive HTTP cases; keep the support-service tests)

**Interfaces:**
- Consumes: all new tree modules.
- Produces: no exports; the old modules are gone. `AccessClaims` no longer has `templateRoles`.

- [ ] **Step 1: Write the failing deletion assertions**

Extend `route-coverage.test.ts`:

```ts
it('has no document-template review surface or templateRoles', async () => {
  const files = await glob('packages/server/src/**/*.ts');
  const source = (await Promise.all(files.map((f) => readFile(f, 'utf8')))).join('\n');
  expect(source).not.toMatch(/document_block_signoffs|document_status_events|document_blocks/);
  expect(source).not.toMatch(/\/api\/documents\/:id\/requirements/);
  expect(source).not.toMatch(/templateRoles/);
  expect(source).not.toMatch(/flowdoc\/owner-only-migration-tree/);
  expect(source).not.toMatch(/schema:\s*3/);
});
```

In `comments-db.test.ts`, remove the blocking assertions and assert a comment thread still stores `block_id`.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/route-coverage.test.ts src/comments-db.test.ts
```
Expected: FAIL on the old module names and `templateRoles`.

- [ ] **Step 3: Delete and rewire**

- Remove every old review/requirements/check/policy/workflow/registry/restore/instantiate/projection/digest import from `api.ts`, `collab.ts`, `comments-db.ts`, `markdown.ts`, and the tree modules.
- Route block projection through `tree/section-projection.ts`; the review checks implementation arrives in Task 7.
- Remove comment blocking columns/routes and `recordBlockingCommentReopen`.
- Remove the public archive export/import route mounts and their OpenAPI/UI affordances; keep `flowdoc/export-service.ts` and `flowdoc/import-service.ts` as support-only modules with no HTTP route.
- Remove `templateRoles` from `AccessClaims`, JWT verification, dev claims, and tests. Keep `treeGrants`.
- Remove the legacy migration routes, grant review, evidence service, and `flowdoc/owner-only-migration-tree`.
- Delete every old test file whose module is gone; do not preserve fixtures.

- [ ] **Step 4: Run the server suite to verify the cutover**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server
```
Expected: 0 failures, 0 skipped DB tests.

- [ ] **Step 5: Run the stage 1 gate**

```bash
npm run typecheck -w @lexical-collab/server
npm run build -w @lexical-collab/server
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server
```
Expected: PASS. Stage 1 ends with a tree-only server and no review routes yet.

- [ ] **Step 6: Commit**

```bash
git add -A packages/server/src scripts
git commit -m "refactor(server): delete document-template and migration stacks"
```

---

## Stage 2 — Review engine

### Task 7: Section digest and manifest checks over `tree_section_blocks`

**Files:**
- Create: `packages/server/src/tree/review-types.ts`
- Create: `packages/server/src/tree/section-digest.ts`
- Create: `packages/server/src/tree/section-checks.ts`
- Test: `packages/server/src/tree/section-digest.test.ts`
- Test: `packages/server/src/tree/section-checks.test.ts`

**Interfaces:**
- Consumes: `SectionSeedBlock`, `BlockProjection`, `TemplateCheck`, `CheckResult`, `projectSectionBlocks`.
- Produces:
  ```ts
  export type TreeSectionReviewState = 'draft' | 'submitted' | 'accepted' | 'returned' | 'changed';
  export type TreeReviewState = 'draft' | 'in_review' | 'accepted' | 'returned';
  export type TreeReviewAction = 'open' | 'submit' | 'accept' | 'return' | 'reopen' | 'lock' | 'unlock';
  export type TreeSignoff = {
    seq: number; nodeId: string; decision: 'accept' | 'return' | 'reopen';
    digest: string; workflowId: string; workflowVersion: number;
    actorId: string; actorName: string; reason: string | null; createdAt: string;
  };
  export type TreeReviewEvent = {
    seq: number; nodeIds: string[];
    transition: 'submit' | 'accept' | 'return' | 'reopen' | 'changed'
      | 'tree_accept' | 'tree_return' | 'tree_reopen';
    fromState: string | null; toState: string | null;
    actorId: string; actorName: string; reason: string | null; createdAt: string;
  };
  export type TreeRequirementBlock = {
    blockId: string; blockKey: string; label: LocalizedText; blockType: string;
    required: boolean; present: boolean; readonly: boolean; locked: boolean;
    canUnlock: boolean; digest: string; checks: CheckResult[];
  };
  export type TreeSectionRequirement = {
    nodeId: string; label: LocalizedText; sectionTypeKey: string;
    review: TreeSectionReview; state: TreeSectionReviewState;
    digest: string; blocks: TreeRequirementBlock[]; checks: CheckResult[];
    latestSignoff: TreeSignoff | null; allowedActions: TreeReviewAction[];
    requiredMet: boolean; blockingChecksPass: boolean;
  };
  export type TreeRequirements = {
    documentId: string; treeVersion: number; state: TreeReviewState;
    template: {id: string; version: string; label: LocalizedText} | null;
    sections: TreeSectionRequirement[];
    summary: {requiredTotal: number; requiredAccepted: number; blockingFailures: number;
              submissionMet: boolean; acceptanceMet: boolean};
    allowedActions: TreeReviewAction[];
    latestEvent: TreeReviewEvent | null;
  };
  export function sectionDigest(input: {
    label: string;
    blocks: readonly {blockKey: string; ordinal: number;
      required: boolean; readonly: boolean; locked: boolean}[];
    content: readonly BlockProjection[];
  }): string;
  export function evaluateSectionChecks(input: {
    checks: readonly TemplateCheck[];
    blocks: readonly SectionSeedBlock[];
    projections: ReadonlyMap<string, BlockProjection>;
  }): CheckResult[];
  export function allBlockingChecksPass(checks: readonly CheckResult[]): boolean;
  ```

- [ ] **Step 1: Write the failing digest/check tests**

`section-digest.test.ts`:

```ts
it('changes when content, a block row, a lock, or the label changes', () => {
  const base = digestInput();
  expect(sectionDigest(base)).toBe(sectionDigest(structuredClone(base)));
  expect(sectionDigest({...base, label: 'Renamed'})).not.toBe(sectionDigest(base));
  expect(sectionDigest({...base, blocks: [{...base.blocks[0]!, locked: true}]})).not.toBe(sectionDigest(base));
  expect(sectionDigest({...base, content: [{...base.content[0]!, text: 'changed'}]})).not.toBe(sectionDigest(base));
});

it('is stable under reproducible canonicalization', () => {
  const rewritten = JSON.parse(JSON.stringify(digestInput())) as ReturnType<typeof digestInput>;
  expect(sectionDigest(rewritten)).toBe(sectionDigest(digestInput()));
});
```

`section-checks.test.ts`: evaluate all five kinds; a blocking failure makes `allBlockingChecksPass` false; an advisory failure leaves it true; a check for a missing block key reports `fail`/`unknown` with the manifest message.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/section-digest.test.ts src/tree/section-checks.test.ts
```
Expected: FAIL on missing modules.

- [ ] **Step 3: Implement digest and checks**

Port the deterministic check implementations from the pre-deletion `templates/checks.ts` (recover it with `git show <task-6-parent>:packages/server/src/templates/checks.ts`) into `tree/section-checks.ts`, keyed by `block_key` resolved through the section's block rows. Keep all five check kinds and blocking/advisory semantics.

`sectionDigest` canonicalizes `{label, blocks, content}` with sorted object keys and SHA-256. Exclude live `block_id` from the digest (restore/re-upgrade may re-key ids without changing authored content); include `blockKey`, ordinal, required, readonly, locked, label, and the projected inline/list/table representation.

`review-types.ts` holds the DTOs above.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree
git commit -m "feat(tree): digest sections and evaluate manifest checks"
```

---

### Task 8: Section review lifecycle — submit/accept/return/reopen and self-approval

**Files:**
- Create: `packages/server/src/tree/review-db.ts`
- Create: `packages/server/src/tree/section-review.ts`
- Test: `packages/server/src/tree/section-review.integration.test.ts`

**Interfaces:**
- Consumes: `sectionDigest`, `evaluateSectionChecks`, `projectSectionBlocks`, `TreeSignoff`, `TreeReviewEvent`.
- Produces:
  ```ts
  export async function submitSection(input: {
    documentId: string; nodeId: string; expectedDigest: string;
    actor: Actor; claims: TreeClaims;
  }): Promise<TreeSectionRequirement>;
  export async function acceptSection(input: {
    documentId: string; nodeId: string; expectedDigest: string;
    actor: Actor; claims: TreeClaims; reason?: string;
  }): Promise<TreeSectionRequirement>;
  export async function returnSection(input: {
    documentId: string; nodeId: string; expectedDigest: string;
    actor: Actor; claims: TreeClaims; reason: string;
  }): Promise<TreeSectionRequirement>;
  export async function reopenSection(input: {
    documentId: string; nodeId: string; actor: Actor; claims: TreeClaims; reason: string;
  }): Promise<TreeSectionRequirement>;
  export function deriveSectionState(input: {
    events: readonly TreeReviewEvent[];
    signoffs: readonly TreeSignoff[];
    currentDigest: string;
  }): TreeSectionReviewState;
  export async function loadSectionAuthor(documentId: string, nodeId: string): Promise<string | null>;
  ```

- [ ] **Step 1: Write the failing lifecycle tests**

```ts
it('submits and accepts a section only by a different principal', async () => {
  const submitted = await submitSection({...reviewInput, actor: author, expectedDigest});
  expect(submitted.state).toBe('submitted');
  await expect(acceptSection({...reviewInput, actor: author, expectedDigest})).rejects.toMatchObject({status: 403});
  const accepted = await acceptSection({...reviewInput, actor: reviewer, expectedDigest});
  expect(accepted.state).toBe('accepted');
  const signoffs = await query(`SELECT * FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId]);
  expect(signoffs.rows).toHaveLength(1);
  expect(signoffs.rows[0].decision).toBe('accept');
});

it('requires a reason to return and appends history', async () => {
  await expect(returnSection({...reviewInput, actor: reviewer, expectedDigest, reason: '  '}))
    .rejects.toMatchObject({status: 422});
  const returned = await returnSection({...reviewInput, actor: reviewer, expectedDigest, reason: 'Fix the owner column.'});
  expect(returned.state).toBe('returned');
});

it('keeps an edit-then-undo invalidated after acceptance', async () => {
  await acceptSectionForTest();
  await editSectionContent('changed');
  expect((await stateForTest()).state).toBe('changed');
  await editSectionContent('original');
  expect((await stateForTest()).state).toBe('changed');
});

it('reopens an accepted section and clears acceptance', async () => {
  await acceptSectionForTest();
  const reopened = await reopenSection({...reviewInput, actor: reviewer, reason: 'New evidence'});
  expect(reopened.state).toBe('changed');
});
```

Also assert a digest mismatch returns 409, a section in a tree without `workflow` rejects every transition with 409, and submitting with a failing blocking check returns 409 `RequirementsNotMet`.

- [ ] **Step 2: Run it to verify it fails**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/section-review.integration.test.ts
```
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the lifecycle**

`review-db.ts` loads, under `FOR UPDATE OF t` on `document_trees`, the tree pin/manifest, node, section type, block rows, workflow, latest signoffs/events, and the section author. `loadSectionAuthor` reads the latest `document_versions.created_by` for the node's `content_document_id`, falling back to `documents.created_by`.

`section-review.ts`:
- `submitSection`: require `review !== 'none'`, `submissionMet` (required blocks present/filled and blocking checks pass), current digest equals `expectedDigest`; append a `submit` event recording the digest and actor.
- `acceptSection`: require state `submitted`, digest match, `review` capability on the section, and `actor.id !== submitter && actor.id !== loadSectionAuthor(...)`; insert a sign-off with decision `accept`, digest, workflow id/version; append an `accept` event.
- `returnSection`: require a non-empty reason and state `submitted`; insert decision `return` with reason; append a `return` event.
- `reopenSection`: require state `accepted`; insert decision `reopen` with reason; append a `reopen` event. The derived state is `changed` until a new submit.
- `deriveSectionState`: latest event wins; an `accept` whose digest differs from current is `changed`; any `changed` event after an accept is sticky until a later `submit`.

All writes are in one transaction; sign-offs/events are insert-only.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/review-db.ts packages/server/src/tree/section-review.ts packages/server/src/tree/section-review.integration.test.ts
git commit -m "feat(tree): add section review lifecycle with no self-approval"
```

---

### Task 9: Tree aggregate, tree transitions, and invalidation hooks

**Files:**
- Create: `packages/server/src/tree/tree-review.ts`
- Create: `packages/server/src/tree/review-invalidation.ts`
- Modify: `packages/server/src/tree/section-review.ts` (call invalidation helpers)
- Modify: `packages/server/src/tree/authoring.ts` (rename/move/remove)
- Modify: `packages/server/src/document-persistence.ts` (content-change hook)
- Test: `packages/server/src/tree/tree-review.integration.test.ts`
- Test: `packages/server/src/tree/review-invalidation.integration.test.ts`

**Interfaces:**
- Consumes: `TreeSectionRequirement`, `TreeReviewEvent`, `TreeReviewState`.
- Produces:
  ```ts
  export function deriveTreeReviewState(input: {
    sections: readonly Pick<TreeSectionRequirement, 'review' | 'state' | 'blockingChecksPass'>[];
    events: readonly TreeReviewEvent[];
  }): TreeReviewState;
  export async function acceptTree(input: {
    documentId: string; actor: Actor; claims: TreeClaims; reason?: string;
  }): Promise<{state: 'accepted'}>;
  export async function returnTree(input: {
    documentId: string; nodeIds: string[]; actor: Actor; claims: TreeClaims; reason: string;
  }): Promise<{state: 'returned'}>;
  export async function reopenTree(input: {
    documentId: string; actor: Actor; claims: TreeClaims; reason: string;
  }): Promise<{state: 'changed'}>;
  export async function invalidateSectionAcceptance(client: PoolClient, input: {
    documentId: string; nodeId: string; actor: Actor; reason: string;
  }): Promise<void>;
  export async function invalidateTreeAcceptance(client: PoolClient, input: {
    documentId: string; actor: Actor; reason: string; nodeIds?: string[];
  }): Promise<void>;
  export async function recordContentInvalidation(input: {
    contentDocumentId: string; actor: Actor;
  }): Promise<void>;
  ```

- [ ] **Step 1: Write the failing aggregate/invalidation tests**

```ts
it('derives draft, in_review, accepted, and returned from required sections only', () => {
  expect(deriveTreeReviewState({sections: [requiredDraft(), optionalAccepted()], events: []})).toBe('draft');
  expect(deriveTreeReviewState({sections: [requiredSubmitted(), optionalDraft()], events: []})).toBe('in_review');
  expect(deriveTreeReviewState({sections: [requiredAccepted(), optionalDraft()], events: []})).toBe('accepted');
  expect(deriveTreeReviewState({sections: [requiredReturned()], events: []})).toBe('returned');
});

it('blocks tree accept while a required section is unaccepted or a blocking check fails', async () => {
  await expect(acceptTree({...treeInput, actor: owner})).rejects.toMatchObject({status: 409});
  await acceptRequiredSection();
  await expect(acceptTree({...treeInput, actor: owner})).resolves.toMatchObject({state: 'accepted'});
});

it('invalidates tree acceptance on a structural move without invalidating unrelated accepted sections', async () => {
  await acceptTreeForTest();
  await moveUnrelatedNode();
  const tree = await query(`SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`, [treeId]);
  expect(tree.rows[0].acceptance_invalidated_at).not.toBeNull();
  expect((await stateForTest(acceptedNodeId)).state).toBe('accepted');
});

it('invalidates an accepted section when its persisted content changes and stays changed after undo', async () => {
  await acceptRequiredSection();
  await storeContentEdit('changed');
  expect((await stateForTest(nodeId)).state).toBe('changed');
  await storeContentEdit('original');
  expect((await stateForTest(nodeId)).state).toBe('changed');
});
```

Add tests proving `acceptTree` requires `manage_tree`, a blank tree with no workflow rejects every tree transition with 409, and there is no `submitTree` export.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/tree-review.integration.test.ts src/tree/review-invalidation.integration.test.ts
```
Expected: FAIL because the modules do not exist.

- [ ] **Step 3: Implement aggregate and invalidation**

`tree-review.ts`:
- `deriveTreeReviewState`: `returned` when any required section is `returned` and no accept since; `accepted` when every required section is `accepted` and every blocking check passes; `in_review` when at least one required section is `submitted`; otherwise `draft`. A tree whose manifest has no `workflow` (or no required sections) has no aggregate beyond `draft`.
- `acceptTree`: reject with 409 when the tree has no `workflow` or no required sections; otherwise require `manage_tree`, re-evaluate required sections and blocking checks immediately before writing, append a `tree_accept` event and set `accepted_at = now()`, `acceptance_invalidated_at = null`.
- `returnTree`: require node ids that are required sections; append `tree_return` with reason; set `acceptance_invalidated_at = now()`.
- `reopenTree`: require accepted; append `tree_reopen`; set `acceptance_invalidated_at = now()`.
- No tree submit function.

`review-invalidation.ts`: append a `changed` event (and tree invalidation) only when the latest state is `accepted`. `recordContentInvalidation` resolves `document_tree_content` -> tree/node, computes the current digest, compares to the latest accepted digest, and calls `invalidateSectionAcceptance` + `invalidateTreeAcceptance`.

Hook `document-persistence.ts` after a successful history append: if the document is tree content, call `recordContentInvalidation`. Hook rename/move/remove to call the same helpers.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree packages/server/src/document-persistence.ts
git commit -m "feat(tree): derive tree acceptance and invalidate on edits and moves"
```

---

### Task 10: Restore and upgrade v1 — preserve evidence, re-key blocks, invalidate acceptance

**Files:**
- Modify: `packages/server/src/tree/restore.ts`
- Modify: `packages/server/src/tree/upgrade.ts`
- Modify: `packages/server/src/tree/template-upgrade.ts`
- Test: `packages/server/src/tree/restore.integration.test.ts`
- Test: `packages/server/src/tree/upgrade.integration.test.ts`
- Test: `packages/server/src/tree/template-upgrade.test.ts`

**Interfaces:**
- Consumes: `sectionDigest` (Task 7), `deriveSectionState` (Task 8), `invalidateSectionAcceptance`/`invalidateTreeAcceptance` (Task 9).
- Produces:
  ```ts
  export type TreeTemplateUpgradePlan = {
    from: TreeTemplatePin; to: TreeTemplatePin;
    placementsAdded: string[]; placementsRemoved: string[]; placementsMoved: string[];
    sectionChanges: Array<{
      nodeId: string; sectionTypeKey: string;
      blocksAdded: string[]; blocksRemoved: string[]; blocksUpdated: string[];
      blocksLockedChanged: string[];
      checksChanged: boolean; reviewChanged: boolean; workflowChanged: boolean;
    }>;
    planHash: string;
  };
  export async function previewTreeTemplate(input: UpgradeInput): Promise<TreeTemplateUpgradePlan & {target: TreeTemplatePin}>;
  export async function applyTreeTemplate(input: AuthoringInput & {templateVersion: string}):
    Promise<{treeVersion: number; target: TreeTemplatePin}>;
  export async function restoreTreeVersion(input: RestoreTreeInput): Promise<RestoreTreeResult>;
  ```

- [ ] **Step 1: Write the failing restore/upgrade tests**

In `restore.integration.test.ts`:

```ts
it('restores structure, re-seeds blocks, and retains sign-off evidence', async () => {
  // Accept a section, edit it, then restore the accepted version.
  const signoffBefore = await query(`SELECT * FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId]);
  expect(signoffBefore.rows.length).toBeGreaterThan(0);
  await restoreTreeVersion({...restoreInput, version: acceptedVersion});
  const signoffAfter = await query(`SELECT * FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId]);
  expect(signoffAfter.rows.map((r) => r.seq)).toEqual(signoffBefore.rows.map((r) => r.seq));
  const blocks = await query(`SELECT block_key, block_id FROM tree_section_blocks WHERE node_id = $1 ORDER BY ordinal`, [nodeId]);
  expect(blocks.rows[0].block_key).toBe('summary');
  const tree = await query(`SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`, [treeId]);
  expect(tree.rows[0].acceptance_invalidated_at).not.toBeNull();
});
```

In `upgrade.integration.test.ts`:

```ts
it('marks an accepted section changed when its blocks/checks change', async () => {
  await acceptSectionForTest();
  const plan = await previewTreeTemplate({...upgradeInput, templateVersion: '1.1.0'});
  expect(plan.sectionChanges.some((c) => c.checksChanged || c.blocksUpdated.length > 0)).toBe(true);
  const before = await query(`SELECT block_id FROM tree_section_blocks WHERE node_id = $1 AND block_key = 'summary'`, [nodeId]);
  await applyTreeTemplate({...upgradeInput, templateVersion: '1.1.0'});
  const after = await query(`SELECT block_id FROM tree_section_blocks WHERE node_id = $1 AND block_key = 'summary'`, [nodeId]);
  expect(after.rows[0].block_id).toBe(before.rows[0].block_id);
  const events = await query(
    `SELECT transition FROM tree_review_events WHERE tree_document_id = $1 ORDER BY seq`,
    [treeId],
  );
  expect(events.rows.map((r) => r.transition)).toContain('changed');
  const tree = await query(`SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`, [treeId]);
  expect(tree.rows[0].acceptance_invalidated_at).not.toBeNull();
});
```

Add a test that removing a block key retires its row but keeps the content document text, and an unresolvable `block_key` conflict fails closed with `TreeTemplateUpgradeConflict`.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/restore.integration.test.ts src/tree/upgrade.integration.test.ts src/tree/template-upgrade.test.ts
```
Expected: FAIL because restore does not reseed block rows and upgrade compares placements only.

- [ ] **Step 3: Implement restore and upgrade**

`restore.ts`:
- Parse the snapshot's `TreeSnapshot`.
- Rebuild nodes preserving ids from the snapshot where they still exist.
- For each snapshot node, upsert `tree_section_blocks` by `(node_id, block_key)`; keep the snapshot `block_id` when the live row exists, otherwise generate a new id. Preserve label/instructions/required/readonly/locked/placement/section type.
- Never delete `tree_section_signoffs`/`tree_review_events`; call `invalidateTreeAcceptance` on a structural restore.
- Write the new snapshot and event.

`upgrade.ts`/`template-upgrade.ts`:
- Diff placements and each section's block list by `block_key`, checks by id/kind/block/severity, review mode, and workflow.
- Preserve live `block_id` for unchanged keys; insert new keys; update required/readonly/label; retire removed keys (delete the row, leave content bytes).
- Include every section change in `planHash`.
- On apply, call `invalidateSectionAcceptance` for each accepted section whose blocks/checks/review/workflow changed, and `invalidateTreeAcceptance`.
- Fail closed on any block key that cannot be resolved.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree
git commit -m "feat(tree): restore reseeds blocks and upgrade invalidates accepted sections"
```

---

### Task 11: Section block locks and lock events

**Files:**
- Create: `packages/server/src/tree/section-locks.ts`
- Test: `packages/server/src/tree/section-locks.integration.test.ts`

**Interfaces:**
- Consumes: `invalidateSectionAcceptance`, `invalidateTreeAcceptance`.
- Produces:
  ```ts
  export async function setSectionBlockLock(input: {
    documentId: string; nodeId: string; blockId: string;
    locked: boolean; actor: Actor; claims: TreeClaims; reason?: string;
  }): Promise<TreeSectionRequirement>;
  ```

- [ ] **Step 1: Write the failing lock tests**

```ts
it('locks and unlocks a readonly block, appends an event, and invalidates acceptance', async () => {
  await acceptSectionForTest();
  const locked = await setSectionBlockLock({...lockInput, locked: true, actor: owner});
  expect(locked.blocks.find((b) => b.blockId === blockId)?.locked).toBe(true);
  const events = await query(`SELECT action FROM tree_section_block_lock_events WHERE tree_document_id = $1`, [treeId]);
  expect(events.rows.map((r) => r.action)).toEqual(['lock']);
  expect((await stateForTest(nodeId)).state).toBe('changed');
});

it('denies unlock to a role outside lockOverrideRoles', async () => {
  await expect(setSectionBlockLock({...lockInput, locked: false, actor: editor, claims: editorClaims}))
    .rejects.toMatchObject({status: 403});
});

it('rejects a lock on a non-readonly block or unknown block', async () => {
  await expect(setSectionBlockLock({...lockInput, blockId: unknownId})).rejects.toMatchObject({status: 404});
  await expect(setSectionBlockLock({...lockInput, blockId: writableBlockId})).rejects.toMatchObject({status: 409});
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/section-locks.integration.test.ts
```
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement locks**

Load the section under the tree lock; require the block row, `readonly === true` for locking, and for unlocking either `manage_tree` or a role in the section type's `lockOverrideRoles`. Update `tree_section_blocks.locked`, insert a `tree_section_block_lock_events` row, and call `invalidateSectionAcceptance` + `invalidateTreeAcceptance` when the block is currently accepted. Return the refreshed `TreeSectionRequirement`.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/section-locks.ts packages/server/src/tree/section-locks.integration.test.ts
git commit -m "feat(tree): add section block locks with audit events"
```

---

### Task 12: Requirements projection, review routes, and tree metadata route

**Files:**
- Create: `packages/server/src/tree/requirements.ts`
- Create: `packages/server/src/tree/review-routes.ts`
- Modify: `packages/server/src/tree/content-access.ts` (metadata-only access)
- Modify: `packages/server/src/tree/routes.ts` (mount metadata route)
- Modify: `packages/server/src/api.ts` (mount review routes)
- Test: `packages/server/src/tree/requirements.integration.test.ts`
- Test: `packages/server/src/tree/review-routes.test.ts`

**Interfaces:**
- Consumes: section review lifecycle, tree aggregate, locks.
- Produces:
  ```ts
  export async function getTreeRequirements(input: {
    documentId: string; actor: Actor; claims: TreeClaims;
  }): Promise<TreeRequirements>;
  export function mountTreeReviewRoutes(app: express.Express, deps: {
    bus: TreeEventBus;
    invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
  }): void;
  export async function requireTreeMetadataAccess(req: Request, documentId: string): Promise<{
    claims: AccessClaims; treeId: string; bucket: string; key: string;
  }>;
  ```

Routes, exactly:
- `GET /api/documents/:id/tree/metadata` -> `{id: treeId, bucket, key, kind:'tree', contentDocumentId: string | null}`; requires a valid bucket/prefix token, never a tree grant, and returns 404 for a non-tree or out-of-scope id. The `:id` may be a tree container or one of its section content documents; a content id resolves through `document_tree_content` to its tree and returns the content id.
- `GET /api/documents/:id/tree/requirements`
- `POST /api/documents/:id/tree/sections/:nodeId/submit` body `{expectedDigest}`
- `POST /api/documents/:id/tree/sections/:nodeId/accept` body `{expectedDigest, reason?}`
- `POST /api/documents/:id/tree/sections/:nodeId/return` body `{expectedDigest, reason}`
- `POST /api/documents/:id/tree/sections/:nodeId/reopen` body `{reason}`
- `POST /api/documents/:id/tree/sections/:nodeId/blocks/:blockId/lock` body `{locked: boolean, reason?}`
- `POST /api/documents/:id/tree/accept` body `{reason?}`
- `POST /api/documents/:id/tree/return` body `{nodeIds: string[], reason}`
- `POST /api/documents/:id/tree/reopen` body `{reason}`

- [ ] **Step 1: Write the failing projection/route tests**

In `requirements.integration.test.ts`:

```ts
it('projects every section with blocks, checks, state, digest, and actions', async () => {
  const req = await getTreeRequirements({documentId: treeId, actor: reviewer, claims: reviewerClaims});
  expect(req.state).toBe('draft');
  expect(req.sections.map((s) => s.review)).toEqual(['required', 'optional']);
  expect(req.sections[0]?.blocks[0]?.blockKey).toBe('summary');
  expect(req.sections[0]?.checks[0]?.severity).toBe('blocking');
  expect(req.allowedActions).not.toContain('submit'); // tree has no submit
});

it('withholds accept from the section author', async () => {
  const req = await getTreeRequirements({documentId: treeId, actor: author, claims: authorClaims});
  expect(req.sections[0]?.allowedActions).not.toContain('accept');
});
```

In `review-routes.test.ts`, assert every route above has the expected method/path, an unknown body field returns 422, a missing section returns 404, self-accept returns 403, and a stale digest returns 409. Assert `GET /tree/metadata` returns `{id,bucket,key,kind:'tree',contentDocumentId:null}` for a tree id, resolves a content-document id to its tree with `contentDocumentId` set, and 404s for a non-tree/out-of-scope document.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/requirements.integration.test.ts src/tree/review-routes.test.ts
```
Expected: FAIL on missing modules/routes.

- [ ] **Step 3: Implement projection and routes**

`requirements.ts` assembles the tree pin, ordered nodes, section types, block rows, projections, checks, sign-offs/events, and derived states. Compute `submissionMet`/`acceptanceMet` from required sections. `allowedActions` combines section actions with tree `accept`/`return`/`reopen`; never emit tree `submit`. A tree with no workflow or no required sections reports `state: 'draft'` and no tree-level actions.

`review-routes.ts` validates UUIDs, body fields (reject unknown fields), and `expectedDigest`; calls the lifecycle modules; publishes an invalidation after commit; returns the refreshed `TreeSectionRequirement` or, for tree transitions, the refreshed `TreeRequirements`.

`content-access.ts` adds `requireTreeMetadataAccess`, which verifies the token and `inScope` but does not resolve `treeGrants`. It resolves a content-document id through `document_tree_content` to the tree id; a non-tree/out-of-scope document is 404. Mount the metadata route in `tree/routes.ts` before the tree-wide routes.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree packages/server/src/api.ts
git commit -m "feat(tree): expose requirements and section review routes"
```

---

### Task 13: Review-evidence erasure and legal holds

**Files:**
- Modify: `migrations/0009_tree_review_lifecycle.sql` (redaction SQL if not already exact)
- Modify: `packages/server/src/tree/privacy.ts`
- Modify: `packages/server/src/tree/activity-store.ts`
- Test: `packages/server/src/tree/review-erasure.integration.test.ts`

**Interfaces:**
- Consumes: `tree_section_signoffs`, `tree_review_events`, `tree_shred_document`, `tree_privacy_approve_erasure`.
- Produces: no new public function; erasure behavior is enforced by the SQL functions and verified by tests.

- [ ] **Step 1: Write the failing erasure tests**

```ts
it('keeps review evidence but redacts reason and decision context', async () => {
  await acceptSectionForTest('Accepted for audit');
  const before = await query(`SELECT decision, digest, actor_id, reason FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId]);
  await requestAndApproveErasure(treeContentDocumentId);
  const after = await query(`SELECT decision, digest, actor_id, reason FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId]);
  expect(after.rows).toHaveLength(1);
  expect(after.rows[0]).toMatchObject({decision: before.rows[0].decision, digest: before.rows[0].digest, actor_id: before.rows[0].actor_id});
  expect(after.rows[0].reason).toBeNull();
  const events = await query(`SELECT reason, decision_context FROM tree_review_events WHERE tree_document_id = $1`, [treeId]);
  expect(events.rows.every((r) => r.reason === null && r.decision_context === null)).toBe(true);
});

it('blocks erasure under a legal hold and keeps the evidence intact', async () => {
  await createLegalHold({scopeKind: 'tree', scopeId: treeId, ...});
  await expect(requestAndApproveErasure(treeContentDocumentId)).rejects.toThrow(/legal hold/);
  expect((await query(`SELECT count(*) FROM tree_section_signoffs WHERE tree_document_id = $1`, [treeId])).rows[0].count).toBe('1');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- src/tree/review-erasure.integration.test.ts
```
Expected: FAIL because the shred function leaves `reason` intact or cascade-deletes evidence.

- [ ] **Step 3: Implement redaction and enrollment**

Confirm `tree_section_signoffs.node_id` has no FK cascade. In `tree_shred_document`, redact sign-off `reason` and review-event `reason`/`decision_context` before deleting content; keep `decision`, `digest`, `node_id`, `actor_id`, `actor_name`. Ensure the review tables are registered as internal activity copies so retention can retire them and erasure can find them. Ensure holds check the tree/document scope before shredding.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Run the stage 2 gate**

```bash
npm run typecheck -w @lexical-collab/server
npm run build -w @lexical-collab/server
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- \
  src/tree/section-review.integration.test.ts \
  src/tree/tree-review.integration.test.ts \
  src/tree/restore.integration.test.ts \
  src/tree/upgrade.integration.test.ts \
  src/tree/section-locks.integration.test.ts \
  src/tree/requirements.integration.test.ts \
  src/tree/review-routes.test.ts \
  src/tree/review-erasure.integration.test.ts
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add migrations/0009_tree_review_lifecycle.sql packages/server/src/tree
git commit -m "feat(tree): retain redacted review evidence through erasure"
```

---

## Stage 3 — Protocols

### Task 14: OpenAPI tree schemas and review operations

**Files:**
- Modify: `docs/openapi.json`
- Modify: `packages/server/src/openapi.test.ts`

**Interfaces:**
- Consumes: routes from Task 12.
- Produces: OpenAPI paths/schemas listed below.

- [ ] **Step 1: Write the failing OpenAPI tests**

Extend `openapi.test.ts`:

```ts
it('documents tree requirements, section review, locks, tree review, and metadata', () => {
  for (const [method, path] of [
    ['get', '/api/documents/{id}/tree/metadata'],
    ['get', '/api/documents/{id}/tree/requirements'],
    ['post', '/api/documents/{id}/tree/sections/{nodeId}/submit'],
    ['post', '/api/documents/{id}/tree/sections/{nodeId}/accept'],
    ['post', '/api/documents/{id}/tree/sections/{nodeId}/return'],
    ['post', '/api/documents/{id}/tree/sections/{nodeId}/reopen'],
    ['post', '/api/documents/{id}/tree/sections/{nodeId}/blocks/{blockId}/lock'],
    ['post', '/api/documents/{id}/tree/accept'],
    ['post', '/api/documents/{id}/tree/return'],
    ['post', '/api/documents/{id}/tree/reopen'],
  ] as const) {
    expect(document.paths[path]?.[method], `${method} ${path}`).toBeDefined();
  }
});

it('removes the document review and public archive surface', () => {
  for (const path of [
    '/api/documents/{id}/requirements',
    '/api/documents/{id}/blocks/{blockId}/lock',
    '/api/documents/{id}/blocks/{blockId}/approval',
    '/api/documents/{id}/blocks/{blockId}/restore',
    '/api/documents/{id}/submit',
    '/api/documents/{id}/accept',
    '/api/documents/{id}/return',
    '/api/documents/{id}/reopen',
    '/api/documents/{id}/comments/{threadId}/blocking',
    '/api/documents/{id}/export',
    '/api/buckets/{bucket}/documents/import',
  ]) {
    expect(document.paths[path], path).toBeUndefined();
  }
});
```

Delete the old `documents FlowDoc binary export, multipart import, and response schemas` test and the old document-review operation assertions; those surfaces are no longer public.

Add schema assertions: `TreeTemplateManifest` has `schema` const 1 and `kind` const tree; `TreeSectionType` has `blocks`, `checks`, `review`; no `legacyMigration`.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
npm test -w @lexical-collab/server -- src/openapi.test.ts
```
Expected: FAIL on missing paths and old document review operations still present.

- [ ] **Step 3: Update `docs/openapi.json`**

Add the ten operations and their request/response schemas, reusing `TreeRequirements`, `TreeSectionRequirement`, `TreeRequirementBlock`, `TreeSignoff`, and `TreeReviewEvent`. Remove the nine document-review operations and the public archive export/import operations. Update `TreeTemplateManifest`/`TreeSectionType` to schema 1, section-owned blocks/checks/review, and `workflow`. Document `403` for self-approval, `409` for digest/gating/conflict, and `422` for reason/body errors.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add docs/openapi.json packages/server/src/openapi.test.ts
git commit -m "docs(openapi): document tree review and remove document review"
```

---

### Task 15: MCP tree tools and generated docs

**Files:**
- Modify: `packages/mcp/src/api.ts`
- Modify: `packages/mcp/src/server.ts`
- Modify: `packages/mcp/src/mcp-docs.test.ts`
- Regenerate: `docs/mcp-tools.json`, `docs/guide.html`
- Test: `packages/mcp/src/format.test.ts`

**Interfaces:**
- Consumes: tree review routes.
- Produces these MCP tools, exactly:
  `list_templates`, `create_tree`, `get_tree_requirements`, `submit_tree_section`, `accept_tree_section`, `return_tree_section`, `reopen_tree_section`, `set_tree_block_lock`.
- Deletes: `get_template`, `create_document_from_template`, `get_requirements`, `approve_block`, `submit_document`, `accept_document`, `return_document`, `reopen_document`, `set_comment_blocking`, `set_block_lock`, `export_flowdoc`, `import_flowdoc`.

- [ ] **Step 1: Write the failing MCP tool tests**

In `mcp-docs.test.ts`:

```ts
it('exposes exactly the tree template and review tools', async () => {
  const manifest = await collectToolManifest();
  const names = manifest.tools.map((tool) => tool.name);
  expect(names).toEqual(expect.arrayContaining([
    'list_templates', 'create_tree', 'get_tree_requirements',
    'submit_tree_section', 'accept_tree_section', 'return_tree_section',
    'reopen_tree_section', 'set_tree_block_lock',
  ]));
  for (const removed of ['get_requirements', 'approve_block', 'submit_document',
    'accept_document', 'return_document', 'reopen_document',
    'set_comment_blocking', 'set_block_lock', 'create_document_from_template',
    'export_flowdoc', 'import_flowdoc']) {
    expect(names).not.toContain(removed);
  }
});
```

Add a formatting test: `get_tree_requirements` lists each section's state, block count, and check status; a failing blocking check is visible.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
npm test -w @lexical-collab/mcp
```
Expected: FAIL on the old tool names.

- [ ] **Step 3: Implement the tree tools**

`api.ts`: add `listTreeTemplates`, `createTree`, `getTreeRequirements`, `submitTreeSection`, `acceptTreeSection`, `returnTreeSection`, `reopenTreeSection`, `setTreeBlockLock`, each calling the corresponding `/api` route with the body shapes from Task 12. Remove the document-template/review client methods and DTOs.

`server.ts`: register the eight tools with zod schemas. `create_tree` accepts `{bucket, title, templateId?: 'flowdoc/blank-tree', templateVersion?: '1.0.0'}` and posts `kind:'tree'` plus the pin. Section tools require `documentId`, `nodeId`, `expectedDigest`; return requires `reason`; lock requires `locked: boolean`. Remove the archive export/import tools and their file-handling helpers from the MCP server; the public archive surface is gone.

- [ ] **Step 4: Regenerate docs and run the checks**

Run:
```bash
npm run docs:mcp
npm run docs:html
npm test -w @lexical-collab/mcp
npm run docs:mcp:check
npm run docs:html:check
```
Expected: PASS; `docs/mcp-tools.json` has the eight new tools and no removed tools.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp docs/mcp-tools.json docs/guide.html
git commit -m "feat(mcp): replace document review tools with tree tools"
```

---

## Stage 4 — Clients

### Task 16: Go BFF mints canonical treeGrants

**Files:**
- Modify: `apps/flowdoc-app/internal/token/claims.go`
- Modify: `apps/flowdoc-app/internal/token/issuer.go`
- Modify: `apps/flowdoc-app/internal/token/claims_test.go`
- Modify: `apps/flowdoc-app/internal/token/issuer_test.go`
- Modify: `apps/flowdoc-app/internal/flowdoc/client.go`
- Modify: `apps/flowdoc-app/internal/flowdoc/client_test.go`
- Modify: `apps/flowdoc-app/internal/auth/authorizer.go`
- Modify: `apps/flowdoc-app/internal/auth/authorizer_test.go`
- Modify: `apps/flowdoc-app/internal/httpserver/collab.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server.go`
- Modify: `apps/flowdoc-app/internal/httpserver/collab_test.go`
- Modify: `apps/flowdoc-app/internal/proxy/api.go`, `token_source.go`, `api_test.go`, `token_source_test.go`
- Modify: `apps/flowdoc-app/cmd/flowdoc/main.go`

**Interfaces:**
- Produces:
  ```go
  type TreeGrant struct {
      TreeID string `json:"treeId"`
      Bucket string `json:"bucket"`
      Prefix string `json:"prefix"`
      Role   string `json:"role"`
  }
  type Scope struct { /* existing fields */ TreeGrants []TreeGrant }
  type Claims struct { /* existing fields */ TreeGrants []TreeGrant `json:"treeGrants,omitempty"` }
  type TreeMetadata struct {
      ID                string `json:"id"`
      Bucket            string `json:"bucket"`
      Key               string `json:"key"`
      Kind              string `json:"kind"`
      ContentDocumentID string `json:"contentDocumentId"`
  }
  type TreeMetadataChecker interface {
      Metadata(ctx context.Context, token, documentID string) (TreeMetadata, error)
  }
  type TreeAuthorizer interface {
      TreeGrant(ctx context.Context, identity token.Identity, metadata flowdoc.TreeMetadata) (token.TreeGrant, error)
  }
  ```
- Removes `TemplateRoles` from `Claims`.
- `NewDemoTreeAuthorizer(bucket, role string) (*DemoTreeAuthorizer, error)`.

- [ ] **Step 1: Write the failing Go tests**

In `token/claims_test.go`:

```go
func TestClaimsCarryTreeGrantsAndNoTemplateRoles(t *testing.T) {
    claims := Claims{TreeGrants: []TreeGrant{{TreeID: "8f14e45f-...", Bucket: "default", Prefix: "", Role: "editor"}}}
    encoded, _ := json.Marshal(claims)
    if strings.Contains(string(encoded), "templateRoles") { t.Fatal("templateRoles must be gone") }
    if !strings.Contains(string(encoded), "treeGrants") { t.Fatal("treeGrants must be present") }
}
```

In `collab_test.go`:

```go
func TestCollabTokenMintsTreeGrantOnlyForVerifiedTree(t *testing.T) {
    // metadata checker returns kind "document": expect 403 and no token.
    // metadata checker returns a tree outside the demo bucket: expect 403.
    // metadata checker returns a tree in scope: expect 200 and a token whose
    // claims.treeGrants[0].treeId == the verified tree id and no templateRoles.
    // A section content-document id resolves to its tree; the token's doc claim
    // is the content id while the grant's treeId is the tree id.
}
```

In `proxy/api_test.go`: a request to `/api/documents/<uuid>` mints a token with a tree grant for that id; a request to `/api/templates` mints no tree grant.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
(cd apps/flowdoc-app && go test ./internal/token/... ./internal/flowdoc/... ./internal/auth/... ./internal/httpserver/... ./internal/proxy/...)
```
Expected: FAIL on missing `TreeGrants`, `TemplateRoles` still present, and the collab handler not checking metadata.

- [ ] **Step 3: Implement claims, metadata, authorizer, and minting**

- `token`: add `TreeGrant`; add `TreeGrants` to `Scope` and `Claims`; validate at most 8 grants, UUID tree ids, bucket/prefix, role, and no node/document binding; delete `TemplateRoles` and `maxTemplateRoles`.
- `flowdoc`: add `APIClient.Metadata` calling `GET /api/documents/{id}/tree/metadata`; require `kind == "tree"`; decode `contentDocumentId`; map 404/403.
- `auth`: add `TreeAuthorizer`/`DemoTreeAuthorizer`; `TreeGrant` rejects a non-tree, a different bucket, or a key outside the configured prefix; the grant's `treeId` is `metadata.ID`.
- `collab`: mint a short-lived metadata token (viewer, no tree grant), call `Metadata`, then `TreeGrant`, then sign the final token with `TreeGrants`, `Scope.DocumentID` set to the requested document id (tree or content), and a TTL ≤ 5 minutes. Return 403 for non-tree/out-of-scope.
- `proxy`: parse `/api/documents/{uuid}` from the request path; when present, verify metadata and mint the API token with a tree grant for that id. Never accept a tree grant from the client.
- `main.go`: wire `NewDemoTreeAuthorizer` and the metadata checker.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Run the full Go suite**

```bash
(cd apps/flowdoc-app && go test ./...)
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app
git commit -m "feat(bff): mint canonical treeGrants after verifying the tree"
```

---

### Task 17: `packages/template-authoring` moves to schema-1 tree manifests

**Files:**
- Modify: `packages/template-authoring/src/types.ts`
- Modify: `packages/template-authoring/src/model.ts`
- Modify: `packages/template-authoring/src/httpClient.ts`
- Modify: `packages/template-authoring/src/ManifestPreview.tsx`
- Modify: `packages/template-authoring/src/TemplateAuthoring.tsx`
- Modify: `packages/template-authoring/src/model.test.ts`
- Modify: `packages/template-authoring/src/httpClient.test.ts`
- Modify: `packages/template-authoring/src/TemplateAuthoring.test.tsx`
- Modify: `packages/template-authoring/README.md`

**Interfaces:**
- Produces:
  ```ts
  export type ManifestSummary = {
    schema: 1 | null;
    kind: 'tree' | 'unknown';
    id: string; version: string; label: string; defaultLocale: string | null;
    sectionTypes: Array<{
      key: string; label: string; review: string;
      blocks: Array<{key: string; label: string; type: string; required: boolean}>;
      checks: Array<{id: string; kind: string; block: string; severity: string}>;
    }>;
    roles: Array<{key: string; label: string; capabilities: string[]}>;
    placements: Array<{key: string; label: string; type: string; depth: number; required: boolean | null}>;
    requiredCount: number; optionalCount: number;
  };
  export function summarizeManifest(manifest: unknown): ManifestSummary;
  ```

- [ ] **Step 1: Write the failing package tests**

In `model.test.ts`:

```ts
it('summarizes a schema-1 tree manifest with section blocks/checks', () => {
  const summary = summarizeManifest(schema1Tree());
  expect(summary.schema).toBe(1);
  expect(summary.kind).toBe('tree');
  expect(summary.sectionTypes[0]).toMatchObject({key: 'overview', review: 'required'});
  expect(summary.sectionTypes[0]?.blocks[0]?.key).toBe('summary');
});

it('treats schema 3 and document manifests as unknown', () => {
  expect(summarizeManifest({schema: 3, kind: 'tree'})).toMatchObject({schema: null, kind: 'unknown'});
  expect(summarizeManifest({schema: 1, blocks: []})).toMatchObject({schema: null, kind: 'unknown'});
});
```

In `httpClient.test.ts`, assert publish sends `{source, format, scope, bucket?}` unchanged and surfaces a 422 validation body. In `TemplateAuthoring.test.tsx`, replace schema 2/3 fixtures with schema-1 tree fixtures and assert the preview shows section types, blocks, checks, and placements.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
npm test -w flowdoc-template-authoring
```
Expected: FAIL on schema 3 fixtures and the old document summary shape.

- [ ] **Step 3: Implement the tree-only model**

- `types.ts`: `ManifestSource` remains YAML/JSON; remove document-template-only types.
- `model.ts`: `readSchema` returns `1` or `null`; `kind` is `tree` only when `schema === 1 && kind === 'tree'`; read `sectionTypes` blocks/checks/review; read placements from `tree.root`.
- `ManifestPreview.tsx`: show section types with block/check counts and review mode; no document sections.
- `TemplateAuthoring.tsx`: default starter template is a schema-1 tree; README examples updated.
- Fixtures: replace every `schema: 3` or `schema: 2` fixture with a schema-1 tree manifest.

- [ ] **Step 4: Run the tests and build to verify they pass**

```bash
npm test -w flowdoc-template-authoring
npm run build -w flowdoc-template-authoring
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/template-authoring
git commit -m "feat(template-authoring): author schema-1 tree manifests"
```

---

### Task 18: SPA tree gallery and tree page authoring

**Files:**
- Create: `apps/flowdoc-app/web/src/api/trees.ts`
- Create: `apps/flowdoc-app/web/src/api/trees.test.ts`
- Create: `apps/flowdoc-app/web/src/pages/TreeGalleryPage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/TreeGalleryPage.test.tsx`
- Create: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Create: `apps/flowdoc-app/web/src/components/TreeOutline.tsx`
- Create: `apps/flowdoc-app/web/src/components/TreeOutline.test.tsx`
- Create: `apps/flowdoc-app/web/src/components/SectionEditor.tsx`
- Create: `apps/flowdoc-app/web/src/components/SectionEditor.test.tsx`
- Modify: `apps/flowdoc-app/web/src/App.tsx`
- Modify: `apps/flowdoc-app/web/src/api/client.ts` (add tree authoring functions; remove document review calls)
- Modify: `apps/flowdoc-app/web/src/api/types.ts`

**Interfaces:**
- Produces:
  ```ts
  export type TreeSummary = {id: string; bucket: string; key: string; title: string; updatedAt: string};
  export type TreeTemplate = {id: string; version: string; label: string; kind: 'tree'};
  export type TreeNode = {id: string; parentId: string | null; position: number; label: string;
    sectionTypeKey: string; capabilities?: Record<string, boolean>;
    authoring?: {canAddChildren: boolean; addTypes: string[]; removable: boolean; renamable: boolean;
      movable: {reorder: boolean; reparent: boolean}}};
  export function listTreeTemplates(): Promise<TreeTemplate[]>;
  export function listTrees(): Promise<TreeSummary[]>;
  export function createTree(input: {title: string; templateId?: string; templateVersion?: string}): Promise<TreeSummary>;
  export function getTree(id: string): Promise<{documentId: string; treeVersion: number; rootId: string; nodes: TreeNode[]}>;
  export function addTreeNode(id: string, input: {parentId: string; sectionTypeKey: string;
    placementKey: string | null; position: number; label?: string},
    treeVersion: number): Promise<{treeVersion: number; node: TreeNode; nodes?: TreeNode[]}>;
  export function renameTreeNode(id: string, nodeId: string, label: string, treeVersion: number): Promise<{treeVersion: number; node: TreeNode}>;
  export function moveTreeNode(id: string, nodeId: string, parentId: string, position: number, treeVersion: number): Promise<{treeVersion: number}>;
  export function removeTreeNode(id: string, nodeId: string, treeVersion: number): Promise<{treeVersion: number; removedNodeIds: string[]}>;
  export type TreeOutlineProps = {
    nodes: TreeNode[]; rootId: string; selectedId: string | null;
    onSelect(nodeId: string): void;
    onAdd(parentId: string, sectionTypeKey: string, placementKey: string | null, position: number): void;
    onRename(nodeId: string, label: string): void;
    onMove(nodeId: string, parentId: string, position: number): void;
    onRemove(nodeId: string): void;
  };
  export type SectionEditorProps = {
    documentId: string; contentDocumentId: string; readOnly: boolean;
  };
  ```

- [ ] **Step 1: Write the failing SPA tests**

`trees.test.ts`: mock `fetch` and assert `listTreeTemplates` calls `/api/templates`; `createTree` posts `{title, kind:'tree', template:{id:'flowdoc/blank-tree',version:'1.0.0'}}` by default; `addTreeNode` sends `If-Match: "tree-<n>"`; a 428/409 surfaces as `ApiError`.

`TreeGalleryPage.test.tsx`: lists tree templates; "New document" creates a blank tree and navigates to `/doc/:id`; selecting the structured template posts its pin.

`TreePage.test.tsx`: loads the tree; "Add section" at the root and "Add child" on a node call `addTreeNode` with the correct parent; rename sends the label; move sends parent/position; remove calls the API; a node whose `authoring.removable` is false hides Remove; only one section editor is mounted at a time.

`TreeOutline.test.tsx`: renders root-first order, exposes accessible Add/Rename/Move/Remove buttons, and does not render actions the server omitted.

`SectionEditor.test.tsx`: requests a `/bff/collab-token` for the content document id, mounts the FlowDoc editor, and unmounts the previous editor when a different node is selected.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
npm test -w @flowdoc/app-web -- src/api/trees.test.ts src/pages/TreeGalleryPage.test.tsx src/pages/TreePage.test.tsx src/components/TreeOutline.test.tsx src/components/SectionEditor.test.tsx
```
Expected: FAIL on missing modules.

- [ ] **Step 3: Implement the tree client, gallery, and page**

- `trees.ts` wraps the BFF API; uses `apiRequest` and `requireBody`.
- `TreeGalleryPage` replaces the documents home: template gallery + "New document" (blank default) + structured template selection + existing tree list.
- `TreePage` renders `TreeOutline` and a single `SectionEditor` bound to `/bff/collab-token?documentId=<contentDocumentId>`, plus add-at-root and add-child controls. All actions come from server-returned `authoring`/`capabilities`; no client policy inference.
- `App.tsx`: `/` -> gallery, `/doc/:id` -> `TreePage`; keep `/templates/new`.
- Remove `DocumentsPage`/`DocumentPage` usage from the router (their files are deleted in Task 19).

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Run the app-web suite and typecheck**

```bash
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web/src
git commit -m "feat(app): add tree gallery and authoring page"
```

---

### Task 19: SPA section review, tree SSE, and removal of the Phase 1 UI

**Files:**
- Create: `apps/flowdoc-app/web/src/api/review.ts`
- Create: `apps/flowdoc-app/web/src/api/review.test.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useTreeEvents.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useTreeEvents.test.ts`
- Create: `apps/flowdoc-app/web/src/components/TreeReviewPanel.tsx`
- Create: `apps/flowdoc-app/web/src/components/TreeReviewPanel.test.tsx`
- Create: `apps/flowdoc-app/web/src/components/SectionChecks.tsx`
- Create: `apps/flowdoc-app/web/src/components/SectionChecks.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Delete: `apps/flowdoc-app/web/src/components/RequirementsPanel.tsx`, `RequirementsPanel.test.tsx`, `TemplateGallery.tsx`, `TemplateGallery.test.tsx`, `pages/DocumentPage.tsx`, `DocumentPage.test.tsx`, `pages/DocumentsPage.tsx`, `DocumentsPage.test.tsx`, `api/requirements.ts`, `api/requirements.test.ts`, `requirements/`
- Modify: `apps/flowdoc-app/web/src/api/client.ts` (remove document review calls)
- Modify: `apps/flowdoc-app/web/src/api/types.ts` (remove document review types)
- Create: `scripts/app-tree-e2e.mjs`

**Interfaces:**
- Produces:
  ```ts
  export function getTreeRequirements(id: string): Promise<TreeRequirements>;
  export function submitTreeSection(id: string, nodeId: string, expectedDigest: string): Promise<TreeSectionRequirement>;
  export function acceptTreeSection(id: string, nodeId: string, expectedDigest: string, reason?: string): Promise<TreeSectionRequirement>;
  export function returnTreeSection(id: string, nodeId: string, expectedDigest: string, reason: string): Promise<TreeSectionRequirement>;
  export function reopenTreeSection(id: string, nodeId: string, reason: string): Promise<TreeSectionRequirement>;
  export function setTreeBlockLock(id: string, nodeId: string, blockId: string, locked: boolean, reason?: string): Promise<TreeSectionRequirement>;
  export function acceptTree(id: string, reason?: string): Promise<TreeRequirements>;
  export function returnTree(id: string, nodeIds: string[], reason: string): Promise<TreeRequirements>;
  export function reopenTree(id: string, reason: string): Promise<TreeRequirements>;
  export function useTreeEvents(documentId: string, onEvent: (event: TreeEvent) => void): {status: 'connecting' | 'open' | 'closed'};
  export type TreeReviewPanelProps = {
    documentId: string; projection: TreeRequirements | null;
    loading: boolean; error: string | null; onRefresh(): Promise<void>;
  };
  ```

- [ ] **Step 1: Write the failing review/SSE tests**

`review.test.ts`: each function hits the exact route/body; a 403 self-accept surfaces as `ApiError`; lock sends `{locked: true}`.

`TreeReviewPanel.test.tsx`: renders section state, blocking/advisory checks, block list, submit/accept/return buttons; the author sees Submit but not Accept; the reviewer sees Accept; a returned section shows the reason; a failing blocking check disables Submit and explains why.

`SectionChecks.test.tsx`: blocking vs advisory tones and messages; no hidden counts (the rendered summary equals the number of checks).

`useTreeEvents.test.ts`: opens `EventSource('/api/events?documents=<id>')`, dispatches parsed events, reconnects after `error` with `Last-Event-ID`/replay, and closes on unmount.

`scripts/app-tree-e2e.mjs` (Playwright): create a blank tree; add a root-level section and a nested section; edit; submit; return; accept; assert the tree becomes accepted only after the required section. Add a structured-tree case with a failing blocking check and a rejected self-accept.

- [ ] **Step 2: Run the tests to verify they fail**

Run:
```bash
npm test -w @flowdoc/app-web -- src/api/review.test.ts src/hooks/useTreeEvents.test.ts src/components/TreeReviewPanel.test.tsx src/components/SectionChecks.test.tsx
```
Expected: FAIL on missing modules.

- [ ] **Step 3: Implement review, SSE, and delete Phase 1 UI**

- `review.ts` wraps the Task 12 routes.
- `useTreeEvents` uses `EventSource`; on `tree.changed`/review events it re-fetches requirements and the outline; reconnect uses the server's replay cursor.
- `TreePage` wires `TreeReviewPanel` next to the outline, one section at a time; refresh after every mutation.
- Delete the Phase 1 template gallery, requirements panel, document page, and their API/hooks/types. Keep only the tree surfaces and the template authoring page.
- Remove document review functions/types from `client.ts`/`types.ts`.

- [ ] **Step 4: Run the tests to verify they pass**

Run Step 2. Expected: PASS.

- [ ] **Step 5: Run the app-web suite, build, and browser proof**

```bash
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
npm run build -w @flowdoc/app-web
node scripts/app-tree-e2e.mjs
```
Expected: PASS; the browser proof drives create -> add root/nested -> edit -> submit -> return -> accept -> tree accepted, and rejects self-accept.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web/src scripts/app-tree-e2e.mjs
git commit -m "feat(app): add section review and tree SSE; remove Phase 1 template UI"
```

---

## Stage 5 — Cleanup + proof

### Task 20: Delete `apps/web` and every reference

**Files:**
- Delete: `apps/web/` (entire directory)
- Modify: `package.json` (remove `dev:web`; `dev` no longer launches `apps/web`)
- Modify: `package-lock.json` (`npm install --package-lock-only`)
- Modify: `scripts/e2e-run.mjs`, `scripts/e2e.mjs`, `scripts/ci.mjs` where they name `apps/web`
- Modify: `docs/getting-started.md`, `docs/concepts.md`, `docs/editor.md`, `docs/adr/0002-modular-workspace.md`, `docs/DECISION_LOG.md` (remove `apps/web` as a live client; leave historical plans unchanged)
- Modify: `docs/API.md`, `docs/http-api.md` (reconcile the tree review/lock/event surface; remove document-review, public archive import/export, `templateRoles`, and schema-2 role material)
- Regenerate: `docs/guide.html` from the reconciled Markdown
- Test: workspace assertion (shell check); dead-content assertions for the reconciled docs

**Interfaces:**
- Consumes: the Go app browser proof from Task 19.
- Produces: a workspace with no `@lexical-collab/web` package and no `dev:web` script.

- [ ] **Step 1: Write the failing workspace check**

Add a shell assertion (used as the task's verification):

```bash
test ! -d apps/web
! node -e "const p=require('./package.json'); if (p.scripts['dev:web']) process.exit(1)"
! rg -n "@lexical-collab/web" package.json scripts docs/getting-started.md docs/concepts.md docs/editor.md
```

- [ ] **Step 2: Run the check to verify it fails**

Run the Step 1 commands. Expected: FAIL while `apps/web` exists and `dev:web` is present.

- [ ] **Step 3: Delete and update references**

Delete `apps/web`. Remove `dev:web`; make `dev` launch only the server (`"dev": "npm run dev:server"`). Remove web-specific steps from `scripts/e2e-run.mjs`, `scripts/e2e.mjs`, and `scripts/ci.mjs`. Update docs that describe `apps/web` as the current client; leave historical superpowers plans untouched. Do not remove `apps/flowdoc-app/web` — that is the Go app SPA and remains in the workspace.

Reconcile `docs/API.md` and `docs/http-api.md` with the tree surface: replace the document-review `submit`/`accept`/`return`/`reopen`, block-approval/lock/restore, public FlowDoc export/import, and `templateRoles`/schema-2 material with the tree metadata, requirements, section review, lock, tree review, and `/api/events` contracts already documented in `docs/openapi.json`. Add dead-content assertions that those docs no longer mention the removed document-review/archive tools or `templateRoles`/schema-2 roles, then regenerate `docs/guide.html` with `npm run docs:html` and verify with `npm run docs:html:check`.

- [ ] **Step 4: Run install, build, and workspace check**

```bash
npm install --package-lock-only
npm run typecheck
npm run build
npm run docs:html
npm run docs:html:check
test ! -d apps/web
! rg -n "templateRoles|document-review|documents/.*/export" docs/API.md docs/http-api.md
```
Expected: PASS; no workspace resolves `@lexical-collab/web`, `docs/guide.html` is regenerated from the reconciled Markdown, and the API docs contain no dead document-review/archive/role material.

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json scripts docs
git rm -r apps/web
git commit -m "chore: retire apps/web after Go app parity"
```

---

### Task 21: Tree proof scripts, seeds, fixtures, and release checks to schema 1

**Files:**
- Modify: `scripts/tree-authoring-e2e.mjs`
- Modify: `scripts/tree-local-seed.mjs`
- Modify: `scripts/tree-multi-instance-e2e.mjs`
- Modify: `scripts/tree-collaboration-security-e2e.mjs`
- Modify: `scripts/tree-viewer-readonly.mjs`
- Modify: `scripts/tree-two-tab-sync.mjs`
- Modify: `scripts/tree-security-release-checks.mjs`
- Modify: `scripts/tree-security-release-checks.test.mjs`
- Modify: `scripts/ci.mjs`, `scripts/app-stack.mjs`, `scripts/e2e-run.mjs`, `scripts/e2e.mjs` (remove `vendor-policy` publish)
- Modify: `scripts/app-e2e.mjs`, `scripts/app-showcase-e2e.mjs` (retarget the app proof entry point to `scripts/app-tree-e2e.mjs`; delete the Phase-1 showcase flow and any Phase-1-only helper it imports, such as `scripts/app-two-tab-sync.mjs`)
- Modify: `package.json`, `mise.toml` (`app:e2e` runs `node scripts/app-tree-e2e.mjs`, not the deleted Phase-1 showcase)
- Modify: `scripts/flowdoc-template-publish.ts` and `packages/server/src/templates/flowdoc-template-publish.test.ts` (keep the CLI on the tree-only parser; retarget the live validation regression from `templates/vendor-policy/1.0.0.yaml` to `templates/tree-starter/1.0.0.yaml` once the vendor fixture is deleted)
- Modify: `mise.toml` (`ci` validates `templates/tree-starter/1.0.0.yaml`)
- Delete: `templates/vendor-policy/`
- Create: `templates/tree-starter/1.0.0.yaml` (schema-1 fixture for `templates:validate`)

**Interfaces:**
- Consumes: schema-1 manifests and tree review routes.
- Produces: proof fixtures whose `schema` is `1`, no `legacyMigration`, no `content.template`, and section-owned blocks/checks.

- [ ] **Step 1: Write the failing fixture assertions**

In `tree-security-release-checks.test.mjs`:

```js
it('loads only schema-1 tree fixtures', () => {
  const source = readFileSync(new URL('./tree-authoring-e2e.mjs', import.meta.url), 'utf8');
  expect(source).toContain('schema: 1');
  expect(source).not.toContain('schema: 3');
  expect(source).not.toContain('legacyMigration');
  expect(source).not.toContain('owner-only-migration-tree');
});
```

Add a check that `templates/tree-starter/1.0.0.yaml` exists and `templates/vendor-policy/` does not.

Add a check that the app proof entry point targets the tree workflow: `package.json` `scripts["app:e2e"]` and `mise.toml`'s `[tasks."app:e2e"]` run `node scripts/app-tree-e2e.mjs`, and no live script or task names `app-showcase-e2e.mjs` or the Phase-1 two-tab runner.

- [ ] **Step 2: Run the checks to verify they fail**

Run:
```bash
node scripts/tree-security-release-checks.mjs
npm run templates:validate -- templates/tree-starter/1.0.0.yaml
```
Expected: FAIL on `schema: 3` fixtures, the missing starter, and the vendor-policy publish step.

- [ ] **Step 3: Update scripts and fixtures**

- Replace every schema-3 manifest in the four tree proofs and the local seed with schema 1, moving blocks/checks into `sectionTypes` and adding `review`/`workflow`.
- Update tree creation/authoring calls to the new routes and remove document-template/requirements calls.
- Remove `vendor-policy` publish steps from `ci.mjs`, `app-stack.mjs`, `e2e-run.mjs`, `e2e.mjs`; change the `mise.toml` CI `templates:validate` argument to `templates/tree-starter/1.0.0.yaml`.
- Retarget the app proof entry point: `package.json` `app:e2e` and `mise.toml` `[tasks."app:e2e"]` run `node scripts/app-tree-e2e.mjs`. Delete `scripts/app-showcase-e2e.mjs` and the Phase-1 `scripts/app-two-tab-sync.mjs`, or reduce `scripts/app-e2e.mjs` to the tree proof, so no live script drives the deleted documents/template-gallery UI.
- Keep `scripts/flowdoc-template-publish.ts` on the tree-only `loadTemplateSource` + `parseTreeTemplateManifest` path, and keep the live regression in `packages/server/src/templates/flowdoc-template-publish.test.ts` asserting the CLI validates the tree starter and rejects a schema-2 document. Task 21 must retarget that regression to `templates/tree-starter/1.0.0.yaml`; it is not dropped.
- Add `templates/tree-starter/1.0.0.yaml`.

- [ ] **Step 4: Run the fixture and release checks**

```bash
npm run templates:validate -- templates/tree-starter/1.0.0.yaml
node scripts/tree-security-release-checks.mjs
! rg -n "app-showcase-e2e|app-two-tab-sync" package.json mise.toml scripts
node -e "const p=require('./package.json'); if (p.scripts['app:e2e'] !== 'node scripts/app-tree-e2e.mjs') process.exit(1)"
```
Expected: PASS.

- [ ] **Step 5: Run the four live proofs (Docker available)**

```bash
node scripts/tree-authoring-e2e.mjs
node scripts/tree-collaboration-security-e2e.mjs
node scripts/tree-multi-instance-e2e.mjs
node scripts/tree-two-tab-sync.mjs
```
Expected: PASS on the v1 model.

- [ ] **Step 6: Commit**

```bash
git add scripts templates mise.toml
git commit -m "test(tree): move proofs, seeds, and fixtures to schema 1"
```

---

### Task 22: Whole-project proof and review

**Files:**
- Create: `docs/superpowers/reviews/2026-12-09-tree-v1-reset-proof.md` (evidence only)
- No product-code changes except fixes found by the proof.

**Interfaces:**
- Consumes: every prior task.
- Produces: a recorded verification run.

- [ ] **Step 1: Run the full Node/TypeScript gates**

```bash
npm ci
npm run typecheck
npm run build
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server
npm test -w flowdoc-template-authoring
npm run docs:mcp:check
npm run docs:html:check
```
Expected: PASS; server DB suite reports 0 skips.

- [ ] **Step 2: Run the Go and browser gates**

```bash
(cd apps/flowdoc-app && go test ./...)
node scripts/app-tree-e2e.mjs
node scripts/tree-security-release-checks.mjs
```
Expected: PASS. The browser proof creates a blank tree, adds root-level and nested sections, edits, submits, returns, accepts, and reaches tree acceptance only after the required section passes. A self-accept attempt is rejected.

- [ ] **Step 3: Run the upgrade, restore, and erasure proofs**

```bash
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical AUTH_MODE=dev \
  npm test -w @lexical-collab/server -- \
  src/tree/upgrade.integration.test.ts \
  src/tree/restore.integration.test.ts \
  src/tree/review-erasure.integration.test.ts
```
Expected: PASS; the proof doc quotes the accepted-section `changed`, tree invalidation, preserved block id, retained sign-off, and redacted reason/context assertions.

- [ ] **Step 4: Run the empty-database migration and idempotence check**

```bash
npm run db:reset
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate:status
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate
```
Expected: 9 applied, status clean, second apply 0 applied.

- [ ] **Step 5: Run the grep assertions**

```bash
! rg -n "templateRoles|schema:\s*3|/api/documents/\{id\}/requirements" \
  packages apps scripts templates docs/openapi.json
! rg -n "owner-only-migration-tree|document_block_signoffs|document_status_events" \
  packages apps scripts templates
! rg -n "/api/documents/\{id\}/export|/api/buckets/\{bucket\}/documents/import|export_flowdoc|import_flowdoc" \
  packages apps scripts docs/openapi.json
rg -n "kind:\s*'tree'|schema:\s*1" packages/server/src/templates packages/template-authoring/src scripts/tree-*.mjs
```
Expected: the first two commands print nothing; the last finds only schema-1/tree declarations.

- [ ] **Step 6: Record the proof and commit**

Write `docs/superpowers/reviews/2026-12-09-tree-v1-reset-proof.md` with:
- command list and pass/fail,
- browser-proof steps,
- upgrade/restore/erasure evidence,
- remaining release follow-up (full-size Compose load/soak only).

```bash
git add docs/superpowers/reviews/2026-12-09-tree-v1-reset-proof.md
git commit -m "docs: record tree v1 reset proof"
```

---

## Builder calls (spec gaps resolved)

1. **Placement-level content is removed in v1.** A placement chooses a section type; the section type is the only source of content, blocks, checks, and review. This follows the spec's "a placement chooses a section type" and its rejection of placement-level blocks/checks overrides.
2. **Snapshot shape.** `document_tree_snapshots.snapshot` is `{kind:'tree-snapshot', version:1, rootId, template, nodes}`, and each node stores its section block rows so restore can re-seed `tree_section_blocks` with `block_key` and any surviving `block_id`.
3. **Section author identity.** "Last editor" is the latest `document_versions.created_by` for the section's `content_document_id`, falling back to `documents.created_by`. No new editor table is needed; the content document's history already records the actor.
4. **BFF verification endpoint.** The BFF verifies a tree through `GET /api/documents/{id}/tree/metadata`, which accepts a bucket/prefix token but returns only `{id,bucket,key,kind,contentDocumentId}` and never content. A section content-document id resolves to its tree; the minted grant names the tree, while the token's `doc` claim remains the requested content document. This avoids a circular treeGrants check, keeps section editor tokens working, and keeps the final grant canonical.
5. **Exact structured starter.** `flowdoc/default-tree@1.0.0` uses `overview` (required, paragraph `summary`, blocking `block_filled`) and `details` (optional, table `items`, blocking `table_min_rows`), workflow `flowdoc/single-review@1`; the root statically includes `overview` and allows adding `details`.
6. **Document summary kind.** `DocumentSummary` gains `kind: 'tree'` so the SPA and metadata route can distinguish tree containers without inspecting content.
7. **Review-evidence redaction.** Erasure keeps `node_id`, `decision`, `digest`, and actor ids; sets sign-off `reason` and review-event `reason`/`decision_context` to `NULL`. This preserves audit evidence while removing free text and locator context.
8. **No tree-level self-approval rule beyond sections.** Tree accept requires `manage_tree`; it may be performed by an owner who did not author content, because required sections still require a different principal to accept them.
9. **`changed` is recorded, not only derived.** `tree_review_events` accepts a `changed` transition so an accepted section stays invalidated after an edit-then-undo; the state remains derived from the latest transition, but the invalidation is durable history rather than a digest comparison that undo could erase.

---

## Stage 5 execution deviations (2026-12-09)

1. **Live proof set changed with `apps/web`.** The plan named
   `tree-authoring-e2e.mjs`, `tree-viewer-readonly.mjs`, and
   `tree-outline-navigation.mjs`, but those drove the retired sandbox. They were
   deleted with `apps/web`; authoring/review coverage moved to
   `scripts/app-tree-e2e.mjs`, and `scripts/tree-two-tab-sync.mjs` was rewritten
   as a self-contained Go-app proof. The live proofs are now
   `app-tree-e2e`, `tree-two-tab-sync`, `tree-multi-instance-e2e`, and
   `tree-collaboration-security-e2e`.
2. **Proof seeds use the schema-1 contract.** Section types carry explicit
   `blocks`/`checks` arrays, node content bonds are exactly
   `{kind:'document'}`, nodes use real placement keys, proof SQL omits the
   removed `templates.schema_version` and `document_trees.migration_state`
   columns, and the baseline history row is asserted as `source: 'mutation'`.
3. **`yaml` is a server runtime dependency.** The production Docker image
   installs with `--omit=dev`; leaving `yaml` in devDependencies crashed every
   container on import.
4. **Dead archive code and smoke scripts were removed.** `flowdoc-routes.ts`
   was unmounted but still declared the retired export/import routes, and
   `smoke:flowdoc`/`smoke:mcp` still called them. They were deleted so the
   plan's own archive grep can pass; `scripts/ci.mjs` keeps migrate/status/
   templates/tests/idempotence and drops the retired smoke phase.
5. **Current docs beyond `API.md`/`http-api.md` were reconciled.** Schema-2 and
   `templateRoles` material remained in `templates.md`, `concepts.md`,
   `glossary.md`, `SECURITY.md`, `troubleshooting.md`, `operations.md`,
   `getting-started.md`, and the embedding guide. They now describe schema-1
   trees, section review, tree grants, and database/asset backups. Historical
   `docs/adr/` and `docs/superpowers/` records were left intact.
6. **Evidence:** `docs/superpowers/reviews/2026-12-09-tree-v1-reset-proof.md`.

---

## Follow-up: whole-branch review server blockers (2026-12-09)

The whole-branch review on `feat/tree-v1-reset` found five server-side issues.
They are closed without starting the BFF/SPA round.

1. **Canonical capabilities win.** `submitSection` enforces canonical `edit`;
   accept/return/reopen/tree transitions keep canonical `review`/`manage_tree`.
   HTTP review/lock/tree routes now precheck only top-level `read`, so the
   canonical grant decides both denials and positive authorization.
2. **SSE fails closed on pinned trees.** Admission resolves the tree address and
   pin and requires a canonical grant (tree-wide or section) for pinned trees.
   A grantless owner gets `403`; replay/live delivery closes a pinned subscriber
   when the filtered snapshot is unavailable. Unpinned/legacy documents retain
   the legacy-owner path.
3. **Review/lock/invalidation evidence is durable.** Every transition appends a
   `document_tree_events` row in the same transaction (`type='tree.changed'`,
   `review_only=true`) and publishes its `event_seq` after commit. Pure review
   transitions do not bump `tree_version` and do not fence editing rooms.
4. **Content invalidation is an outbox.** `tree_content_invalidations` is written
   inside the content store transaction (history and no-history paths). Review,
   read, and lock paths drain it under the tree lock and fail closed if a row
   remains. The sweeper retries failed drains; the digest comparison keeps
   edit-then-undo invalidated.
5. **Restore rejects unknown fields.** The route uses
   `bodyFields(req.body, ['version'])` and returns `422` for anything else.

Schema/event design lives in `0010_tree_review_stream.sql`: it relaxes the
per-version event uniqueness, adds `review_only` plus a room-head partial index,
and creates the outbox. `event_seq` stays the replay cursor; room fencing uses
`loadTreeRoomEventHead`, which excludes review-only rows. Migration `0009`'s
grant loop now uses `current_schema()` so isolated-schema migration tests apply
the same grants as production.

Verification is recorded in
`docs/superpowers/reviews/2026-12-09-tree-v1-reset-proof.md`.

### Follow-up defect fixes

- `0010` grants the invalidation outbox to the runtime role (SELECT/INSERT/
  UPDATE/DELETE) and the retention role (SELECT only); fresh-schema privilege
  checks and a restricted-role DML probe cover it.
- History joins only structural events (`review_only=false`), so snapshots stay
  one row per version and pagination is not consumed by review activity.
- Unpinned/legacy content stores skip schema-1 digest work; pending outbox rows
  for a tree that is no longer pinned are consumed without loading a template.
- The `0010` down migration deletes the review-only rows it introduced before
  restoring the unique `(document_id, tree_version)` constraint; the rollback
  test commits shared-version review rows first.
- An injected outbox write failure proves content bytes and the history row are
  in one transaction and roll back together.

### BFF/listing follow-up

- The BFF token source handles `/api/events?documents=…`: it verifies each
  unique document through the tree metadata endpoint with its own viewer
  credential, mints one token with independent tree-wide grants (deduped, at
  most eight), ignores client-supplied grants, fails the whole stream closed on
  any non-tree/unknown/out-of-scope/upstream verdict, and never caches the
  event token.
- Collection listing now lets bucket/prefix-scoped `read` claims see a pinned
  tree's summary without a per-tree grant. Section-scoped grants and
  out-of-scope prefixes stay hidden; summaries never include content or section
  data. Opening a tree still requires the verified grant.
- `app-tree-e2e` now reloads the gallery and asserts created trees remain
  listed, and proves the author tab receives the reviewer's accept through the
  BFF-proxied SSE stream while both tabs remain open.
- Comments/history UI and the wider multi-instance/restore/erasure proofs remain
  for the next round.
