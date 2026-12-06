# FlowDoc Template Sections, Section Roles, and Soft Locks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add schema-2 templates with structural sections, host-signed section roles, read-only block soft locks, and accessible instruction popovers, behind versioned validation/policy/workflow seams.

**Architecture:** A schema-2 manifest declares ordered sections, a per-section ACL, a versioned workflow reference, and per-block `section`/`readonly` flags. Documents are created with root-level `SectionNode` containers whose children are the existing block nodes; the live tree is authoritative for membership, and the manifest digest binds section order/membership so a move stales approvals. A pure policy resolver reads host-signed `templateRoles` claims and the pinned manifest; the server enforces it on every write route, while the editor mirrors it for UX. V1 ships only the built-in `flowdoc/single-review` workflow behind a generic transition/event seam.

**Tech Stack:** TypeScript, Node 22, Express, PostgreSQL, Lexical 0.54 (custom ElementNode + Yjs binding), React 18, Hocuspocus 4.9, Vitest, `yaml` (tooling devDependency only).

**Spec:** `docs/superpowers/specs/2026-12-06-flowdoc-template-sections-and-roles-design.md`

## Global Constraints

- No new runtime dependencies. `yaml` is a devDependency used only by the publish/validate CLI and its tests; it must not be imported by the server entrypoint, the browser bundle, or `packages/react`.
- Schema-1 manifests and documents must behave exactly as today: same digest bytes, same statuses, same approvals. Schema 2 is opt-in per template version.
- The server is the enforcement point. Client capabilities are hints; never trust a body-supplied role, section, digest, or lock state.
- Self-approval remains forbidden: `actor.id !== documents.created_by` for every approval/accept/return/reopen.
- A named section `review` grant may approve blocks only. Document `submit` stays base `write`; `accept`/`return`/`reopen` stay base `review`.
- Base role is a floor; named grants are additive. An `editor` base role edits every section.
- Unknown workflow, check kind, or manifest schema version fails closed with `409 UnsupportedDefinition`; never fall back to the built-in.
- Sections are one level. `SectionNode` is a root-level container; the live tree is authoritative for membership.
- `readonly` blocks start locked. Unlock is explicit, document-wide, audited, and allowed only through the server route.
- Parameterized SQL everywhere. Migrations are idempotent and have down files. New lifecycle writes take the document row lock.
- YAML is the authoring format; JSON is canonical. One file per published version under `templates/<id>/<version>.yaml`.
- Commands used by every task: `npm test -w @lexical-collab/server`, `npm test -w @lexical-collab/web`, `npm test -w @lexical-collab/mcp`, `npm run typecheck`, `npm run build`, `npm run docs:mcp:check`. Real-DB tests use `TEST_DATABASE_URL` pointing at a disposable database, never the shared dev DB.

## Review Focus

1. **A block dragged between sections must immediately resolve against the new section** — its old approval must stale and the new section's ACL must apply on the next request. Owning tests: Tasks 5, 10, 14.
2. **A section-scoped editor must not escalate** to submit/accept/return/reopen, whole-document Markdown replace/import, history restore, or another section. Owning tests: Task 9.
3. **A locked block must be refused by every content route** even when the actor has edit, and by the editor. Owning tests: Tasks 8, 9, 12.
4. **Unknown definitions must fail closed** — workflow/check/schema version mismatch is a controlled 409, never a silent built-in. Owning tests: Tasks 1, 7, 14.
5. **Schema-1 documents must be byte-identical in digest/status**, and a sectioned document must never 500 on a stray/moved/empty section. Owning tests: Tasks 5, 10, 14.

## File Structure

**Server domain**
- `packages/server/src/templates/types.ts` — manifest v1/v2 superset, section/ACL/workflow types, projection/requirements additions.
- `packages/server/src/templates/validate.ts` — schema branch, section/ACL/workflow/initialRows parsing, policy lint.
- `packages/server/src/templates/authoring.ts` — YAML/JSON source loader (dev-only import).
- `packages/server/src/templates/workflow.ts` — workflow definitions, `flowdoc/single-review` v1, transition lookup.
- `packages/server/src/templates/policy.ts` — pure capability resolver, decisions/reasons.
- `packages/server/src/templates/access.ts` — live section lookup + block/thread authorization helper.
- `packages/server/src/templates/lock.ts` — lock/unlock service and audit event.
- `packages/server/src/templates/instantiate.ts` — schema-2 SectionNode seed.
- `packages/server/src/templates/projection.ts` — section-aware projection.
- `packages/server/src/templates/digest.ts` — v1/v2 manifest digest.
- `packages/server/src/templates/requirements.ts` — section status, capabilities, reasons, snapshot inputs.
- `packages/server/src/templates/reviews.ts` — workflow transitions, section-scoped approval, snapshot.
- `packages/server/src/templates/restore.ts` — restore inside the live section.
- `packages/server/src/templates/routes.ts` — lock route, claims passthrough, definition errors.

**Editor**
- `packages/react/src/sections/SectionNode.tsx` — React SectionNode + DOM header/popover.
- `packages/react/src/sections/policy.ts` — pure section-policy/selection helpers.
- `packages/react/src/sections/SectionPolicyPlugin.tsx` — command guards + stray-block normalization.
- `packages/server/src/section-node.ts` — headless duplicate of the same serialized node.
- `packages/react/src/extensions.ts`, `packages/server/src/editor.ts` — registration + BlockId predicate.
- `packages/react/src/BlockGutter.tsx` — section-aware flatten/add/drag/lock.
- `packages/react/src/CollaborativeEditor.tsx`, `types.ts`, `index.ts`, `editor.css`.

**Web**
- `apps/web/src/api.ts`, `templates.ts` — section/lock types, `setBlockLock`, helpers.
- `apps/web/src/useRequirements.ts` — shared fetch/poll hook.
- `apps/web/src/components/InfoHint.tsx`, `RequirementsPanel.tsx`.
- `apps/web/src/pages/DocumentPage.tsx`, `TemplatesPage.tsx`, `styles.css`.

**Tooling / ops**
- `scripts/flowdoc-template-publish.ts` — YAML/JSON, `--validate`, `--dry-run`.
- `templates/vendor-policy/1.0.0.yaml` — schema-2 fixture.
- `package.json` — `yaml` devDependency, `templates:validate` script.
- `migrations/0011_template_sections.sql` + `.down.sql`.
- `packages/mcp/src/api.ts`, `server.ts`, docs/OpenAPI generators.

---

### Task 1: Manifest schema 2 types, validator, and workflow reference

**Files:**
- Modify: `packages/server/src/templates/types.ts`
- Create: `packages/server/src/templates/workflow.ts`
- Modify: `packages/server/src/templates/validate.ts`
- Modify: `packages/server/src/templates/validate.test.ts`

**Interfaces:**
- Consumes: existing `LocalizedText`, `TemplateBlock`, `TemplateManifest`, `parseTemplateManifest`.
- Produces:
```ts
export type TemplateCapability = 'read' | 'comment' | 'edit' | 'review';
export type TemplateSection = {
  key: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  lockOverrideRoles?: string[];
};
export type TemplateAclRole = {
  label: LocalizedText;
  sections: Record<string, TemplateCapability[]>;
};
export type TemplateWorkflowRef = {id: string; version: number};
export type TemplateManifest = {
  schema: 1 | 2;
  id: string; version: string; defaultLocale: string;
  label: LocalizedText; instructions?: LocalizedText;
  approval?: TemplateApproval;       // schema 1 only
  workflow?: TemplateWorkflowRef;    // schema 2 only
  sections?: TemplateSection[];      // schema 2 only
  acl?: Record<string, TemplateAclRole>; // schema 2 only
  blocks: TemplateBlock[];           // section?, readonly?, table.initialRows?
  checks: TemplateCheck[];
};
export type WorkflowAction = 'submit' | 'accept' | 'return' | 'reopen';
export type WorkflowDefinition = {
  id: string; version: number;
  transitions: readonly {
    id: string; action: WorkflowAction;
    from: readonly DocumentStatus[]; to: DocumentStatus;
  }[];
};
export const SINGLE_REVIEW_WORKFLOW: WorkflowDefinition;
export function resolveWorkflow(id: string, version: number): WorkflowDefinition | null;
```
- `TemplateBlock` gains `section?: string`, `readonly?: boolean`, and `table?: {columns: string[]; initialRows?: string[][]}`.
- `TemplateBlockInstance` gains `sectionKey: string | null` and `readonly: boolean`.

- [ ] **Step 1: Write the failing validator tests**

Add to `validate.test.ts`:
```ts
it('parses a schema-2 manifest with sections, ACL, workflow, and a locked table', () => {
  const manifest = parseTemplateManifest(schema2Fixture());
  expect(manifest.schema).toBe(2);
  expect(manifest.sections?.map((s) => s.key)).toEqual(['finance', 'legal']);
  expect(manifest.acl?.['finance-reviewer'].sections.finance).toEqual(['edit', 'review']);
  expect(manifest.workflow).toEqual({id: 'flowdoc/single-review', version: 1});
  expect(manifest.blocks[0]).toMatchObject({section: 'finance', readonly: true});
  expect(manifest.blocks[0].table?.initialRows).toHaveLength(3);
});

it.each([
  ['missing section', {blocks: [{...block(), section: 'missing'}]}],
  ['unknown ACL section', {acl: {r: {label: 'R', sections: {missing: ['read']}}}}],
  ['unknown capability', {acl: {r: {label: 'R', sections: {finance: ['admin']}}}}],
  ['unknown workflow', {workflow: {id: 'flowdoc/other', version: 1}}],
  ['schema 2 approval object', {approval: {mode: 'single', role: 'reviewer'}}],
  ['schema 1 section field', {schema: 1, blocks: [{...block(), section: 'finance'}]}],
])('rejects %s', (_name, patch) => {
  expect(() => parseTemplateManifest({...schema2Fixture(), ...patch})).toThrow(TemplateValidationError);
});

it('rejects a readonly block whose seed cannot satisfy its blocking check', () => {
  const fixture = schema2Fixture();
  fixture.blocks[0] = {...fixture.blocks[0]!, readonly: true, initialText: ''};
  expect(() => parseTemplateManifest(fixture)).toThrow(/read-only|readonly|seed/i);
});
```

- [ ] **Step 2: Run the validator tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/validate.test.ts`
Expected: FAIL because schema 2 is rejected (`schema must be 1`) and the new fields are unknown.

- [ ] **Step 3: Implement the schema branch and parsing**

In `types.ts`, add the types above and extend `TemplateBlock`/`TemplateBlockInstance`. In `workflow.ts`, define `SINGLE_REVIEW_WORKFLOW` with transitions `submit` (from `draft|ready|returned|reopened` to `submitted`), `accept` (from `submitted` to `accepted`), `return` (from `submitted` to `returned`), `reopen` (from `accepted|reopened` to `reopened`), and `resolveWorkflow` returning the definition only for `{id:'flowdoc/single-review', version:1}`.

In `validate.ts`:
- `parseTemplateManifest` reads `schema`; schema 1 follows the existing path (and rejects `sections`/`acl`/`workflow` via `ROOT_FIELDS`), schema 2 requires `sections`, `workflow`, rejects `approval`.
- Add `parseSections`, `parseAcl`, `parseWorkflow`, and extend `parseBlock`/`parseTable` for `section`, `readonly`, `initialRows`.
- `parseAcl` accepts a string or string array per section, normalizes to an array, and validates the capability set.
- After parsing, run `lintPolicy(manifest)`: every block section exists; ACL section keys exist; `review` implies `read`; `lockOverrideRoles` roles exist and have `edit` on that section; every section has a reachable editor (any ACL role with edit, or rely on the base owner); every readonly block has a reachable unlock path and its seeded content satisfies every blocking check that targets it.
- Schema 2 limits: sections 1–50, ACL roles 1–50, role/section keys `^[a-z][a-z0-9-]{0,63}$`, `initialRows` cells exactly equal `columns.length`.
- Keep the existing `templateManifestHash`/`canonicalJson` unchanged.

- [ ] **Step 4: Run the validator tests**

Run: `npm test -w @lexical-collab/server -- src/templates/validate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/types.ts packages/server/src/templates/workflow.ts \
  packages/server/src/templates/validate.ts packages/server/src/templates/validate.test.ts
git commit -m "feat(templates): validate schema-2 sections, ACL, and workflows"
```

---

### Task 2: YAML authoring and the publish/validate CLI

**Files:**
- Create: `packages/server/src/templates/authoring.ts`
- Create: `packages/server/src/templates/authoring.test.ts`
- Modify: `scripts/flowdoc-template-publish.ts`
- Create: `templates/vendor-policy/1.0.0.yaml`
- Modify: `package.json`, `packages/server/package.json`

**Interfaces:**
- Produces:
```ts
export function loadTemplateSource(text: string, filename: string): unknown;
// YAML/JSON -> plain object; throws TemplateValidationError with a path on
// duplicate keys, custom tags, anchors/aliases, non-string keys, or malformed YAML.
```
- CLI accepts a positional `.yaml`, `.yml`, or `.json` file plus `--scope`, `--bucket`, `--created-by`, and the new `--validate` / `--dry-run`. `--validate` and `--dry-run` never open a database connection.

- [ ] **Step 1: Write the failing authoring tests**

```ts
it('produces the same canonical manifest from YAML and JSON', () => {
  const yaml = `schema: 2\nid: vendor-policy\nversion: "1.0.0"\n...`;
  const json = JSON.stringify(yamlFixtureObject());
  expect(parseTemplateManifest(loadTemplateSource(yaml, 'x.yaml')))
    .toEqual(parseTemplateManifest(loadTemplateSource(json, 'x.json')));
});

it.each([
  ['duplicate keys', 'schema: 2\nschema: 2\n'],
  ['unquoted numeric version', 'schema: 2\nversion: 1.0\n'],
  ['anchor', 'schema: 2\nlabel: &l\n  en: X\nother: *l\n'],
  ['custom tag', 'schema: !custom 2\n'],
])('rejects %s', (_name, text) => {
  expect(() => loadTemplateSource(text, 'x.yaml')).toThrow(TemplateValidationError);
});
```

- [ ] **Step 2: Run the authoring tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the loader and CLI modes**

Add `yaml` to `packages/server` `devDependencies` (`npm install --save-dev yaml -w @lexical-collab/server`). In `authoring.ts`, choose YAML for `.yaml`/`.yml`, JSON for `.json`; parse YAML with `parseDocument` using the 1.2 core schema and `uniqueKeys: true`; walk the AST and reject `alias` nodes and anchor-bearing nodes and `tag` nodes other than the core tags; convert with `toJS`; reject version values that are not strings (the validator will also catch them, but the loader should give a path). Wrap parse errors in `TemplateValidationError`.

In the CLI, add `--validate` and `--dry-run` flags. Both load and validate the manifest, print `canonicalJson(manifest)` and `templateManifestHash(manifest)` (or a short summary), and exit 0 without importing `db.ts`/`db-pool.ts`. `--validate` does not require `--scope`; `--dry-run` may accept the same optional scope for parity. Add `"templates:validate": "tsx scripts/flowdoc-template-publish.ts --validate"` to the root scripts.

Add `templates/vendor-policy/1.0.0.yaml` using the design’s schema-2 example (Finance/Legal, finance-reviewer/legal-person, one readonly clause, one readonly table with three seeded rows, three checks).

- [ ] **Step 4: Run the tests and the CLI**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/authoring.test.ts
npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
```
Expected: tests PASS; the CLI prints the canonical manifest and hash and exits 0.

- [ ] **Step 5: Commit**

```bash
git add packages/server/package.json package.json scripts/flowdoc-template-publish.ts \
  packages/server/src/templates/authoring.ts packages/server/src/templates/authoring.test.ts \
  templates/vendor-policy/1.0.0.yaml
git commit -m "feat(templates): author schema-2 templates in YAML with validate and dry-run"
```

---

### Task 3: SectionNode, block-id predicate, traversal, and schema-2 seeding

**Files:**
- Create: `packages/react/src/sections/SectionNode.tsx`
- Create: `packages/react/src/sections/walk.ts`
- Create: `packages/server/src/section-node.ts`
- Create: `packages/server/src/section-walk.ts`
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/server/src/editor.ts`
- Modify: `packages/react/src/index.ts`
- Modify: `packages/server/src/templates/instantiate.ts`
- Create: `packages/server/src/section-node.test.ts`
- Modify: `packages/server/src/templates/instantiate.test.ts`

**Interfaces:**
- Produces:
```ts
export const SECTION_NODE_TYPE = 'section';
export const SECTION_NODE_VERSION = 1;
export type SerializedSectionNode = Spread<{
  type: 'section'; version: 1;
  sectionKey: string; label: string; instructions: string | null;
}, SerializedElementNode>;
export class SectionNode extends ElementNode {
  getSectionKey(): string;
  getLabel(): string;
  getInstructions(): string | null;
}
export function $createSectionNode(input: {sectionKey: string; label: string; instructions?: string | null}): SectionNode;
export function $isSectionNode(node: unknown): node is SectionNode;
export function $walkDocumentBlocks(): Array<{sectionKey: string | null; node: LexicalNode}>;
```
- `SectionNode` fields serialize as `{type:'section', version:1, sectionKey, label, instructions}`. `createDOM` builds `<section data-section-key>` with a header (`h2` label, an accessible info button/region when instructions exist, and an empty `[data-section-summary]` slot) and a child container. `canContain` rejects text and nested sections; `collapseAtStart` returns false; `canBeEmpty` returns true.
- `$isIdentifiedBlock` predicate in both editors:
```ts
(node) =>
  !$isSectionNode(node) &&
  ($defaultIsIdentifiedBlock(node) ||
    (($isListNode(node) || $isTableNode(node)) && $isSectionNode(node.getParent())));
```

- [ ] **Step 1: Write the failing node and instantiation tests**

```ts
it('round-trips a SectionNode through JSON and refuses nested sections/text', () => {
  editor.update(() => {
    const section = $createSectionNode({sectionKey: 'finance', label: 'Finance', instructions: 'Budget'});
    const json = section.exportJSON();
    expect(json).toMatchObject({type: 'section', version: 1, sectionKey: 'finance', label: 'Finance'});
    expect($isSectionNode(SectionNode.importJSON(json))).toBe(true);
    expect(section.canContain($createTextNode('x'))).toBe(false);
    expect(section.canContain($createSectionNode({sectionKey: 'legal', label: 'Legal'}))).toBe(false);
    expect(section.collapseAtStart()).toBe(false);
  });
});

it('gives the section wrapper no block id but gives nested lists and tables one', () => {
  editor.update(() => {
    const section = $getRoot().getFirstChildOrThrow();
    expect($getBlockId(section)).toBeNull();
    expect($getBlockId(section.getChildAtIndex(1)!)).not.toBeNull(); // list
    expect($getBlockId(section.getChildAtIndex(2)!)).not.toBeNull(); // table
  });
});

it('seeds schema-2 blocks inside their sections and returns section instances', () => {
  const {state, sections, blocks} = buildTemplateState(schema2Fixture());
  expect(sections.map((s) => s.key)).toEqual(['finance', 'legal']);
  expect(blocks.find((b) => b.positionKey === 'budget')?.sectionKey).toBe('finance');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/section-node.test.ts src/templates/instantiate.test.ts`
Expected: FAIL because the node and section-aware instantiation do not exist.

- [ ] **Step 3: Implement the node, traversal, registration, and instantiation**

Create the React and headless node classes with identical serialization/type. The headless `createDOM` may return a detached `document.createElement('section')`; the server tests only read the editor state. Register the node in both extension sets and configure `BlockIdExtension` with the predicate. Export the node/types from `packages/react/src/index.ts`.

Create `$walkDocumentBlocks` in both packages: for each root child, if it is a `SectionNode`, yield each child with that section key; otherwise yield the root child with `null`. Use it from instantiation and later projection/restore.

Update `buildTemplateState` to create sections and append blocks inside them; `TemplateBlockInstance.sectionKey` is set from the section (or `null` for schema 1). `readonly` is copied from the block.

- [ ] **Step 4: Run the tests and typecheck**

Run:
```bash
npm test -w @lexical-collab/server -- src/section-node.test.ts src/templates/instantiate.test.ts
npm run typecheck -w @lexical-collab/server
npm run typecheck -w flowdoc
```
Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/sections packages/server/src/section-node.ts packages/server/src/section-walk.ts \
  packages/react/src/extensions.ts packages/server/src/editor.ts packages/react/src/index.ts \
  packages/server/src/templates/instantiate.ts packages/server/src/section-node.test.ts \
  packages/server/src/templates/instantiate.test.ts
git commit -m "feat(editor): add structural section nodes and schema-2 instantiation"
```

---

### Task 4: Migration 0011 and create-from-template persistence

**Files:**
- Create: `migrations/0011_template_sections.sql`
- Create: `migrations/0011_template_sections.down.sql`
- Modify: `packages/server/src/db.ts`
- Modify: `packages/server/src/migrations.test.ts`
- Modify: `packages/server/src/templates/create.test.ts`, `create-http.test.ts`

**Interfaces:**
- Consumes: `TemplateSectionInstance` and `buildTemplateState` from Task 3, which already returns `{state, sections, blocks}` with `sectionKey`/`readonly` on each block.
- Produces: `createDocumentFromTemplate` writes `documents.template_schema_version`, `workflow_id`, `workflow_version`, `digest_version`; `document_sections`; and `document_blocks.section_key`, `readonly`, `locked` (`locked = readonly`).

- [ ] **Step 1: Write the failing migration/create tests**

In `migrations.test.ts`, expect 11 migrations and include `0011_template_sections.sql` in the rollback order. In `create.test.ts`, add:
```ts
it('creates sections and section-bound blocks for a schema-2 template', async () => {
  const result = await createFromTemplate(schema2Published, {title: 'Policy'});
  expect(result.document.templateSchemaVersion).toBe(2);
  expect(result.sections.map((s) => s.sectionKey)).toEqual(['finance', 'legal']);
  expect(result.blocks.find((b) => b.positionKey === 'budget')).toMatchObject({
    sectionKey: 'finance', readonly: true, locked: true,
  });
  expect(result.document.workflowId).toBe('flowdoc/single-review');
  expect(result.document.digestVersion).toBe(2);
});

it('keeps a schema-1 create flat and unchanged', async () => {
  const result = await createFromTemplate(schema1Published, {title: 'Flat'});
  expect(result.sections).toEqual([]);
  expect(result.blocks.every((b) => b.sectionKey === null && b.readonly === false)).toBe(true);
  expect(result.document.digestVersion).toBe(1);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/migrations.test.ts src/templates/create.test.ts`
Expected: FAIL because migration 0011 is missing and the create path does not insert sections/schema columns.

- [ ] **Step 3: Add the migration and persistence**

Write `0011_template_sections.sql` exactly as the design’s Persistence section (documents columns, status-event columns, signoff columns, `document_sections`, block columns, lock events, indexes). The down file reverses them with `DROP ... IF EXISTS`.

Update `createDocumentFromTemplate` to consume the `sections` and `blocks` returned by `buildTemplateState` (Task 3) and insert the documents columns, sections, and block columns atomically in the existing transaction. Set `template_schema_version`, `workflow_id`, `workflow_version`, `digest_version` from the manifest (`schema 1` → `1`, null workflow, `1`; schema 2 → `2`, workflow id/version, `2`). Insert `locked = readonly`.

- [ ] **Step 4: Run the migration and create tests**

Run:
```bash
TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/migrations.test.ts src/templates/create.test.ts
```
Expected: PASS; the migration applies, rolls back, and reapplies cleanly.

- [ ] **Step 5: Commit**

```bash
git add migrations/0011_template_sections.sql migrations/0011_template_sections.down.sql \
  packages/server/src/db.ts packages/server/src/migrations.test.ts \
  packages/server/src/templates/create.test.ts packages/server/src/templates/create-http.test.ts
git commit -m "feat(templates): persist schema-2 sections and block locks"
```

---

### Task 5: Section-aware projection, digest, and restore

**Files:**
- Modify: `packages/server/src/templates/projection.ts`
- Modify: `packages/server/src/templates/digest.ts`
- Modify: `packages/server/src/templates/restore.ts`
- Modify: `packages/server/src/templates/requirements.ts`, `reviews.ts` (call sites)
- Modify: `packages/server/src/templates/digest.test.ts`
- Modify: `packages/server/src/templates/postgres.integration.test.ts`

**Interfaces:**
- Produces:
```ts
export type ProjectedSection = {key: string; blocks: BlockProjection[]};
export type ProjectedDocument = {sections: ProjectedSection[] | null; blocks: BlockProjection[]};
export async function projectDocument(hocuspocus, documentId, assetHashes): Promise<ProjectedDocument>;
export function manifestDigestForDocument(input: {
  templateId: string; templateVersion: string; digestVersion: number;
  sections: ProjectedSection[] | null; blocks: BlockProjection[];
  requiredByBlockId: ReadonlyMap<string, boolean>;
}): string;
```
- `projectBlocks` remains as a wrapper returning `projectDocument(...).blocks` for existing callers.

- [ ] **Step 1: Write the failing projection/digest/restore tests**

```ts
it('changes the v2 digest when a block moves between sections', () => {
  const finance = {key: 'finance', blocks: [blockA, blockB]};
  const legal = {key: 'legal', blocks: []};
  const before = manifestDigestForDocument({...base, digestVersion: 2, sections: [finance, legal]});
  const after = manifestDigestForDocument({
    ...base, digestVersion: 2,
    sections: [{...finance, blocks: [blockA]}, {...legal, blocks: [blockB]}],
  });
  expect(after).not.toBe(before);
});

it('keeps the schema-1 digest byte-identical', () => {
  expect(manifestDigestForDocument({...base, digestVersion: 1, sections: null}))
    .toBe(existingManifestDigestGolden);
});

it('restores a missing block inside its live section', async () => {
  const restored = await restoreDocumentBlock({documentId: sectionedDocId, blockId: 'missing', ...});
  expect(restored.blockId).toBe('missing');
  expect(liveSectionOf(restored.blockId)).toBe('finance');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/digest.test.ts`
Expected: FAIL because the v2 digest function is missing.

- [ ] **Step 3: Implement section-aware projection/digest/restore**

`projection.ts`: add `projectDocument` using `$walkDocumentBlocks`; for flat docs return `sections: null` and the existing flat list; for sectioned docs return ordered `sections` plus a flattened `blocks`. Keep `projectBlocks` delegating to it. Preserve the existing inline/digest projection exactly.

`digest.ts`: add `manifestDigestForDocument`. For `digestVersion === 1`, produce the existing preimage (`templateId`, `templateVersion`, `blocks`). For `2`, produce `{digestVersion:2, templateId, templateVersion, sections:[{key, blocks:[...]}]}` with the same tuple fields. Keep `manifestDigest` as the v1 wrapper; existing tests/goldens stay.

Update `requirements.ts` and `reviews.ts` to call `projectDocument`, use `manifestDigestForDocument` with `documents.digest_version`, and derive `requiredByBlockId` from the registry. For flat docs, the behavior must be identical.

`restore.ts`: find the block’s live `SectionNode` parent (or the registry section for a missing block), build the node via `buildTemplateBlockNode`, set the original block id, insert at the registry ordinal within that section, and keep the transaction/lock. If the registry has no section (schema 1), restore at root as today.

- [ ] **Step 4: Run the focused and full server tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/digest.test.ts src/templates/requirements.test.ts
TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts
npm test -w @lexical-collab/server
```
Expected: PASS; schema-1 digest goldens unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/projection.ts packages/server/src/templates/digest.ts \
  packages/server/src/templates/restore.ts packages/server/src/templates/requirements.ts \
  packages/server/src/templates/reviews.ts packages/server/src/templates/digest.test.ts \
  packages/server/src/templates/postgres.integration.test.ts
git commit -m "feat(templates): project and digest document sections"
```

---

### Task 6: Host-signed template roles, policy resolver, and collaboration gate

**Files:**
- Modify: `packages/server/src/auth-types.ts`
- Modify: `packages/server/src/auth-jwt.ts`
- Modify: `packages/server/src/auth-dev.ts`
- Create: `packages/server/src/templates/policy.ts`
- Create: `packages/server/src/templates/policy.test.ts`
- Modify: `packages/server/src/collab.ts`
- Modify: `packages/server/src/auth.test.ts`, `auth-jwt-mode.test.ts`

**Interfaces:**
- Produces:
```ts
export type TemplateRoleGrants = Record<string, string[]>;
export type AccessClaims = { /* existing */ templateRoles?: TemplateRoleGrants };
export type SectionCapability = 'read' | 'comment' | 'write' | 'review';
export type EffectiveCapabilities = Record<SectionCapability, boolean>;
export type PolicyReason = {code: string; message: string; target: 'document'|'section'|'block'|'comment'; remediation?: string};
export type PolicyObligation = {kind: 'reason_required'|'second_approver'|'notify'; message: string};
export type PolicyDecision = {allow: boolean; reasons: PolicyReason[]; obligations: PolicyObligation[]};
export type PolicyTarget =
  | {kind: 'document'}
  | {kind: 'section'; key: string}
  | {kind: 'block'; blockId: string; sectionKey: string | null; readonly: boolean; locked: boolean; lockOverrideRoles?: string[] | null};
export function effectiveCapabilities(input: {
  claims: AccessClaims; templateId: string | null; manifest: TemplateManifest | null;
  sectionKey: string | null; actorId: string; createdBy: string | null;
}): EffectiveCapabilities;
export function decideAction(input: {
  claims: AccessClaims; templateId: string | null; manifest: TemplateManifest | null;
  target: PolicyTarget; action: 'read'|'comment'|'write'|'review'|'unlock';
  actorId: string; createdBy: string | null;
}): PolicyDecision;
```

- [ ] **Step 1: Write the failing policy and claim tests**

```ts
it('adds a section edit grant to a commenter without widening other sections', () => {
  const capsFinance = effectiveCapabilities({claims: claims({role:'commenter', templateRoles:{'vendor-policy':['finance-reviewer']}}), templateId:'vendor-policy', manifest, sectionKey:'finance', actorId:'u1', createdBy:'u2'});
  const capsLegal = effectiveCapabilities({...same, sectionKey:'legal'});
  expect(capsFinance).toMatchObject({comment:true, write:true, review:true});
  expect(capsLegal).toMatchObject({comment:true, write:false, review:false});
});

it('ignores roles for another template or an unknown role key', () => {
  expect(effectiveCapabilities({claims: claims({role:'viewer', templateRoles:{other:['finance-reviewer']}}), ...}).write).toBe(false);
  expect(effectiveCapabilities({claims: claims({role:'viewer', templateRoles:{'vendor-policy':['ghost']}}), ...}).write).toBe(false);
});

it('keeps the author out of review decisions', () => {
  expect(decideAction({...base, actorId:'author', createdBy:'author', action:'review'}).allow).toBe(false);
  expect(decideAction({...base, actorId:'author', createdBy:'author', action:'review'}).reasons[0]?.code).toBe('SelfApproval');
});
```

Add JWT tests: a well-formed `templateRoles` object is preserved; a non-object, oversized array, or bad role key is `AccessTokenError`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/policy.test.ts src/auth.test.ts src/auth-jwt-mode.test.ts`
Expected: FAIL because `templateRoles` and the policy module do not exist.

- [ ] **Step 3: Implement claims and the resolver**

Add `templateRoles` to `AccessClaims`. In `auth-jwt.ts`, parse it strictly: object, ≤20 template ids (1–200 chars, no control chars), ≤32 role keys per template (slug `^[a-z][a-z0-9-]{0,63}$`), arrays of strings; malformed → `AccessTokenError`. In `auth-dev.ts`, accept `templateRoles` in `DevTokenInput` and include it in the signed payload. Update the dev-token HTTP route to pass it through.

Implement `policy.ts`:
- `baseCapabilities(role)`: viewer read; commenter read+comment; editor read+comment+write; reviewer read+comment+review; owner all.
- `templateRoleGrants`: for the document’s `templateId`, read `claims.templateRoles[templateId]`, resolve each role in `manifest.acl`, and union the capabilities for the target section. Unknown roles/versions/sections grant nothing.
- `effectiveCapabilities`: union base + grants. For `manifest === null`, base only.
- `decideAction`: default deny; `review` requires effective review and `actorId !== createdBy` (code `SelfApproval`); `write` requires effective write and, for a block, `!locked` (code `BlockLocked`); `unlock` requires effective write, `readonly`, and (base owner or role in `lockOverrideRoles` or no override list) (code `UnlockDenied`); `comment` requires effective comment. Return `{allow:true, reasons:[], obligations:[]}` or `{allow:false, reasons:[...], obligations:[]}` with stable codes and human messages. V1 has no obligations; the field is reserved for the future pipeline.

Update `collab.ts`: add `canEditAnySection(documentId, claims, locate?)` (in `policy.ts` or `collab.ts`) that loads the document’s pinned template and returns `true` if base write or any section grant has `write`; otherwise `connectionConfig.readOnly = true`. If the template is missing or unsupported, fail closed (read-only), never crash. Pass `claims` through.

- [ ] **Step 4: Run the tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/policy.test.ts src/auth.test.ts src/auth-jwt-mode.test.ts
npm test -w @lexical-collab/server
npm run typecheck -w @lexical-collab/server
```
Expected: PASS; typecheck clean.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-types.ts packages/server/src/auth-jwt.ts packages/server/src/auth-dev.ts \
  packages/server/src/templates/policy.ts packages/server/src/templates/policy.test.ts \
  packages/server/src/collab.ts packages/server/src/auth.test.ts packages/server/src/auth-jwt-mode.test.ts
git commit -m "feat(auth): resolve host-signed section roles"
```

---

### Task 7: Workflow definition seam and transition events

**Files:**
- Modify: `packages/server/src/templates/reviews.ts`
- Modify: `packages/server/src/templates/types.ts`
- Modify: `packages/server/src/templates/reviews.test.ts`
- Modify: `packages/server/src/templates/postgres.integration.test.ts`

**Interfaces:**
- Consumes: `SINGLE_REVIEW_WORKFLOW`, `resolveWorkflow` from Task 1.
- Produces:
```ts
export type StatusEvent = {
  /* existing */
  fromState?: DocumentStatus | null;
  toState?: DocumentStatus | null;
  transitionId?: string | null;
  workflowId?: string | null;
  workflowVersion?: number | null;
  guardResults?: Record<string, boolean> | null;
  decisionContext?: Record<string, unknown> | null;
};
export function assertTransition(input: {
  workflow: WorkflowDefinition; action: WorkflowAction; status: DocumentStatus;
}): {id: string; from: DocumentStatus; to: DocumentStatus};
```

- [ ] **Step 1: Write the failing workflow tests**

```ts
it('records from/to/transition/workflow and guard results on submit', async () => {
  const event = await submitDocument({...});
  expect(event).toMatchObject({
    event: 'submit', fromState: 'ready', toState: 'submitted',
    transitionId: 'submit', workflowId: 'flowdoc/single-review', workflowVersion: 1,
  });
  expect(event.guardResults).toMatchObject({manifestDigest: true, submissionMet: true});
});

it('refuses an unknown workflow definition before writing an event', async () => {
  await expect(acceptDocument({...unknownWorkflowDocument})).rejects.toMatchObject({status: 409, code: 'UnsupportedDefinition'});
  expect(await countEvents(documentId)).toBe(before);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/reviews.test.ts`
Expected: FAIL because events have no transition metadata and the unknown workflow is not checked.

- [ ] **Step 3: Implement the transition seam**

Add `assertTransition` in `workflow.ts`; it looks up the action/current status and returns `{id, from, to}` or throws `HttpError(409, ..., 'NotSubmitted'|'InvalidTransition')` preserving the existing error precedence (authorship → submitted → digest → acceptance). In `reviews.ts`, load the document’s `workflow_id`/`workflow_version`; for schema 1 use the built-in; for schema 2 require `resolveWorkflow` or throw `HttpError(409, ..., 'UnsupportedDefinition')`. Replace the ad-hoc status checks with `assertTransition` but keep the existing guard functions and error order. Extend `insertStatusEvent` to write the new columns; build `guardResults` from the checks actually evaluated and a sanitized `decisionContext` (`{templateId, templateVersion, workflowId, workflowVersion, digestVersion, actorRoles}`). Extend `toStatusEvent` and the `SELECT`s to read them.

- [ ] **Step 4: Run the focused and full server tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/reviews.test.ts
TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts src/templates/reviews-concurrency.integration.test.ts
```
Expected: PASS; existing lifecycle/refusal behavior unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/reviews.ts packages/server/src/templates/types.ts \
  packages/server/src/templates/reviews.test.ts packages/server/src/templates/postgres.integration.test.ts
git commit -m "feat(templates): record workflow transitions and guard results"
```

---

### Task 8: Lock/unlock service, route, and audit

**Files:**
- Create: `packages/server/src/templates/lock.ts`
- Create: `packages/server/src/templates/lock.test.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Modify: `packages/server/src/templates/types.ts`
- Modify: `packages/server/src/templates/routes.test.ts`
- Modify: `packages/server/src/templates/postgres.integration.test.ts`

**Interfaces:**
- Produces:
```ts
export type SetBlockLockInput = {
  documentId: string; blockId: string; locked: boolean;
  actor: Actor; claims: AccessClaims;
};
export type BlockLockResult = {
  blockId: string; locked: boolean;
  event: {action: 'unlock'|'lock'; actorId: string; actorName: string; reason: string | null; createdAt: string};
};
export async function setBlockLock(input: SetBlockLockInput): Promise<BlockLockResult>;
```

- [ ] **Step 1: Write the failing lock tests**

```ts
it('unlocks a readonly block for an override role and records the event', async () => {
  const result = await setBlockLock({...block:'standard_clause', locked:false, claims: financeReviewer});
  expect(result.locked).toBe(false);
  expect(result.event).toMatchObject({action:'unlock', actorName:'Amina'});
});

it('refuses a non-owner without the override role', async () => {
  await expect(setBlockLock({...claims: commenter, locked:false})).rejects.toMatchObject({status:403});
  expect(await lockEvents(blockId)).toHaveLength(0);
});

it('is a no-op when already unlocked', async () => {
  await setBlockLock({...locked:false});
  const second = await setBlockLock({...locked:false});
  expect(second.event).toBeUndefined();
});
```

Add route tests for `POST /api/documents/:id/blocks/:blockId/lock`: 200, 403, 404 unknown block, 409 non-readonly, 422 bad body.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/lock.test.ts src/templates/routes.test.ts`
Expected: FAIL because the service/route do not exist.

- [ ] **Step 3: Implement the service and route**

`lock.ts`: load the document/template/manifest, the live block section via `projectDocument`/`$walkDocumentBlocks`, and the registry row. Verify tracked + `readonly` (409 `NotReadonly`), resolve policy with `decideAction(action:'unlock')` (403 with the decision reasons), take the document row lock, re-read the current `locked` value, update it if changed, and insert a `document_block_lock_events` row in the same transaction. Return the result. Use the document row lock order `documents → document_blocks/lock events`.

`routes.ts`: mount `POST /api/documents/:id/blocks/:blockId/lock`, require document `read` via `requireDocumentAccess`, parse `{locked: boolean, reason?: string}` (422 otherwise), call the service with claims/actor. Extend `RequirementAction` with `unlock`/`lock` and add `readonly`, `locked`, `canUnlock` to `RequirementBlock` (the projection wiring lands in Task 10; this task can add the types and the service).

- [ ] **Step 4: Run the tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/lock.test.ts src/templates/routes.test.ts
TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/lock.ts packages/server/src/templates/lock.test.ts \
  packages/server/src/templates/routes.ts packages/server/src/templates/types.ts \
  packages/server/src/templates/routes.test.ts packages/server/src/templates/postgres.integration.test.ts
git commit -m "feat(templates): unlock read-only blocks with an audited review action"
```

---

### Task 9: Section-aware content routes and section-scoped approvals

**Files:**
- Create: `packages/server/src/templates/access.ts`
- Create: `packages/server/src/templates/access.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/templates/reviews.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Modify: `packages/server/src/comments-db.ts` (authorization inputs only)
- Modify: `packages/server/src/templates/routes.test.ts`, `reviews.test.ts`, `api-auth-http.test.ts`

**Interfaces:**
- Produces:
```ts
export type BlockCapability = 'write' | 'comment' | 'review';
export type BlockAccess = {
  claims: AccessClaims; documentId: string; blockId: string;
  sectionKey: string | null; readonly: boolean; locked: boolean;
};
export async function requireBlockAccess(
  req: Request, hocuspocus: Hocuspocus, documentId: string, blockId: string,
  capability: BlockCapability,
): Promise<BlockAccess>;
export async function requireThreadAccess(
  req: Request, hocuspocus: Hocuspocus, documentId: string, threadId: string,
  capability: BlockCapability,
): Promise<BlockAccess>;
```
- `requireBlockAccess` loads claims with `requireDocumentAccess(..., 'read')`, reads the pinned template/manifest, reads the live block section via `projectDocument`, reads `document_blocks.readonly/locked`, and calls `decideAction`. A denial is `403` with the policy message/code; a locked block is `409 BlockLocked`.

- [ ] **Step 1: Write the failing access/route tests**

```ts
it('lets a section editor update a block in their section and refuses another section', async () => {
  await expect(putBlockMarkdown({...claims: financeReviewer, blockId: budget})).resolves.toBeDefined();
  await expect(putBlockMarkdown({...claims: financeReviewer, blockId: jurisdiction})).rejects.toMatchObject({status:403});
});

it('refuses writes to a locked block even for an editor', async () => {
  await expect(putBlockMarkdown({...claims: owner, blockId: lockedClause})).rejects.toMatchObject({status:409, code:'BlockLocked'});
});

it('lets a section reviewer approve only their section and never accept the document', async () => {
  await expect(approve({...claims: financeReviewer, blockId: budget})).resolves.toBeDefined();
  await expect(approve({...claims: financeReviewer, blockId: jurisdiction})).rejects.toMatchObject({status:403});
  await expect(accept({...claims: financeReviewer})).rejects.toMatchObject({status:403});
});

it('keeps whole-document operations base-write only', async () => {
  await expect(replaceMarkdown({...claims: financeReviewer})).rejects.toMatchObject({status:403});
  await expect(restoreHistory({...claims: financeReviewer})).rejects.toMatchObject({status:403});
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/access.test.ts src/templates/routes.test.ts`
Expected: FAIL because the helper and section checks do not exist.

- [ ] **Step 3: Implement the access helper and wire the routes**

`access.ts`: implement `requireBlockAccess`/`requireThreadAccess` with the exact signature above. It may call `projectDocument` for the live section; if the block is untracked, `sectionKey` comes from the live parent and `readonly/locked` default to false. For a thread, load `comment_threads.block_id`; a document-level thread (`block_id === null`) uses a document target (base capabilities).

Wire the matrix:
- `PUT /api/documents/:id/blocks/:blockId/markdown`, `POST /api/documents/:id/blocks` when `afterBlockId` is present, `DELETE /api/documents/:id/blocks/:blockId` → `requireBlockAccess(..., 'write')`.
- `POST /api/documents/:id/comments` with `blockId` → `requireBlockAccess(..., 'comment')`.
- `POST /comments/:threadId/replies`, `PATCH /comments/:threadId`, `DELETE /comments/:threadId` → `requireThreadAccess` with `comment`, except clearing/deleting an open blocking thread requires `review` (pass that through the existing `canClearBlocking`/`canDeleteBlocking` flags).
- `POST /comments/:threadId/blocking` → `requireThreadAccess(..., 'review')`.
- `POST /api/documents/:id/blocks/:blockId/restore` → `requireBlockAccess(..., 'write')` in the route, and keep the service's ownership check.
- `POST /api/documents/:id/blocks/:blockId/approval` → change the route to `requireDocumentAccess(..., 'read')` + `recordBlockDecision` with `claims`; the service calls `decideAction(action:'review')` for the block’s live section and keeps `assertNotAuthor`.
- Whole-document routes (`PUT /documents/:id/markdown`, `POST /documents/:id/history/:versionId/restore`, translations, import/move) keep `requireDocumentAccess(..., 'write')`; a section-only actor gets 403.
- `POST /submit` keeps base write; `accept`/`return`/`reopen` keep base review.

Update `recordBlockDecision` to take `claims: AccessClaims` and use `requireBlockAccess`-equivalent resolution inside the service (or pass the resolved `sectionKey` into it from the route). Keep the document row lock and digest checks. Do not weaken self-approval.

- [ ] **Step 4: Run the focused and full server tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/access.test.ts src/templates/routes.test.ts src/templates/reviews.test.ts src/api-auth-http.test.ts
npm test -w @lexical-collab/server
npm run typecheck -w @lexical-collab/server
```
Expected: PASS; base-role behavior unchanged, schema-1 routes unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/access.ts packages/server/src/templates/access.test.ts \
  packages/server/src/api.ts packages/server/src/templates/reviews.ts \
  packages/server/src/templates/routes.ts packages/server/src/comments-db.ts \
  packages/server/src/templates/routes.test.ts packages/server/src/templates/reviews.test.ts \
  packages/server/src/api-auth-http.test.ts
git commit -m "feat(templates): enforce section capabilities on content routes"
```

---

### Task 10: Requirements projection, section status, reasons, and acceptance snapshot

**Files:**
- Modify: `packages/server/src/templates/requirements.ts`
- Modify: `packages/server/src/templates/reviews.ts` (snapshot)
- Modify: `packages/server/src/templates/checks.ts`
- Modify: `packages/server/src/templates/types.ts`
- Modify: `packages/server/src/templates/requirements.test.ts`
- Modify: `packages/server/src/templates/checks.test.ts`
- Modify: `packages/server/src/templates/postgres.integration.test.ts`
- Modify: `packages/server/src/templates/routes.ts` (claims passthrough)

**Interfaces:**
- Produces:
```ts
export type SectionStatus = 'draft' | 'in_review' | 'approved' | 'changes_requested';
export type SectionCapabilities = {read:boolean; comment:boolean; write:boolean; review:boolean};
export type RequirementSection = {
  key: string; label: LocalizedText; instructions: LocalizedText | null;
  ordinal: number; status: SectionStatus; capabilities: SectionCapabilities;
  canUnlock: boolean; requiredTotal: number; requiredMet: number;
};
export type RequirementBlock = { /* existing */ sectionKey: string | null; readonly: boolean; locked: boolean; canUnlock: boolean; };
export type RequirementComment = { /* existing */ canManageBlocking: boolean; };
export type RequirementsProjection = {
  /* existing */
  sections: RequirementSection[];
  workflow: {id:string; version:number; state: DocumentStatus} | null;
  digestVersion: number;
  reasons: PolicyReason[];
};
export type GetRequirementsInput = {documentId; hocuspocus; actor; claims: AccessClaims};
export type CheckDefinition = {kind: CheckKind; version: number};
export type CheckResult = {
  /* existing */ checkVersion: number; details?: unknown; evaluatedAt: string;
};
```

- [ ] **Step 1: Write the failing projection tests**

```ts
it('groups blocks by section and derives section status', async () => {
  const projection = await getRequirements({documentId: sectionedDocId, actor, claims: financeReviewer, hocuspocus});
  expect(projection.sections.map((s) => s.key)).toEqual(['finance', 'legal']);
  expect(projection.sections[0]).toMatchObject({status:'in_review', requiredTotal:2, requiredMet:2});
  expect(projection.blocks.find((b) => b.key === 'budget')?.sectionKey).toBe('finance');
});

it('exposes unlock rights and denial reasons per block', async () => {
  const projection = await getRequirements({...claims: commenter});
  const clause = projection.blocks.find((b) => b.key === 'standard_clause')!;
  expect(clause).toMatchObject({readonly:true, locked:true, canUnlock:false});
  expect(clause.allowedActions).not.toContain('unlock');
  expect(projection.reasons.some((r) => r.code === 'UnlockDenied')).toBe(false); // hints, not denials
});

it('includes sections, workflow, policy hash, check versions, and locks in the acceptance snapshot', async () => {
  const event = await acceptDocument({...});
  expect(event.snapshot).toMatchObject({
    workflow: {id:'flowdoc/single-review', version:1},
    sections: [{key:'finance'}],
    digestVersion: 2,
  });
  expect(event.snapshot?.locks).toEqual(expect.any(Array));
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/requirements.test.ts`
Expected: FAIL because the projection has no sections/workflow/reasons and the snapshot lacks them.

- [ ] **Step 3: Implement the projection and snapshot**

`requirements.ts`:
- Take `claims` and load the pinned manifest; compute per-section capabilities with `effectiveCapabilities`; share the same resolver as enforcement.
- Read `document_sections`, block `section_key/readonly/locked`, lock events (latest per block), and the workflow columns.
- Derive `RequirementSection.status`: `approved` when all required blocks are approved and all blocking checks pass; `changes_requested` if any required block is `changes_requested`; `in_review` if the document is `submitted` or any required block is approved; otherwise `draft`.
- Build `RequirementBlock` with `sectionKey/readonly/locked/canUnlock` and `allowedActions` using section review/write/lock decisions. Add `canManageBlocking` to comments using section review (base review for document threads).
- Add `workflow`, `digestVersion`, `reasons`. `reasons` are document-level hints/remediations; per-block denials are represented by absent actions plus a `canUnlock`/`locked` reason. Keep the author’s review hints withheld.
- Update the route to pass `claims`.

`reviews.ts`: extend `acceptanceSnapshot` with `workflow`, `digestVersion`, `policyHash` (the template `manifest_hash`), `checkVersions` (the built-in check kinds used), `sections`, and `locks`. Keep the existing fields.

`checks.ts`: replace the kind `if/else` chain with a `CHECK_REGISTRY` map of `{version: 1, evaluate}` entries for the five built-ins. `evaluateChecks` returns `checkVersion`, `details`, and `evaluatedAt` on every result. An unknown kind (possible only from a future/foreign template) returns `status: 'unknown'`, `checkVersion: 0`, and `allBlockingChecksPass` treats it as blocking. Add a unit test that an unknown kind cannot pass acceptance.

- [ ] **Step 4: Run the focused and full server tests**

Run:
```bash
npm test -w @lexical-collab/server -- src/templates/requirements.test.ts
TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts
npm test -w @lexical-collab/server
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/requirements.ts packages/server/src/templates/reviews.ts \
  packages/server/src/templates/checks.ts packages/server/src/templates/types.ts \
  packages/server/src/templates/requirements.test.ts packages/server/src/templates/checks.test.ts \
  packages/server/src/templates/postgres.integration.test.ts packages/server/src/templates/routes.ts
git commit -m "feat(templates): project section status, capabilities, and audit evidence"
```

---

### Task 11: Web data layer and requirements panel

**Files:**
- Modify: `apps/web/src/api.ts`
- Modify: `apps/web/src/templates.ts`
- Modify: `apps/web/src/templates.test.ts`
- Create: `apps/web/src/useRequirements.ts`
- Create: `packages/react/src/sections/InfoPopover.tsx`
- Modify: `packages/react/src/index.ts`
- Modify: `apps/web/src/components/RequirementsPanel.tsx`
- Modify: `apps/web/src/pages/DocumentPage.tsx`
- Modify: `apps/web/src/styles.css`

**Interfaces:**
- Produces:
```ts
export type TemplateCapability = 'read' | 'comment' | 'edit' | 'review';
export type SectionCapabilities = {read:boolean; comment:boolean; write:boolean; review:boolean};
export type PolicyReason = {code: string; message: string; target: 'document'|'section'|'block'|'comment'; remediation?: string};
export type RequirementAction = 'open'|'restore'|'approve'|'request_changes'|'mark_blocking'|'submit'|'accept'|'return'|'reopen'|'unlock'|'lock';
export type RequirementSection = {key; label; instructions; ordinal; status; capabilities; canUnlock; requiredTotal; requiredMet};
export type RequirementBlock = { /* existing */ sectionKey: string | null; readonly: boolean; locked: boolean; canUnlock: boolean; };
export function setBlockLock(id: string, blockId: string, locked: boolean, reason?: string): Promise<BlockLockResponse>;
export function useRequirements(documentId: string): {
  projection: RequirementsProjection | null; error: string | null;
  loading: boolean; refresh: () => Promise<void>;
};
```
- `RequirementsPanel` takes `{projection, loading, error, onRefresh}` instead of fetching.

- [ ] **Step 1: Write the failing web tests**

```ts
it('posts a lock with the exact body and errors on 409', async () => {
  const fetchMock = mockFetch({status: 200, body: {blockId:'b1', locked:false}});
  await setBlockLock('doc/1', 'b1', false, 'policy update');
  expect(fetchMock).toHaveBeenCalledWith('/api/documents/doc%2F1/blocks/b1/lock', expect.objectContaining({
    method: 'POST',
    body: JSON.stringify({locked: false, reason: 'policy update'}),
  }));
});

it('groups blocks under their sections and surfaces lock state', () => {
  const groups = sectionBlockGroups(projection, 'en');
  expect(groups.map((g) => g.key)).toEqual(['finance','legal']);
  expect(groups[0]!.blocks.find((b) => b.key === 'standard_clause')).toMatchObject({locked:true, canUnlock:false});
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/web -- src/templates.test.ts`
Expected: FAIL because the types and helpers do not exist.

- [ ] **Step 3: Implement the API, hook, and panel**

Update `apps/web/src/api.ts` with the new projection types (mirror the server), `setBlockLock`, and the lock response type. In `templates.ts`, add pure helpers: `sectionBlockGroups`, `sectionStatusLabel`, `lockLabel`, `canUnlock`, `policyReasonLabel`, `commentBlockingControl` using per-comment `canManageBlocking`. Add tests for each.

Create `useRequirements.ts`: fetch on document change, expose `refresh`, poll every 10s while the document is visible, refresh on `focus`, cancel on unmount, and never set state after unmount.

`DocumentPage`: call `useRequirements(doc.id)` once; pass `projection`, `loading`, `error`, `refresh` to `RequirementsPanel`; pass `sections` to `CollaborativeEditor` in the later editor task (the prop can be added in Task 12).

`RequirementsPanel`: render section headings with progress and an `InfoPopover` for section instructions; group blocks; use `InfoPopover` for block instructions instead of the paragraph; show `locked`/`readonly` badges and Unlock/Re-lock buttons when `canUnlock`; confirm unlock; show `PolicyReason` text for denied actions; refresh after every action. Keep the existing lifecycle/reason/confirm/busy behavior. Replace inline instructions with the info control; preserve `aria-live`.

`packages/react/src/sections/InfoPopover.tsx`: an accessible button (`aria-expanded`, `aria-controls`, `aria-label` includes the block/section label), a popover region, Escape to close, outside click, focus return. No hover-only behavior, no new dependency, no `dangerouslySetInnerHTML`. Export it from `packages/react/src/index.ts` and import it in the web panel (the web app already depends on `flowdoc`). The `SectionNode` header uses a plain-DOM equivalent in Task 3 because it renders outside React.

- [ ] **Step 4: Run the web tests, typecheck, and build**

Run:
```bash
npm test -w @lexical-collab/web
npm run typecheck -w @lexical-collab/web
npm run build -w @lexical-collab/web
```
Expected: PASS; build succeeds (existing chunk warning is fine).

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/templates.ts apps/web/src/templates.test.ts \
  apps/web/src/useRequirements.ts apps/web/src/components/RequirementsPanel.tsx \
  apps/web/src/pages/DocumentPage.tsx apps/web/src/styles.css \
  packages/react/src/sections/InfoPopover.tsx packages/react/src/index.ts
git commit -m "feat(web): show sections, lock controls, and instruction hints"
```

---

### Task 12: Editor section chrome, policy context, and gutter

**Files:**
- Create: `packages/react/src/sections/policy.ts`
- Create: `packages/react/src/sections/policy.test.ts`
- Create: `packages/react/src/sections/SectionPolicyPlugin.tsx`
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/BlockGutter.tsx`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/index.ts`
- Modify: `apps/web/src/pages/DocumentPage.tsx`

**Interfaces:**
- Produces:
```ts
export type SectionPolicy = {
  key: string; label: string; instructions: string | null;
  capabilities: {read:boolean; comment:boolean; write:boolean; review:boolean};
  canUnlock: boolean; requiredTotal: number; requiredMet: number;
};
export type SectionPolicyMap = Record<string, SectionPolicy>;
export type CollaborativeEditorProps = { /* existing */ sections?: SectionPolicyMap };
```
- `SectionPolicyPlugin` props: `{sections: SectionPolicyMap}`. It:
  - normalizes stray root blocks into the preceding section (or the first section);
  - blocks `CONTROLLED_TEXT_INSERTION_COMMAND`, `FORMAT_TEXT_COMMAND`, `KEY_ENTER_COMMAND`, `KEY_BACKSPACE_COMMAND`, `KEY_DELETE_COMMAND`, `CUT_COMMAND`, `PASTE_COMMAND`, and node removal when the selection touches a block whose section lacks `write` or whose live block is locked;
  - updates each section header’s summary slot (`N/M required`, locked/read-only) and `data-readonly`/`data-locked` classes from the policy map;
  - exposes the policy map to the gutter.

- [ ] **Step 1: Write the failing policy/guard tests**

```ts
it('refuses a write when the selection touches a read-only section', () => {
  expect(canMutateRange({sections: {finance: policy({write:false})}, touched: ['finance']})).toBe(false);
  expect(canMutateRange({sections: {finance: policy({write:true})}, touched: ['finance']})).toBe(true);
});

it('refuses a write when any touched block is locked', () => {
  expect(canMutateRange({sections: {finance: policy({write:true})}, touched: ['finance'], lockedBlockIds: ['b1']})).toBe(false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w flowdoc -- src/sections/policy.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the policy context, plugin, and gutter**

`policy.ts`: pure helpers `sectionForNode`, `canMutateRange`, `canEditSection`, `isBlockLocked` used by the plugin/gutter. The live section is the nearest `SectionNode` ancestor; a flat doc has `sectionKey = null` and base `readOnly` behavior.

`SectionPolicyPlugin.tsx`: register command listeners and a `RootNode` transform. For command guards, read the current selection; collect the set of section keys and block ids touched by the selection’s anchor/focus and any node being removed/inserted; if any lacks `write` or is locked, `event.preventDefault()` and return true. For Enter at the end of a section, allow normal behavior; for Backspace at the first child, the container already prevents crossing. For stray root blocks, wrap/move them into the preceding section (or the first) in a transform. On policy changes, find each section’s DOM element and set the summary slot text and the `data-readonly`/`data-locked` attributes.

`CollaborativeEditor`: accept `sections`, provide the map via a React context or prop to `SectionPolicyPlugin` and `BlockGutter`; render the plugin next to `HostAnchorPlugin`. The section header is rendered by `SectionNode`; the plugin updates its summary/status slot from the policy map.

`BlockGutter`: flatten using `$walkDocumentBlocks`; render section header rows; `insertBlockAfter` finds the target’s parent (SectionNode or root) and inserts a paragraph in that parent; `onDrop` moves the node relative to the target (which may change its parent/section) only when both source and target sections have `write` and the block is not locked; hide drag/delete for locked/read-only blocks. Add “Add block” at the end of each editable section and an `InfoPopover` control on rows whose block has instructions.

`DocumentPage`: map `projection.sections` to `SectionPolicyMap` and pass it to `CollaborativeEditor`.

- [ ] **Step 4: Run editor tests, typecheck, and build**

Run:
```bash
npm test -w flowdoc
npm run typecheck -w flowdoc
npm run typecheck -w @lexical-collab/web
npm run build
```
Expected: PASS; page renders sections with the policy map.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/sections/policy.ts packages/react/src/sections/policy.test.ts \
  packages/react/src/sections/SectionPolicyPlugin.tsx packages/react/src/types.ts \
  packages/react/src/CollaborativeEditor.tsx packages/react/src/BlockGutter.tsx \
  packages/react/src/editor.css packages/react/src/index.ts apps/web/src/pages/DocumentPage.tsx
git commit -m "feat(editor): enforce section policy and section-aware block controls"
```

---

### Task 13: MCP tools, OpenAPI, and docs

**Files:**
- Modify: `packages/mcp/src/api.ts`
- Modify: `packages/mcp/src/server.ts`
- Modify: `packages/mcp/src/mcp-docs.test.ts`
- Modify: `docs/openapi.json`
- Modify: `docs/API.md`
- Regenerate: `docs/mcp-tools.json`
- Modify: `README.md` (tool count/roles), if the docs check requires it.

**Interfaces:**
- Produces:
```ts
// packages/mcp/src/api.ts
async setBlockLock(documentId: string, blockId: string, locked: boolean, reason?: string): Promise<BlockLockResponse>;
```
- MCP tool `set_block_lock` with `{documentId, blockId, locked, reason?}`.
- `get_requirements` output includes `sections`, per-section capabilities, `readonly`/`locked`/`canUnlock`, `workflow`, `digestVersion`, and reasons.

- [ ] **Step 1: Write the failing MCP/docs tests**

In `mcp-docs.test.ts`, assert the manifest contains `set_block_lock` with the exact schema and that `get_requirements` output renders a section heading, a locked block, and an unlock hint. Add a client test with a mocked HTTP layer asserting `POST /api/documents/:id/blocks/:blockId/lock` and the body.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/mcp`
Expected: FAIL because the tool/client method is missing.

- [ ] **Step 3: Implement the client, tool, and docs**

Add the client method (thin HTTP, same bearer/actor headers as the other review calls), the tool schema/handler, and the section-aware formatting in `formatRequirements`. Add the OpenAPI path/schema for the lock route, the section/lock fields, and the workflow/digest fields. Update `docs/API.md` and `README.md` roles/tool counts. Run `npm run docs:mcp` to regenerate `docs/mcp-tools.json`.

- [ ] **Step 4: Run the MCP and docs checks**

Run:
```bash
npm test -w @lexical-collab/mcp
npm run docs:mcp:check
npm run typecheck -w @lexical-collab/mcp
```
Expected: PASS; docs drift clean.

- [ ] **Step 5: Commit**

```bash
git add packages/mcp/src/api.ts packages/mcp/src/server.ts packages/mcp/src/mcp-docs.test.ts \
  docs/openapi.json docs/API.md docs/mcp-tools.json README.md
git commit -m "feat(mcp): expose block locks and section-aware requirements"
```

---

### Task 14: Real-Postgres end-to-end, CI gate, and fixtures

**Files:**
- Modify: `packages/server/src/templates/postgres.integration.test.ts`
- Modify: `packages/server/src/templates/reviews-concurrency.integration.test.ts`
- Modify: `scripts/ci.mjs` or `mise.toml` (add `templates:validate`)
- Maybe modify: `templates/vendor-policy/1.0.0.yaml`

**Interfaces:**
- Consumes: all previous tasks.
- Produces: a real-Postgres suite and a CI gate step.

- [ ] **Step 1: Write the failing end-to-end test**

```ts
it('runs the schema-2 lifecycle end to end', async () => {
  const template = await publishYamlFixture();
  const doc = await createFromTemplate(template, {title: 'Vendor policy'});
  await fillBlocks(doc.id, {scope:'…', budgetRows:3, jurisdiction:'…'});
  const finance = claimsFor(doc.id, 'commenter', ['finance-reviewer']);
  const legal = claimsFor(doc.id, 'commenter', ['legal-person']);
  await submitDocument({...actor: author, expectedManifestDigest: digest(doc.id)});
  await approveBlock({...claims: finance, blockId: 'scope'});
  await approveBlock({...claims: finance, blockId: 'budget'});
  await approveBlock({...claims: legal, blockId: 'jurisdiction'});
  await approveBlock({...claims: legal, blockId: 'obligations'});
  const event = await acceptDocument({...claims: owner, expectedManifestDigest: digest(doc.id)});
  expect(event.toState).toBe('accepted');
  expect(event.snapshot).toMatchObject({digestVersion:2, workflow:{id:'flowdoc/single-review', version:1}});
});

it('stales an approval when a block moves between sections', async () => {
  await approveBlock({...claims: finance, blockId: 'budget'});
  await moveBlockToSection(doc.id, 'budget', 'legal');
  const projection = await getRequirements({...claims: finance});
  expect(projection.blocks.find((b) => b.key === 'budget')?.status).toBe('stale');
});

it('refuses a section editor on another section and on whole-document restore', async () => { ... });

it('applies and rolls back migration 0011 twice', async () => { ... });
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts`
Expected: FAIL on the first missing helper/behavior.

- [ ] **Step 3: Implement the fixtures/helpers and CI step**

Add the schema-2 YAML fixture and the test helpers that fill blocks through the headless editor/API, mint dev tokens with `templateRoles`, move a block between sections through the headless editor, and read the requirements projection. Add `templates:validate` to the CI gate (`scripts/ci.mjs` or the `mise` task list) so a malformed template fails CI before publish.

- [ ] **Step 4: Run the full gate**

Run:
```bash
TEST_DATABASE_URL=... npm test -w @lexical-collab/server
npm test -w @lexical-collab/web
npm test -w @lexical-collab/mcp
npm run typecheck
npm run build
npm run docs:mcp:check
npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
```
Expected: all PASS; the integration suite runs twice with zero leaked rows; schema-1 goldens unchanged.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/postgres.integration.test.ts \
  packages/server/src/templates/reviews-concurrency.integration.test.ts \
  scripts/ci.mjs mise.toml templates/vendor-policy/1.0.0.yaml
git commit -m "test(templates): cover the schema-2 lifecycle on real Postgres"
```

---

## Self-Review

- **Spec coverage:** Manifest/schema 2 (Task 1), YAML/CI (Task 2), persistence (Task 3), SectionNode/traversal (Task 4), projection/digest/restore (Task 5), roles/policy/collab (Task 6), workflow seam (Task 7), locks (Task 8), route matrix/section review (Task 9), requirements/snapshot (Task 10), web panel (Task 11), editor/gutter/guards (Task 12), MCP/docs (Task 13), real-PG/gate (Task 14). The future-facing seams (workflow definition, policy decisions, check registry shape, audit replay, section status) are represented by Tasks 1, 6, 7, and 10; external checks/deny rules/ABAC are explicitly out of v1.
- **Type consistency:** `TemplateCapability` (manifest) vs `SectionCapability` (server policy) vs web `TemplateCapability`; `edit` maps to `write` in one place (`policy.ts`). `ProjectedSection.sections` is `null` for schema 1. `manifestDigestForDocument` takes `digestVersion`, never infers it. `SectionPolicy` uses `capabilities.write`, matching the server.
- **Review Focus tests:** each line has an owning task (1/5/10/14, 9, 8/9/12, 1/7/14, 5/10/14).
- **Proportion:** tasks carry signatures, exact tests, and verification commands; no task transcribes an implementation body.
