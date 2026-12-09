# Inline Section-Title Editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let anyone with content-write access edit a section title inline, while structural tree operations remain owner-only and live section editors do not remount for a label-only change.

**Architecture:** Add a content-document-scoped `PATCH /api/documents/:id/section-title` route. It authorizes `write` on the section content document, then reuses the tree authoring transaction with a section-editor authority that rechecks `edit` after the tree row lock. The mutation bumps `treeVersion`, writes history, emits `tree.node.renamed` with `labelOnly: true`, invalidates acceptance, and skips content-room invalidation. The client adds an inline title control and keys live editors on a structural revision so `labelOnly` events update the heading without remounting.

**Tech Stack:** TypeScript, Express, PostgreSQL, Yjs/Hocuspocus-adjacent tree events, React, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-09-section-title-editing-design.md`

## Global Constraints

- The title edit permission is `write` on the section content document, which maps to the tree `edit` capability. Structural rename/move/add/remove remain unbound-tree-owner-only.
- `document_nodes.label` is non-empty, NFC-normalized, control-character-free, and at most 256 UTF-8 bytes.
- The title route requires `If-Match: "tree-<n>"`; a missing header is 428 and a stale version is 409 with no write.
- A title edit bumps `treeVersion`, writes a history snapshot, emits `tree.node.renamed` with `labelOnly: true`, and invalidates section/tree acceptance because the label is part of the section digest.
- A title edit does **not** close content rooms. Owner rename keeps its current room-invalidation behavior.
- The client must not remount a live section editor for a `tree.node.renamed` event with `labelOnly: true`. Every other tree event keeps the current remount behavior.
- Bare root/container titles (`contentDocumentId === null`) and structural operations stay owner-only.
- Every new `/api` route needs OpenAPI, capability-audit, and runtime route-coverage entries.
- This worktree starts without `node_modules`: run `npm install` once at the repository root before Task 1. Run `npm run build` before app-web tests so the `flowdoc` package resolves.
- All commands run from the worktree root unless stated otherwise.

## Review Focus

These are the inputs/failure modes most likely to bite a user. Each has a test in the task that owns it.

1. **A section-scoped editor targets another section's title.** Expected: 403/404, no write, and no information about the other section. (Task 2, Task 3)
2. **A title edit remounts every live editor.** Expected: server skips room invalidation and the client does not bump `structuralRevision` for `labelOnly` events; owner rename and structural events still remount. (Task 2, Task 5)
3. **Two writers save against the same tree version.** Expected: the stale writer gets 409 and the label is not overwritten. (Task 2, Task 3)
4. **A writer submits an empty, control-character, or over-256-byte title.** Expected: 422/local validation, no write; the input stays open for correction. (Task 3, Task 5)
5. **The bare root container title is exposed as inline-editable.** Expected: no inline edit control when `contentDocumentId === null`; the root title remains owner-only. (Task 5)

## File Structure

**Server**

- `packages/server/src/tree/types.ts` — add `TreeEvent.labelOnly`.
- `packages/server/src/tree/authoring.ts` — parameterized transaction authority, shared label update, `renameSectionTitle`, `findSectionNodeByContentDocument`.
- `packages/server/src/tree/visibility.ts` — `resolveNodeCapabilitiesForRows`.
- `packages/server/src/tree/review-db.ts` — delegate its row walk to the new helper.
- `packages/server/src/tree/authoring-routes.ts` — the `section-title` route.
- `packages/server/src/tree/route-coverage.ts` — runtime route entry.
- `packages/server/src/tree/authoring-routes.test.ts` — route tests.
- `packages/server/src/tree/authoring.integration.test.ts` — transaction/authority/title tests.
- `packages/server/src/tree/connection-invalidator.integration.test.ts` — label-only room behavior.
- `packages/server/src/auth-jwt-mode.test.ts` — capability audit.
- `docs/openapi.json` — path and schemas.

**Client**

- `apps/flowdoc-app/web/src/api/trees.ts` — `updateSectionTitle`.
- `apps/flowdoc-app/web/src/api/trees.test.ts` — API contract test.
- `apps/flowdoc-app/web/src/components/SectionTitle.tsx` — heading/inline editor.
- `apps/flowdoc-app/web/src/components/SectionTitle.test.tsx` — component behavior.
- `apps/flowdoc-app/web/src/pages/TreePage.tsx` — save handler, structural revision, editor keys, event handling.
- `apps/flowdoc-app/web/src/pages/TreePage.test.tsx` — page behavior and remount tests.
- `apps/flowdoc-app/web/src/styles.css` — inline editor styles.

---

### Task 1: Parameterize The Tree Transaction And Add `labelOnly`

**Files:**
- Modify: `packages/server/src/tree/types.ts`
- Modify: `packages/server/src/tree/authoring.ts`
- Test: existing `packages/server/src/tree/authoring.integration.test.ts`
- Test: existing `packages/server/src/tree/connection-invalidator.integration.test.ts`

**Interfaces:**
- Produces: `TreeEvent.labelOnly?: boolean`
- Produces: `type TreeMutationAuthority = (claims: TreeClaims, locked: LockedTree | null) => void`
- Produces: `transact(input, operation, handler, authority?: TreeMutationAuthority, options?: {invalidateRooms?: boolean})`
- Produces: `publishAfterCommit(input, treeVersion, eventSeq, invalidateRooms?: boolean)`

- [ ] **Step 1: Add the event field**

In `packages/server/src/tree/types.ts`, add to `TreeEvent`:

```ts
/** A label-only title edit; the client refreshes the label without remounting editors. */
labelOnly?: boolean;
```

- [ ] **Step 2: Parameterize the transaction authority**

In `packages/server/src/tree/authoring.ts`:

- Add `TreeMutationAuthority`.
- Change `transact` to accept `authority: TreeMutationAuthority = assertTreeAuthoringOwner` and `options: {invalidateRooms?: boolean} = {}`.
- Call `authority(input.claims, null)` before opening the connection and `authority(input.claims, locked)` immediately after `loadLockedTree`.
- Remove the two `assertTreeAuthoringOwner` calls from `loadLockedTree`; the transaction is now the single authority gate. Update its comment to say "authority and optimistic version are rechecked only after the exclusive tree row lock."
- Pass `options.invalidateRooms ?? true` to `publishAfterCommit`.

- [ ] **Step 3: Make room invalidation conditional**

Change `publishAfterCommit` to accept `invalidateRooms = true`. When `false`, skip `invalidateTreeAfterCommit` but still call `input.bus.publish` after commit. Update the call sites to pass the flag (defaults preserve current behavior).

- [ ] **Step 4: Run the existing authoring suites**

Run:

```bash
npm test -w @lexical-collab/server -- src/tree/authoring.integration.test.ts
npm test -w @lexical-collab/server -- src/tree/connection-invalidator.integration.test.ts
```

Expected: PASS. This is a behavior-preserving refactor; the existing tests are the guard.

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck -w @lexical-collab/server`

```bash
git add packages/server/src/tree/types.ts packages/server/src/tree/authoring.ts
git commit -m "refactor(tree): parameterize authoring authority and room invalidation"
```

---

### Task 2: Add Section-Title Authority And `renameSectionTitle`

**Files:**
- Modify: `packages/server/src/tree/visibility.ts`
- Modify: `packages/server/src/tree/review-db.ts`
- Modify: `packages/server/src/tree/authoring.ts`
- Test: `packages/server/src/tree/authoring.integration.test.ts`
- Test: `packages/server/src/tree/connection-invalidator.integration.test.ts`

**Interfaces:**
- Produces: `resolveNodeCapabilitiesForRows(rows: readonly TreeNodeRow[], nodeId: string, claims: TreeClaims): Set<TreeCapability>`
- Produces: `findSectionNodeByContentDocument(contentDocumentId: string): Promise<{treeId: string; nodeId: string} | null>`
- Produces: `renameSectionTitle(input: AuthoringInput & {nodeId: string; contentDocumentId: string; label: string}): Promise<{treeVersion: number; node: VisibleTreeNode}>`

- [ ] **Step 1: Extract the row-based capability walk**

Move the ancestor-walk logic from `review-db.ts`'s `resolveNodeCapabilities(tree, nodeId, claims)` into `visibility.ts` as `resolveNodeCapabilitiesForRows(rows, nodeId, claims)`. Have `review-db.ts` delegate to it with `tree.rows`. The behavior must be identical, including the reserved-owner fast path.

- [ ] **Step 2: Write the failing integration tests**

In `packages/server/src/tree/authoring.integration.test.ts`, add:

- `renameSectionTitle` with an editor tree-wide claim (`{role:'editor', scope:'tree-wide', binding:{}}`) updates the label, returns the next `treeVersion`, and writes a `document_tree_events` row whose event has `type: 'tree.node.renamed'`, `labelOnly: true`, `label`, and `previousLabel`.
- `renameSectionTitle` with a viewer claim throws `TreeForbidden` and leaves the label unchanged.
- `renameSectionTitle` with a `contentDocumentId` that does not belong to `nodeId` throws `TreeForbidden`/409 and leaves the label unchanged.
- `renameSectionTitle` with a stale `baseVersion` throws `TreeVersionConflict` and leaves the label unchanged.
- `findSectionNodeByContentDocument(contentDocumentId)` returns `{treeId, nodeId}` for a live section and `null` for an unknown id.
- Owner `renameTreeNode` still emits `tree.node.renamed` **without** `labelOnly`.

Use the existing `newTree` helper and its `input(baseVersion)`; add a helper that overrides `claims`. Read the last event with:

```ts
const event = await pool.query<{event: {labelOnly?: boolean; type: string; label?: string; previousLabel?: string}}>(
  `SELECT event FROM document_tree_events
    WHERE document_id = $1
    ORDER BY event_seq DESC
    LIMIT 1`,
  [documentId],
);
```

- [ ] **Step 3: Run the new tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/authoring.integration.test.ts`

Expected: FAIL because `renameSectionTitle`/`findSectionNodeByContentDocument` do not exist. These tests are `skipIf(!TEST_DATABASE_URL)`; run them against the dev test database.

- [ ] **Step 4: Add the title authority and shared label update**

In `authoring.ts`:

- Add `sectionTitleAuthority(target: {nodeId: string; contentDocumentId: string}): TreeMutationAuthority`. After the lock (`locked !== null`):
  - find the row by `target.nodeId`;
  - throw `HttpError(409, 'The section changed since it was read', 'TreeVersionConflict')` when the row is missing or its `contentDocumentId` differs;
  - call `resolveNodeCapabilitiesForRows(locked.rows, target.nodeId, claims)` and throw `HttpError(403, 'Insufficient permissions', 'TreeForbidden')` when `edit` is absent.
- Extract `applyLabelUpdate(client, input, locked, row, label, reserveHistory, labelOnly)` from `renameTreeNode`:
  - `planTreeMutation(locked.manifest, current, {kind:'rename', nodeId: row.id, label})`;
  - no-op when `row.label === label`;
  - reserve history, update `document_nodes.label`, invalidate section/tree acceptance, and return the `tree.node.renamed` event with `labelOnly` when true.
- `renameTreeNode` calls the shared helper with `labelOnly: false`.
- Add `renameSectionTitle` that calls `transact(input, 'rename', handler, sectionTitleAuthority(target), {invalidateRooms: false})` and the shared helper with `labelOnly: true`.
- Add `findSectionNodeByContentDocument` using `pool.query` over `document_nodes`.

- [ ] **Step 5: Add the label-only room test**

In `packages/server/src/tree/connection-invalidator.integration.test.ts`, add a case that calls `renameSectionTitle` with an editor/owner claim and asserts `calls` does not grow (no content-room invalidation). Keep the existing owner `renameTreeNode` test expecting invalidation.

- [ ] **Step 6: Run the tests to verify they pass**

Run:

```bash
npm test -w @lexical-collab/server -- src/tree/authoring.integration.test.ts
npm test -w @lexical-collab/server -- src/tree/connection-invalidator.integration.test.ts
```

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/server/src/tree/visibility.ts packages/server/src/tree/review-db.ts packages/server/src/tree/authoring.ts packages/server/src/tree/authoring.integration.test.ts packages/server/src/tree/connection-invalidator.integration.test.ts
git commit -m "feat(tree): add section-title mutation authority"
```

---

### Task 3: Add The Section-Title Route And Contracts

**Files:**
- Modify: `packages/server/src/tree/authoring-routes.ts`
- Modify: `packages/server/src/tree/route-coverage.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `docs/openapi.json`
- Test: `packages/server/src/tree/authoring-routes.test.ts`

**Interfaces:**
- Produces: `PATCH /api/documents/:id/section-title` where `:id` is the section content document id, body `{label}`, `If-Match: "tree-<n>"`, response `{treeVersion, node}`.

- [ ] **Step 1: Write the failing route tests**

Extend `authoring-routes.test.ts`'s `vi.mock('./authoring.js')` with `renameSectionTitle` and `findSectionNodeByContentDocument`. Add tests:

- Success: `requireDocumentAccess` is called with `(req, CONTENT_ID, 'write')`; `findSectionNodeByContentDocument` returns `{treeId: DOCUMENT_ID, nodeId: NODE_ID}`; `renameSectionTitle` is called with the normalized label, `baseVersion: 3`, the selected tree claims, and the bus; response is 200 with `{treeVersion, node}`.
- Missing `If-Match` → 428 and no mutation.
- Empty/control/over-256 label → 422 and no mutation.
- Unknown body field → 422.
- No attached node → 404.
- A caller whose `selectTreeClaims` resolves to null → 403.
- A section-scoped grant for the target node resolves successfully; the binding must include `nodeId` and `documentId` or `toTreeClaims` returns null for section-scoped grants.
- The route is authorized with `write` on the content document, not owner.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/authoring-routes.test.ts`

Expected: FAIL because the route does not exist.

- [ ] **Step 3: Implement the route**

In `authoring-routes.ts`, add:

```ts
app.patch('/api/documents/:id/section-title', asyncRoute(async (req, res) => {
  const contentDocumentId = requireUuid(pathParam(req, 'id'));
  const access = await requireDocumentAccess(req, contentDocumentId, 'write');
  const baseVersion = requiredVersion(req.headers['if-match']);
  const body = bodyFields(req.body, ['label']);
  const target = await findSectionNodeByContentDocument(contentDocumentId);
  if (target === null) throw new HttpError(404, 'Section not found', 'SectionNotFound');
  const location = await getDocumentLocation(target.treeId);
  if (location === null) throw new HttpError(404, 'Document not found');
  const claims = selectTreeClaims(access, {
    treeId: target.treeId, bucket: location.bucket, key: location.key,
    nodeId: target.nodeId, documentId: contentDocumentId,
  });
  if (claims === null) throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
  res.json(await renameSectionTitle({
    documentId: target.treeId,
    nodeId: target.nodeId,
    contentDocumentId,
    label: label(body.label),
    baseVersion,
    actor: access.actor,
    claims,
    bus: deps.bus,
    ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
  }));
}));
```

- [ ] **Step 4: Add contract entries**

- `route-coverage.ts`: `document('PATCH', '/api/documents/:id/section-title', 'write'),` in `ALWAYS_DOCUMENT_ROUTES`.
- `auth-jwt-mode.test.ts`: `['PATCH /api/documents/:id/section-title', 'write'],`.
- `docs/openapi.json`: path `/api/documents/{id}/section-title` with `DocumentId`, a required `If-Match` header (`"tree-<n>"`), body `{label: string, minLength:1, maxLength:256}`, and responses 200/401/403/404/409/422/428. The 200 description is "The updated section label and new treeVersion."

- [ ] **Step 5: Run the route and contract tests**

```bash
npm test -w @lexical-collab/server -- src/tree/authoring-routes.test.ts
npm test -w @lexical-collab/server -- src/auth-jwt-mode.test.ts
npm test -w @lexical-collab/server -- src/tree/route-coverage.test.ts
npm test -w @lexical-collab/server -- src/openapi.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/tree/authoring-routes.ts packages/server/src/tree/route-coverage.ts packages/server/src/auth-jwt-mode.test.ts docs/openapi.json packages/server/src/tree/authoring-routes.test.ts
git commit -m "feat(tree): expose the section-title endpoint"
```

---

### Task 4: Client API For Section Titles

**Files:**
- Modify: `apps/flowdoc-app/web/src/api/trees.ts`
- Test: `apps/flowdoc-app/web/src/api/trees.test.ts`

**Interfaces:**
- Produces: `updateSectionTitle(contentDocumentId: string, label: string, treeVersion: number): Promise<{treeVersion: number; node: TreeNode}>`.

- [ ] **Step 1: Write the failing API test**

In `trees.test.ts`, add a test that calls `updateSectionTitle(CONTENT_A, 'Overview', 7)` and asserts the fetch call:

```ts
expect(fetchMock).toHaveBeenCalledWith(
  `/api/documents/${CONTENT_A}/section-title`,
  expect.objectContaining({
    method: 'PATCH',
    headers: expect.objectContaining({'If-Match': '"tree-7"'}),
    body: JSON.stringify({label: 'Overview'}),
  }),
);
```

and that the parsed body is returned.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/api/trees.test.ts`

Expected: FAIL because `updateSectionTitle` does not exist.

- [ ] **Step 3: Implement `updateSectionTitle`**

```ts
export type SectionTitleResult = {
  treeVersion: number;
  node: TreeNode;
};

export async function updateSectionTitle(
  contentDocumentId: string,
  label: string,
  treeVersion: number,
): Promise<SectionTitleResult> {
  const result = await apiRequest<SectionTitleResult>(
    `/api/documents/${encodeURIComponent(contentDocumentId)}/section-title`,
    {
      method: 'PATCH',
      headers: ifMatch(treeVersion),
      body: JSON.stringify({label}),
    },
  );
  return requireBody(result);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -w @flowdoc/app-web -- src/api/trees.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/api/trees.ts apps/flowdoc-app/web/src/api/trees.test.ts
git commit -m "feat(web): add the section-title API client"
```

---

### Task 5: Inline Title Control And Structural-Revision Remounts

**Files:**
- Create: `apps/flowdoc-app/web/src/components/SectionTitle.tsx`
- Test: `apps/flowdoc-app/web/src/components/SectionTitle.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`

**Interfaces:**
- Produces: `SectionTitle` props:
  ```ts
  type SectionTitleProps = {
    level: 2 | 3;
    headingId: string;
    label: string;
    canEdit: boolean;
    busy: boolean;
    onSave: (label: string) => Promise<boolean>;
  };
  ```
- Produces: `structuralRevision: number` state in `TreePage`.
- Consumes: `updateSectionTitle` from Task 4.

- [ ] **Step 1: Write the failing component tests**

`SectionTitle.test.tsx` must cover:

- Renders an `<h2>`/`<h3>` with the label and no edit button when `canEdit` is false.
- Shows an `Edit title <label>` button when `canEdit` is true.
- Clicking the button opens an input labelled `Section title` prefilled with the label.
- Enter calls `onSave` with the trimmed value and closes when it resolves `true`.
- Escape cancels without calling `onSave`.
- An empty/whitespace draft shows `Title cannot be empty`, does not call `onSave`, and keeps the input open.
- When `onSave` resolves `false`, the input stays open.
- Blur outside the editor calls `onSave`; blur to the Cancel button does not.

- [ ] **Step 2: Run the component tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/SectionTitle.test.tsx`

Expected: FAIL because the component does not exist.

- [ ] **Step 3: Implement `SectionTitle`**

Use a wrapper `<div id={headingId} className="flowdoc-section-title">` so the section's existing `aria-labelledby` remains valid while editing. Render either the heading (`<h2>`/`<h3>` with `className="flowdoc-section-heading"`) or a form with the input and Save/Cancel buttons. Keep the `flowdoc-section-heading` class only on the heading; the input gets `flowdoc-section-title-input`. Show the error in a `role="alert"` element. Do not call `onSave` for an empty trimmed value. Do not save when focus moves within the form.

- [ ] **Step 4: Write the failing page tests**

Update `TreePage.test.tsx`'s `vi.mock('../api/trees')` to include `updateSectionTitle`, and widen `eventsCapture.onEvent` to `(event: {type: string; labelOnly?: boolean}) => void`. Add tests:

- An editor sees `Edit title Intro`; saving calls `updateSectionTitle(CONTENT_A, 'Overview', 7)` and the refreshed snapshot shows `Overview`.
- A viewer (`capabilities.edit: false`) sees no edit button.
- The bare root (`contentDocumentId: null`) sees no edit button even when `edit` is true.
- Empty title keeps the input open and does not call the API.
- A 409 from the API shows the existing conflict message and refreshes the tree.
- Invoking `eventsCapture.onEvent({type: 'tree.node.renamed', labelOnly: true})` refreshes the snapshot but does **not** grow `editorCapture.mounts`.
- Invoking `eventsCapture.onEvent({type: 'tree.node.moved'})` grows `editorCapture.mounts` (remount).

- [ ] **Step 5: Run the page tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx`

Expected: FAIL on the missing edit control and remount behavior.

- [ ] **Step 6: Wire the page**

In `TreePage.tsx`:

- Add `const [structuralRevision, setStructuralRevision] = useState(0);`.
- Change `useTreeEvents` to:
  ```ts
  useTreeEvents(id ?? '', (event) => {
    if (!(event.type === 'tree.node.renamed' && event.labelOnly === true)) {
      setStructuralRevision((value) => value + 1);
    }
    void refreshAll();
  });
  ```
- Add `saveSectionTitle(node, label): Promise<boolean>` that guards `snapshot`/`contentDocumentId`, sets busy/error, calls `updateSectionTitle(node.contentDocumentId, label, snapshot.treeVersion)`, refreshes snapshot/requirements on success, returns `true`, and on error sets `actionError`, refreshes on 409/428, and returns `false`.
- Replace the heading block with `<SectionTitle level={depth <= 1 ? 2 : 3} headingId={`node-${node.id}-heading`} label={node.label} canEdit={canEdit && node.contentDocumentId !== null} busy={busy} onSave={(label) => saveSectionTitle(node, label)} />`.
- Change both keys to include `structuralRevision` instead of `snapshot.treeVersion`:
  - `key={`${node.contentDocumentId}:${structuralRevision}:${contentRevisions[node.contentDocumentId] ?? 0}`}` for `SectionEditor`
  - the same shape for `SectionPreview`
- Update the comment to explain that structural events remount; label-only title edits do not.

- [ ] **Step 7: Add styles**

Add focused styles for `.flowdoc-section-title`, `.flowdoc-section-title-input`, `.section-title-edit`, `.section-title-editor`, and `.section-title-error`. Keep the existing heading layout and type chip.

- [ ] **Step 8: Run the component and page tests**

```bash
npm test -w @flowdoc/app-web -- src/components/SectionTitle.test.tsx
npm test -w @flowdoc/app-web -- src/pages/TreePage.test.tsx
```

Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add apps/flowdoc-app/web/src/components/SectionTitle.tsx apps/flowdoc-app/web/src/components/SectionTitle.test.tsx apps/flowdoc-app/web/src/pages/TreePage.tsx apps/flowdoc-app/web/src/pages/TreePage.test.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(web): edit section titles inline without remounting editors"
```

---

## Final Verification

Run from the repository root:

```bash
npm install
npm run build
npm test
npm run typecheck
```

Expected: all pass. The build is required before app-web tests because the app resolves the built `flowdoc` package. If the full suite is too slow, at minimum run the focused suites from Tasks 1-5 plus the root typecheck and build.
