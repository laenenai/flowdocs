# FlowDoc Templates v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship bucket-scoped, versioned templates that seed required blocks, a deterministic requirements checklist, and a single-reviewer submit-first approval flow with an auditable acceptance snapshot.

**Architecture:** Templates are immutable server-owned manifests in Postgres. Instantiation builds the initial Yjs state with the existing headless editor and copies requiredness/instructions into `document_blocks`. Content stays in Yjs; authority (sign-offs, events, blocking comments, acceptance) stays in Postgres. A canonical projection feeds a SHA-256 digest per block and per document, so approvals and acceptance can be proven against exactly what was reviewed.

**Tech Stack:** TypeScript (ESM, `.js` import suffixes), Express, Postgres (`pg`), Lexical + `@lexical/extension` `BlockIdExtension`, Yjs/Hocuspocus, Vitest, React/Vite.

**Spec:** `docs/superpowers/specs/2026-12-06-flowdoc-templates-v1-design.md`

## Global Constraints

- No new runtime dependencies.
- All SQL parameterized; no runtime DDL outside `migrations/`.
- Migrations `0007_templates`, `0008_document_workflow`, and `0009_comment_blocking_events`, each with a `.down.sql`; idempotent; `migrations.test.ts` expects nine.
- Never trust a client-supplied status, digest, or actor. Recompute digests server-side; store the computed value.
- Every document-scoped route calls `requireDocumentAccess`; out-of-scope returns 404, not 403.
- Template scope is `bucket` or `deployment`; create rejects a template that is neither the document's bucket nor deployment scope.
- A reviewer may not approve a document they created (`documents.created_by`), even with `owner`.
- Comments are advisory unless a reviewer marks them blocking; only `review` may set/clear the flag.
- Instructions and labels are rendered as text, never HTML.
- Web: labelled controls, keyboard-operable, `aria-live` for status changes, no modal library, no `dangerouslySetInnerHTML`.
- Typecheck, full tests, and `node scripts/ci.mjs` must pass before merge.

## Review Focus

These are the failure modes most likely to bite a real submitter or reviewer. Each has a test in the owning task.

1. **Self-approval / capability bypass** — the creator (or an owner without `review`) must be refused; a forged `reviewer` body field must not help. (Task 7)
2. **Approve-then-edit race** — approving with a stale `expectedDigest` must return 409 and must not store the approval. (Task 7)
3. **Cross-bucket template use** — a token for bucket A must not create from or read a bucket-B template. (Tasks 3, 4)
4. **Hidden extra content** — blocks added in the editor after approval must appear in the checklist and change the manifest digest; acceptance must not ignore them. (Tasks 5, 6)
5. **Silent re-acceptance** — resolving a post-acceptance blocking comment must not restore `accepted` without a new reviewer accept. (Task 8)

---

## File Structure

Create:

- `migrations/0007_templates.sql`, `.down.sql`
- `migrations/0008_document_workflow.sql`, `.down.sql`
- `packages/server/src/templates/types.ts` — manifest and projection types
- `packages/server/src/templates/validate.ts` — parse/validate/hash manifests
- `packages/server/src/templates/db.ts` — registry queries and publish
- `packages/server/src/templates/instantiate.ts` — seed state, block rows, restore
- `packages/server/src/templates/projection.ts` — canonical live-block projection
- `packages/server/src/templates/digest.ts` — block and manifest digests
- `packages/server/src/templates/checks.ts` — deterministic checks
- `packages/server/src/templates/requirements.ts` — checklist and status derivation
- `packages/server/src/templates/reviews.ts` — sign-offs and status events
- `packages/server/src/templates/routes.ts` — HTTP surface
- `packages/server/src/templates/*.test.ts` — unit tests
- `packages/server/src/templates/postgres.integration.test.ts` — real-DB flow
- `scripts/flowdoc-template-publish.mjs` — publish a validated JSON manifest
- `apps/web/src/templates.ts` — web types and pure helpers
- `apps/web/src/components/RequirementsPanel.tsx` — checklist UI
- `apps/web/src/pages/TemplatesPage.tsx` — gallery and preview
- Tests next to each

Modify:

- `packages/server/src/migrations.test.ts`
- `packages/server/src/auth-types.ts`, `auth.ts`, `auth.test.ts`
- `packages/server/src/api.ts` — mount template routes; create-from-template body
- `packages/server/src/comments-types.ts`, `comments-db.ts`, `api.ts` comment creation
- `packages/server/src/docs.ts` — template-aware document insert
- `packages/server/src/openapi*` / `scripts/` — docs generation as existing
- `packages/mcp/src/tool-manifest.ts`, `api.ts`, tests
- `apps/web/src/api.ts`, `App.tsx`, `pages/DocumentsPage.tsx`, `pages/DocumentPage.tsx`, `styles.css`
- `docs/runbooks/flowdoc-import-export.md` (template publish/ops note)

---

## Task 1: Schema and migrations

**Files:**
- Create: `migrations/0007_templates.sql`, `migrations/0007_templates.down.sql`
- Create: `migrations/0008_document_workflow.sql`, `migrations/0008_document_workflow.down.sql`
- Modify: `packages/server/src/migrations.test.ts`

**Interfaces:**
- Produces tables/columns consumed by Tasks 2–8.

- [ ] **Step 1: Write the failing migration test update**

In `migrations.test.ts`, extend the apply list to `0007_templates.sql`, `0008_document_workflow.sql`, and `0009_comment_blocking_events.sql`, change both `toHaveLength(6)` to `9`, and add `0009`, then `0008`, then `0007` to the rollback and pending lists. Add:

```ts
it('creates the template and workflow tables', async () => {
  const harness = await createSchema();
  try {
    await runMigrations(options(harness));
    const tables = await harness.client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 ORDER BY table_name`,
      [harness.schema],
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining([
        'templates', 'document_blocks', 'document_block_signoffs',
        'document_status_events',
      ]),
    );
    const cols = await harness.client.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'comment_threads'`,
      [harness.schema],
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(
      expect.arrayContaining(['block_id', 'blocking']),
    );
  } finally {
    await dropSchema(harness);
  }
});
```

- [ ] **Step 2: Run it to verify failure**

Run: `npm test -w @lexical-collab/server -- src/migrations.test.ts`
Expected: fails because the migration files are missing / counts differ.

- [ ] **Step 3: Write `0007_templates.sql`**

```sql
CREATE TABLE IF NOT EXISTS templates (
  template_id   text NOT NULL,
  version       text NOT NULL,
  scope         text NOT NULL CHECK (scope IN ('bucket', 'deployment')),
  bucket        text REFERENCES buckets(name) ON DELETE CASCADE,
  status        text NOT NULL CHECK (status IN ('draft', 'published', 'deprecated')),
  label         jsonb NOT NULL,
  manifest      jsonb NOT NULL,
  manifest_hash text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (template_id, version),
  CHECK ((scope = 'bucket' AND bucket IS NOT NULL)
      OR (scope = 'deployment' AND bucket IS NULL))
);

CREATE INDEX IF NOT EXISTS templates_scope_idx
  ON templates (bucket, status, published_at DESC);
```

`0007_templates.down.sql`:

```sql
DROP TABLE IF EXISTS templates;
```

- [ ] **Step 4: Write `0008_document_workflow.sql` and down**

```sql
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS template_id text,
  ADD COLUMN IF NOT EXISTS template_version text,
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS created_by_name text;

CREATE TABLE IF NOT EXISTS document_blocks (
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id     text NOT NULL,
  position_key text NOT NULL,
  block_type   text NOT NULL,
  ordinal      integer NOT NULL,
  required     boolean NOT NULL,
  label        jsonb NOT NULL,
  instructions jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, block_id),
  UNIQUE (document_id, position_key)
);

CREATE TABLE IF NOT EXISTS document_block_signoffs (
  id               text PRIMARY KEY,
  document_id      text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id         text NOT NULL,
  stage            text NOT NULL DEFAULT 'approval',
  decision         text NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  reviewer_id      text NOT NULL,
  reviewer_name    text NOT NULL,
  content_digest   text NOT NULL,
  template_version text NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_block_signoffs_latest_idx
  ON document_block_signoffs (document_id, block_id, stage, created_at DESC);

CREATE TABLE IF NOT EXISTS document_status_events (
  id              text PRIMARY KEY,
  document_id     text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event           text NOT NULL CHECK (event IN ('submit', 'accept', 'return', 'reopen')),
  actor_id        text NOT NULL,
  actor_name      text NOT NULL,
  reason          text,
  manifest_digest text NOT NULL,
  snapshot        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_status_events_latest_idx
  ON document_status_events (document_id, created_at DESC);

ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS block_id text,
  ADD COLUMN IF NOT EXISTS blocking boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocking_marked_by text,
  ADD COLUMN IF NOT EXISTS blocking_marked_at timestamptz;

CREATE INDEX IF NOT EXISTS comment_threads_blocking_idx
  ON comment_threads (document_id, blocking, resolved);
```

Down drops the three tables and the four comment columns.

- [ ] **Step 5: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/migrations.test.ts`
Expected: pass with a disposable `TEST_DATABASE_URL`; skip cleanly without.
Commit: `feat(templates): add template and workflow schema`.

---

## Task 2: Manifest types and validator

**Files:**
- Create: `packages/server/src/templates/types.ts`
- Create: `packages/server/src/templates/validate.ts`
- Test: `packages/server/src/templates/validate.test.ts`

**Interfaces:**
- Produces `parseTemplateManifest(input: unknown): TemplateManifest`, `templateManifestHash(manifest): string`, and the types in `types.ts`.

- [ ] **Step 1: Write failing tests**

Cover: a minimal valid manifest; duplicate block keys; unknown block type; missing instructions on a required block; check on an unknown block; check on an optional block; unsupported `approval.mode`; non-SemVer version; oversized manifest; localized string accepted.

```ts
expect(() => parseTemplateManifest({...valid, blocks: [block, block]}))
  .toThrow(/duplicate block key/i);
expect(parseTemplateManifest(valid).checks[0].severity).toBe('blocking');
```

- [ ] **Step 2: Run to verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/validate.test.ts`

- [ ] **Step 3: Implement types**

Use the exact shapes from the spec. `LocalizedText = string | {en?: string; ar?: string}`. `TemplateManifest` requires `schema: 1`, `id`, `version`, `label`, `approval: {mode: 'single'; role: 'reviewer'}`, `blocks`, `checks`.

- [ ] **Step 4: Implement the validator**

Rules: 1–64 blocks; 0–64 checks; unique `id`/`key`; supported types; required blocks need instructions; checks target required blocks; SemVer `/^\d+\.\d+\.\d+$/`; `defaultLocale` defaults `en`; reject unknown fields with a path-qualified `TemplateValidationError`.

- [ ] **Step 5: Implement the hash**

`templateManifestHash` = SHA-256 of canonical JSON (recursively sorted keys, NFC strings). Test that key order does not change the hash.

- [ ] **Step 6: Run tests, typecheck, commit**

`feat(templates): validate template manifests`

---

## Task 3: Registry, publish script, and template reads

**Files:**
- Create: `packages/server/src/templates/db.ts`
- Create: `scripts/flowdoc-template-publish.mjs`
- Create: `packages/server/src/templates/routes.ts`
- Modify: `packages/server/src/api.ts` (mount), `package.json` script if needed
- Test: `packages/server/src/templates/db.test.ts`, `routes.test.ts`

**Interfaces:**
- `publishTemplate({manifest, scope, bucket, createdBy}): Promise<TemplateRecord>`
- `getTemplate(templateId, version, {bucket}): Promise<TemplateRecord | null>`
- `listTemplates({bucket}): Promise<TemplateRecord[]>`
- `latestPublishedVersion(templateId, {bucket}): Promise<string | null>`
- `mountTemplateRoutes(app, hocuspocus, history): void`
- Routes: `GET /api/templates`, `GET /api/templates/:id/versions/:version`

- [ ] **Step 1: Write failing registry tests**

Assertions: publishing inserts a published row with the hash; republishing the same `(id, version)` with a different hash is rejected; `getTemplate` returns deployment and matching-bucket rows but not another bucket's; `latestPublishedVersion` picks the highest SemVer, not the newest `published_at`; deprecated versions are excluded from latest.

- [ ] **Step 2: Implement `db.ts` with parameterized SQL**

`publishTemplate` uses `INSERT ... ON CONFLICT (template_id, version) DO NOTHING RETURNING *`; if no row, compare the stored hash and throw `TemplateVersionExists` on mismatch.

- [ ] **Step 3: Write failing route tests**

With mocked auth/db: bucket token sees its bucket + deployment; another bucket’s template returns 404; unauthenticated returns 401; a doc-narrowed token cannot list.

- [ ] **Step 4: Implement routes and mount**

Use `resolveScopeAccess(req)`. `GET /api/templates/:id/versions/:version` returns `{templateId, version, scope, label, manifest}`; never leak another bucket.

- [ ] **Step 5: Publish script**

`node scripts/flowdoc-template-publish.mjs <file.json> --scope bucket --bucket <name>` or `--scope deployment`. Reads `DATABASE_URL`, validates, publishes, prints `template_id version scope`. Non-zero on error. Never reads secrets from argv.

- [ ] **Step 6: Run tests and commit**

`feat(templates): publish and read bucket-scoped templates`

---

## Task 4: Create from template

**Files:**
- Create: `packages/server/src/templates/instantiate.ts`
- Modify: `packages/server/src/docs.ts`, `packages/server/src/api.ts`
- Test: `packages/server/src/templates/instantiate.test.ts`, `docs-http.test.ts`

**Interfaces:**
- `buildTemplateState(manifest, locale?): {state: Uint8Array; blocks: TemplateBlockInstance[]}`
- `createDocumentFromTemplate({id, bucket, key, title, template, blocks, createdBy, createdByName}): Promise<Document>`
- `POST /api/documents` body adds `templateId`, `templateVersion?`, `locale?`, `author?` (service token only).

- [ ] **Step 1: Write failing builder tests**

Seed a manifest with a heading, paragraph, list, and table. Assert the state reads back the same types/order/text, every block has a unique id, and `blocks[i].positionKey` matches the manifest key. Assert localized headings use the requested locale and fall back to `defaultLocale`.

- [ ] **Step 2: Implement `buildTemplateState`**

Use `createHeadlessEditor()` + `bindHeadlessDocument()` like `createInitialState`. Create nodes with `$createHeadingNode`, `$createParagraphNode`, `$createListNode`, `$createTableNodeWithDimensions`/table nodes. Read ids with `$getBlockId`. Return `Y.encodeStateAsUpdate(doc)`.

- [ ] **Step 3: Write failing create tests**

Assertions: document + block rows are inserted together; `template_id/version/created_by` are set; a bucket-B template cannot create in bucket A (404); a service-token create without `author` is 422; a failed block insert leaves no document row.

- [ ] **Step 4: Implement the transactional create**

Add `createDocumentFromTemplate` in `docs.ts` using a single client/transaction. Keep `createDocumentRecord` unchanged for the empty path. In `createScopedDocument`, branch on `templateId`, resolve the template with the bucket scope, and call it.

- [ ] **Step 5: Run tests and commit**

`feat(templates): create documents from templates`

---

## Task 5: Canonical projection and digests

**Files:**
- Create: `packages/server/src/templates/projection.ts`
- Create: `packages/server/src/templates/digest.ts`
- Test: `packages/server/src/templates/digest.test.ts`

**Interfaces:**
- `projectBlocks(hocuspocus, documentId, assetHashes): Promise<BlockProjection[]>`
- `blockDigest(projection): string`
- `manifestDigest(templateId, templateVersion, blocks): string`

- [ ] **Step 1: Write failing digest tests**

Assert: adding a comment mark does not change the digest; changing text, heading level, bold/italic, table cell text, asset id/sha, or anchor `ref`/`label` does; key order in the projection does not matter; two identical documents produce the same digest.

- [ ] **Step 2: Implement the projection**

Read the live doc with `editor.read`. For each root block, export a normalized object: `{blockId, type, attrs, text, format, table, assets, anchors}`. Drop `markIds`, `$` state except the block id, node keys, and selection. Include image `assetId` + the supplied `sha256`. Include host-anchor `anchorType/ref/label/display` and optional `pinnedVersion`.

- [ ] **Step 3: Implement canonical JSON + SHA-256**

Sort object keys recursively, NFC strings, LF line endings. `manifestDigest` hashes `templateId`, `templateVersion`, and ordered `[blockId, type, required, digest]`.

- [ ] **Step 4: Run tests and commit**

`feat(templates): hash reviewable block content`

---

## Task 6: Checks and requirements projection

**Files:**
- Create: `packages/server/src/templates/checks.ts`
- Create: `packages/server/src/templates/requirements.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Test: `checks.test.ts`, `requirements.test.ts`, `routes.test.ts`

**Interfaces:**
- `evaluateChecks(manifest, blocks, projections): CheckResult[]`
- `getRequirements({documentId, hocuspocus, actor}): Promise<RequirementsProjection>`
- `deriveDocumentStatus(input): DocumentStatus`
- `GET /api/documents/:id/requirements`

- [ ] **Step 1: Write failing check tests**

Each kind: `block_present`, `block_filled`, `block_min_words`, `table_min_rows`, `table_required_cells`. Include missing block, empty table, short text, and a pass case. Assert advisory checks do not affect `submissionMet`.

- [ ] **Step 2: Implement checks**

Pure functions over the projection. Word count splits on Unicode whitespace. Table body rows exclude the header. Required cells are matched by header label, case-sensitive.

- [ ] **Step 3: Write failing requirements tests**

Assertions: `requiredMet` is present+filled, not approved; `requiredApproved` counts current sign-offs; untracked blocks appear in `blocks` with `required:false, tracked:false` and change `manifestDigest`; a blocking open comment makes `submissionMet` false; status is `ready` before submit and `submitted` after; a digest change after submit falls back to `draft`.

- [ ] **Step 4: Implement the projection and status derivation**

Follow the spec precedence. Include `manifestDigest`, per-block `digest`, `tracked`, `present`, `status`, `submissionMet`, `requiredApproved`, and `allowedActions` for the actor. Return 404 for out-of-scope documents via `requireDocumentAccess`.

- [ ] **Step 5: Run tests and commit**

`feat(templates): derive requirements and document status`

---

## Task 7: Reviewer capability, sign-offs, and lifecycle

**Files:**
- Modify: `packages/server/src/auth-types.ts`, `auth.ts`, `auth.test.ts`
- Create: `packages/server/src/templates/reviews.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Test: `reviews.test.ts`, `auth.test.ts`, `routes.test.ts`

**Interfaces:**
- `recordBlockDecision({documentId, blockId, decision, expectedDigest, actor, reason?}): Promise<Signoff>`
- `submitDocument({documentId, expectedManifestDigest, actor}): Promise<StatusEvent>`
- `acceptDocument({documentId, expectedManifestDigest, actor, reason?}): Promise<StatusEvent>`
- `returnDocument({documentId, expectedManifestDigest, actor, reason}): Promise<StatusEvent>`
- `reopenDocument({documentId, actor, reason}): Promise<StatusEvent>`
- Routes: approval, submit, accept, return, reopen.

- [ ] **Step 1: Write failing auth tests**

`reviewer` is a document role with `read|comment|review`; `owner` gains `review`; `editor` does not. A forged body `role` is ignored.

- [ ] **Step 2: Implement auth changes**

Update `DOCUMENT_ROLES`, `Capability`, `CAPABILITIES`, and `isDocumentRole`. Keep dev wildcard owner and add `review`.

- [ ] **Step 3: Write failing review tests**

Assertions: approval after submit succeeds; approval before submit returns 409 `NotSubmitted`; creator returns 403 `SelfApproval`; stale `expectedDigest` returns 409 `BlockChanged` and writes no row; accept requires every required block approved; accept stores a snapshot with template version, block digests, sign-offs, open blocking threads; return requires a reason; `reopen` is sticky.

- [ ] **Step 4: Implement reviews**

Load the document, registry, projection, latest sign-offs, events, and comments in one service. Use transactions for accept. Compute digests server-side. Record events with the computed manifest digest.

- [ ] **Step 5: Implement routes**

Use `requireDocumentAccess(..., 'review')` for review actions and `'write'` for submit. Map domain errors to 409/403/422 with stable codes.

- [ ] **Step 6: Run tests and commit**

`feat(templates): add reviewer sign-offs and submit-first lifecycle`

---

## Task 8: Comment block association and blocking

**Files:**
- Modify: `packages/server/src/comments-types.ts`, `comments-db.ts`, `api.ts`
- Modify: `packages/server/src/templates/reviews.ts` (post-accept reopen), `routes.ts`
- Test: `comments-db.test.ts`, `routes.test.ts`, `requirements.test.ts`

**Interfaces:**
- `blockId?: string` on comment creation; stored in `comment_threads.block_id`.
- `setCommentBlocking({documentId, threadId, blocking, actor, reason?}): Promise<Thread>`
- `POST /api/documents/:id/comments/:threadId/blocking`

- [ ] **Step 1: Write failing tests**

Assertions: creating a comment with a live block id stores it; an unknown block id is 422; only `review` can set/clear `blocking`; marking blocking while submitted drops the status out of `submitted`; marking blocking after acceptance records a `reopen` event; resolving the thread does not restore `accepted`; a non-blocking comment does not affect readiness.

- [ ] **Step 2: Implement storage and route**

Parameterize the insert/update; audit actor/time. Validate `blockId` against `listBlocks`. Marking blocking after acceptance calls `reopenDocument` in the same transaction.

- [ ] **Step 3: Run tests and commit**

`feat(templates): let reviewers mark comments blocking`

---

## Task 9: Web template gallery and create-from-template

**Files:**
- Create: `apps/web/src/templates.ts`, `apps/web/src/pages/TemplatesPage.tsx`
- Modify: `apps/web/src/api.ts`, `apps/web/src/App.tsx`, `apps/web/src/pages/DocumentsPage.tsx`, `apps/web/src/styles.css`
- Test: `apps/web/src/templates.test.ts`, `apps/web/src/api.test.ts` (or extend `flowdoc.test.ts` pattern)

**Interfaces:**
- `listTemplates(): Promise<TemplateSummary[]>`
- `createDocumentFromTemplate({title, key?, templateId, templateVersion, locale?}): Promise<Document>`
- Route `/templates` and a “New from template” entry on the documents page.

- [ ] **Step 1: Write failing API/helper tests**

Assert exact URLs, auth header, error mapping (403/404/422), and that the create body carries the pinned version.

- [ ] **Step 2: Implement API and page**

Gallery cards show label, version, scope, required block count. A preview lists required/optional blocks and instructions. Create navigates to the new document. Empty/loading/error states; labelled controls; keyboard focus.

- [ ] **Step 3: Run web tests/typecheck/build, commit**

`feat(web): add template gallery and create from template`

---

## Task 10: Web requirements panel and review actions

**Files:**
- Create: `apps/web/src/components/RequirementsPanel.tsx`
- Modify: `apps/web/src/pages/DocumentPage.tsx`, `apps/web/src/api.ts`, `apps/web/src/styles.css`
- Test: `apps/web/src/components/RequirementsPanel.test.tsx` if a component harness exists; otherwise pure-helper tests in `templates.test.ts`.

**Interfaces:**
- `getRequirements(id): Promise<RequirementsProjection>`
- `approveBlock(id, blockId, expectedDigest, decision, reason?)`
- `submitDocument(id, expectedManifestDigest)`
- `acceptDocument`, `returnDocument`, `reopenDocument`
- `setCommentBlocking(id, threadId, blocking)`

- [ ] **Step 1: Write failing helper tests**

Assert status labels, progress values, action visibility per role, and that stale digests surface “this changed since it was approved”.

- [ ] **Step 2: Implement the panel**

A right-side panel: status pill, submission progress, per-block rows with instructions and deep links, check rows, blocking comments, and the primary action. `aria-live="polite"` on the status. Confirm return with a required reason. Disable actions while busy; show server errors verbatim.

- [ ] **Step 3: Run web tests/typecheck/build, commit**

`feat(web): add the requirements and review panel`

---

## Task 11: MCP tools and API docs

**Files:**
- Modify: `packages/mcp/src/tool-manifest.ts`, `packages/mcp/src/api.ts`, `packages/mcp/src/index.ts`
- Modify: OpenAPI docs source/generator as the repo uses
- Test: `packages/mcp/src/mcp-docs.test.ts`, `packages/server/src/openapi.test.ts`

**Interfaces:**
- MCP tools: `list_templates`, `get_template`, `create_document_from_template`, `get_requirements`, `approve_block`, `submit_document`, `accept_document`, `return_document`, `reopen_document`, `set_comment_blocking`.

- [ ] **Step 1: Write failing manifest/docs tests**

Assert each tool exists, has a description and input schema, and the OpenAPI paths exist.

- [ ] **Step 2: Implement thin HTTP clients**

No new authority: all calls use the same bearer token and endpoints.

- [ ] **Step 3: Run tests and commit**

`feat(mcp): expose template and review tools`

---

## Task 12: Real-DB flow, security regression, and CI

**Files:**
- Create: `packages/server/src/templates/postgres.integration.test.ts`
- Modify: `scripts/ci.mjs` only if a template smoke is added
- Test: the new integration file, full suite

- [ ] **Step 1: Write the failing integration test**

Cover: publish → create from template → block ids/digests → submit → approve → accept; stale digest 409; cross-bucket 404; blocking comment after accept → reopened; resolving stays reopened; author self-approval 403; two concurrent approvals produce one current decision; migration/rollback.

- [ ] **Step 2: Run with a disposable `TEST_DATABASE_URL`**

`npm test -w @lexical-collab/server -- src/templates/postgres.integration.test.ts`
Expected: pass twice with zero leaked rows; skip cleanly without a DB.

- [ ] **Step 3: Run the whole gate**

`npm run typecheck`, `npm test`, `node scripts/ci.mjs`.
Expected: all pass; nine migrations applied and idempotent.

- [ ] **Step 4: Commit**

`test(templates): cover the template lifecycle end to end`

---

## Self-Review Notes

- Spec coverage: template registry/scope (Tasks 1–3), instantiation/instructions (Task 4), digest/comment/anchors (Task 5), checklist/status (Task 6), single reviewer/lifecycle (Task 7), blocking comments/reopen (Task 8), UX (Tasks 9–10), MCP/API (Task 11), security/real DB (Task 12).
- Decisions left to the implementer: exact CSS, table-cell seeding helper, and whether Task 10 uses a component test harness (the repo currently has none; pure helpers are acceptable).
- Known deferred: template upgrades, authoring UI, `.flowdoc` workflow metadata, per-block authorship, external checks/skills.
