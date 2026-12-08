# Showcase App Phase 1 — Templates and Sectioned Documents

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The new FlowDoc app lists published templates, creates documents from them, and renders a sectioned document with its requirements projection, section/block editing policies, and lifecycle actions.

**Architecture:** Copy the sandbox's pure protocol shapes and presentation helpers into `apps/flowdoc-app/web` (the app owns its components; it imports nothing from `apps/web`), add the template/requirements calls to the app's cookie-based BFF client, then compose a template gallery, a requirements hook, a policy mapper, and a requirements panel into the existing Documents and Document pages. The Go BFF, Node API, Hocuspocus, and `flowdoc` package are unchanged; the app stack additionally publishes the bundled vendor-policy template at startup.

**Tech Stack:** React 19, React Router 7, Vite 8, Vitest 5, Testing Library, TypeScript 5.9, the `flowdoc` editor package, Playwright for e2e, Node 22 scripts.

**Spec:** `docs/superpowers/specs/2026-12-08-showcase-app-expansion-design.md` (Phase 1; Phases 2–3 are out of scope here).

## Global Constraints

- The app stack runs `AUTH_MODE=jwt`; the sandbox keeps `AUTH_MODE=dev` and is not modified.
- The SPA never sets `Authorization` and only calls same-origin `/bff` and `/api` paths; the BFF mints all tokens.
- The app owns its pages/components: do not import from `apps/web`; copy pure helpers with their tests.
- Do not modify `flowdoc`, the Node API, Hocuspocus, Lexical, or Yjs.
- Phase 1 adds no database, no tasks/events, no anchors, no tree page.
- Templates produce one sectioned document; there is no tree creation path.
- `mise` tasks are the documented entrypoints; npm scripts remain aliases.
- No secrets, `.env.app`, build output, or `.superpowers/` in commits.
- Copy rules: user-facing strings are the existing sandbox strings verbatim; do not invent new wording where the sandbox has copy.

## Review Focus

These inputs are implied by the spec but not exercised by its happy path. Each line names the task whose tests must pin it.

1. **A flat document or empty projection** must render the panel as a clear empty state, pass `undefined` policies to the editor, and never crash — Task 6 (policy tests) and Task 7 (empty panel test).
2. **Template requests that fail** (403, 404, 422, network) must keep the blank-document path working, keep the gallery open, and show the mapped copy — Task 2 (error mapping) and Task 8/9 (gallery/Documents tests).
3. **A failed requirements fetch** must not stop the document from opening or editing; the panel shows the error with retry — Task 10.
4. **Non-editing roles** get `readOnly`, and an access-check failure falls back to read-only rather than granting edit UI — Task 10.
5. **Blank or missing localized text** must fall back (locale → English → first non-blank → key/placeholder), never an empty label — Task 1, Task 2, and Task 6 tests.

---

### Task 1: Protocol types and localized text

**Files:**
- Create: `apps/flowdoc-app/web/src/api/types.ts`
- Create: `apps/flowdoc-app/web/src/api/text.ts`
- Test: `apps/flowdoc-app/web/src/api/text.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: every type declaration from `apps/web/src/templates.ts:11-320` except the presentation-only `CommentBlockingControl` and `MarkdownImportAvailability`, plus `DocumentRole` and `ReviewStatusEvent` (defined below). Produces `localizedText(value: LocalizedText | null | undefined, locale?: string): string` (default locale `'en'`).

- [ ] **Step 1: Write the failing test**

`src/api/text.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { localizedText } from './text';

describe('localizedText', () => {
  it('prefers the requested locale, then English, then the first value', () => {
    expect(localizedText({ en: 'Finance', ar: 'المالية' }, 'ar')).toBe('المالية');
    expect(localizedText({ ar: 'المالية' }, 'ar')).toBe('المالية');
    expect(localizedText({ ar: 'المالية' })).toBe('المالية');
  });

  it('ignores blank values and missing input', () => {
    expect(localizedText({ en: '  ', ar: 'المالية' }, 'en')).toBe('المالية');
    expect(localizedText({ en: '' }, 'en')).toBe('');
    expect(localizedText(null)).toBe('');
    expect(localizedText('plain')).toBe('plain');
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @flowdoc/app-web -- src/api/text.test.ts`
Expected: FAIL — cannot resolve `./text`.

- [ ] **Step 3: Create the types and `localizedText`**

Copy the type block from `apps/web/src/templates.ts` (lines 11–320) into `api/types.ts`, keeping comments and omitting `CommentBlockingControl` and `MarkdownImportAvailability`. Add:

```ts
export type DocumentRole = 'viewer' | 'commenter' | 'editor' | 'owner';

export type ReviewStatusEvent = {
  id: string;
  documentId: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
  createdAt: string;
};
```

Implement `localizedText` exactly as `apps/web/src/templates.ts:821-851`.

- [ ] **Step 4: Run the test to verify it passes**

Run: `npm test -w @flowdoc/app-web -- src/api/text.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck -w @flowdoc/app-web`
Expected: no errors.

```bash
git add apps/flowdoc-app/web/src/api/types.ts apps/flowdoc-app/web/src/api/text.ts apps/flowdoc-app/web/src/api/text.test.ts
git commit -m "feat(app-web): add template and requirements protocol types"
```

---

### Task 2: Template helpers

**Files:**
- Create: `apps/flowdoc-app/web/src/api/templates.ts`
- Test: `apps/flowdoc-app/web/src/api/templates.test.ts`

**Interfaces:**
- Consumes: `LocalizedText`, `TemplateScope`, `TemplateSummary`, `TemplateManifest`, `TemplateBlockGroups`, `TemplateCreateInput`, `TemplateCreateBody` from `./types`; `localizedText` from `./text`. Do **not** import `./client`: `describeTemplateError` duck-types the error's numeric `status` (the sandbox does the same), which keeps `client.ts` free to import `templateCreateBody` without a cycle.
- Produces:
  - `templateCreateBody(input: TemplateCreateInput): TemplateCreateBody`
  - `templateLabel(template: Pick<TemplateSummary, 'label'>, locale?: string): string`
  - `templateScopeLabel(scope: TemplateScope): string`
  - `blockCountLabel(count: number): string`
  - `templateBlockSummary(requiredCount: number, optionalCount: number): string`
  - `groupTemplateBlocks(manifest: Pick<TemplateManifest, 'blocks'>, locale?: string): TemplateBlockGroups`
  - `describeTemplateError(error: unknown): string`

- [ ] **Step 1: Write the failing tests**

Port the `describe` blocks `template presentation helpers`, `templateCreateBody`, and `template error mapping` from `apps/web/src/templates.test.ts:491-555` and `:417-473` into `src/api/templates.test.ts`. Change the import of `ApiError` to `./client` and the helper imports to `./templates`. Keep every assertion unchanged.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/api/templates.test.ts`
Expected: FAIL — cannot resolve `./templates`.

- [ ] **Step 3: Implement the helpers**

Copy the function bodies from `apps/web/src/templates.ts:853-950` (`templateLabel`, `templateScopeLabel`, `blockCountLabel`, `templateBlockSummary`, `groupTemplateBlocks`, `templateCreateBody`, `describeTemplateError`, plus the private `errorStatus`). Trim text and drop blank optional fields exactly as the sandbox does.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/api/templates.test.ts`
Expected: PASS (all ported tests).

- [ ] **Step 5: Typecheck and commit**

Run: `npm run typecheck -w @flowdoc/app-web`

```bash
git add apps/flowdoc-app/web/src/api/templates.ts apps/flowdoc-app/web/src/api/templates.test.ts
git commit -m "feat(app-web): add template presentation helpers"
```

---

### Task 3: Requirements presentation helpers

**Files:**
- Create: `apps/flowdoc-app/web/src/api/requirements.ts`
- Test: `apps/flowdoc-app/web/src/api/requirements.test.ts`

**Interfaces:**
- Consumes: the requirement types from `./types`, `localizedText` from `./text`. Do **not** import `./client`; error helpers read the numeric `status` from the thrown value.
- Produces:
  - `reviewActionLabel(action: RequirementAction): string`
  - `reasonRequired(kind: ReasonRequestKind): boolean`
  - `requirementStatusLabel(status: DocumentStatus): string`
  - `requirementStatusTone(status: DocumentStatus): RequirementTone`
  - `requirementStatusHint(status: DocumentStatus): string`
  - `blockStatusLabel(status: BlockStatus): string`
  - `blockStatusTone(status: BlockStatus): RequirementTone`
  - `sectionStatusLabel(status: SectionStatus): string`
  - `sectionStatusTone(status: SectionStatus): RequirementTone`
  - `checkStatusLabel(status: CheckStatus): string`
  - `checkStatusTone(status: CheckStatus): RequirementTone`
  - `submissionProgress(summary: Pick<RequirementSummary, 'requiredMet' | 'requiredTotal' | 'submissionMet'>): RequirementProgress`
  - `approvalProgress(summary: Pick<RequirementSummary, 'requiredApproved' | 'requiredTotal'>): RequirementProgress`
  - `sectionProgress(section: Pick<RequirementSection, 'requiredMet' | 'requiredTotal'>): RequirementProgress`
  - `hasAction(actions: readonly RequirementAction[], action: RequirementAction): boolean`
  - `visibleDocumentActions(actions: readonly RequirementAction[]): RequirementAction[]`
  - `primaryAction(actions: readonly RequirementAction[]): RequirementAction | null`
  - `requirementBlockLabel(block: Pick<RequirementBlock, 'label'>, locale?: string): string`
  - `requirementBlockInstructions(block: Pick<RequirementBlock, 'instructions'>, locale?: string): string | null`
  - `sectionBlockGroups(projection: Pick<RequirementsProjection, 'sections' | 'blocks'>, locale?: string): SectionBlockGroup[]`
  - `lockLabel(block: Pick<RequirementBlock, 'readonly' | 'locked'>): string | null`
  - `policyReasonLabel(reason: PolicyReason): string`
  - `reviewTimestampLabel(value: string): string`
  - `describeRequirementsError(error: unknown): string`
  - `describeReviewError(error: unknown): string`

- [ ] **Step 1: Write the failing tests**

Port the `requirement presentation helpers` and `describeReviewError` describes from `apps/web/src/templates.test.ts:813-1131`. Drop the comment-blocking, Markdown-import, digest, and `blockOpenHref` cases (comments/import are later phases). Keep all other assertions unchanged. Add:

```ts
describe('describeRequirementsError', () => {
  it('explains access, missing documents, and unreachable servers', () => {
    expect(describeRequirementsError(new ApiError(403, undefined))).toContain('access');
    expect(describeRequirementsError(new ApiError(404, undefined))).toContain('no longer exists');
    expect(describeRequirementsError(new ApiError(0, undefined))).toContain('could not be reached');
    expect(describeRequirementsError(new Error('boom'))).toBe('boom');
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/api/requirements.test.ts`
Expected: FAIL — cannot resolve `./requirements`.

- [ ] **Step 3: Implement the helpers**

Copy the corresponding functions from `apps/web/src/templates.ts:354-820`, omitting `canManageBlockingComments`, `commentBlockingControl`, `formatDigest`, `blockOpenHref`, and `markdownImportAvailability`. Implement `describeRequirementsError` with the app's ApiError semantics: 401/403 → `"You do not have access to this document's requirements."`; 404 → `"This document no longer exists."`; status 0 → `"The server could not be reached."`; otherwise the error message or `"Something went wrong."`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/api/requirements.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/api/requirements.ts apps/flowdoc-app/web/src/api/requirements.test.ts
git commit -m "feat(app-web): add requirements presentation helpers"
```

---

### Task 4: Template and requirements API calls

**Files:**
- Modify: `apps/flowdoc-app/web/src/api/client.ts`
- Test: `apps/flowdoc-app/web/src/api/client.test.ts`

**Interfaces:**
- Consumes: types from `./types`, `templateCreateBody` from `./templates`; existing `apiRequest`/`requireBody`.
- Produces:
  - `listTemplates(bucket?: string): Promise<TemplateSummary[]>`
  - `getTemplate(id: string, version: string): Promise<TemplateDetail>`
  - `createDocumentFromTemplate(input: TemplateCreateInput): Promise<DocumentSummary>`
  - `getRequirements(id: string): Promise<RequirementsProjection>`
  - `getDocumentAccess(id: string): Promise<{ role: DocumentRole }>`
  - `submitDocument(id: string, expectedManifestDigest: string): Promise<ReviewStatusEvent>`
  - `acceptDocument(id: string, expectedManifestDigest: string, reason?: string): Promise<ReviewStatusEvent>`
  - `returnDocument(id: string, expectedManifestDigest: string, reason: string): Promise<ReviewStatusEvent>`
  - `reopenDocument(id: string, reason: string): Promise<ReviewStatusEvent>`

- [ ] **Step 1: Write the failing tests**

Append describes to `src/api/client.test.ts` mirroring `apps/web/src/templates.test.ts` cases for request shape (drop the sandbox's bearer-token and `setApiAccessToken` assertions — this client is cookie-only):

- `listTemplates()` GETs `/api/templates` and unwraps `{templates}`; `listTemplates('acme')` GETs `/api/templates?bucket=acme`.
- `getTemplate('vendor-policy', '1.0.0')` GETs `/api/templates/vendor-policy/versions/1.0.0`; ids/versions are encoded.
- `createDocumentFromTemplate` POSTs `/api/buckets/demo-bucket/documents` with the body from `templateCreateBody` (title trimmed, blank optional omitted, version pinned).
- `getRequirements('d1')` GETs `/api/documents/d1/requirements`.
- `getDocumentAccess('d1')` GETs `/api/documents/d1/access` and returns `{role}`.
- `submitDocument` / `acceptDocument` / `returnDocument` / `reopenDocument` POST the exact bodies from `apps/web/src/api.ts:449-524` (accept reason optional, return reason required, reopen has no digest).
- Every failure surfaces as `ApiError` with the server status.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/api/client.test.ts`
Expected: FAIL — the new functions are not exported.

- [ ] **Step 3: Implement the calls**

Add the functions to `api/client.ts` using `apiRequest`/`requireBody`, following the sandbox implementations at `apps/web/src/api.ts:338-524`. Use `encodeURIComponent` on every path segment. Re-export `DocumentRole` and `ReviewStatusEvent` from `./types` for page imports. No function sets `Authorization`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/api/client.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/api/client.ts apps/flowdoc-app/web/src/api/client.test.ts
git commit -m "feat(app-web): call template and requirements endpoints"
```

---

### Task 5: Requirements polling hook

**Files:**
- Create: `apps/flowdoc-app/web/src/hooks/useRequirements.ts`
- Test: `apps/flowdoc-app/web/src/hooks/useRequirements.test.ts`

**Interfaces:**
- Consumes: `getRequirements` from `../api/client`; `describeRequirementsError` from `../api/requirements`; `RequirementsProjection` from `../api/types`.
- Produces: `useRequirements(documentId: string | null | undefined, options?: {enabled?: boolean; pollIntervalMs?: number}): {projection: RequirementsProjection | null; loading: boolean; error: string | null; refresh: () => Promise<void>}`.

- [ ] **Step 1: Write the failing tests**

Use `renderHook` from `@testing-library/react` and `vi.useFakeTimers()`:

1. `enabled: false` or a null id never calls `getRequirements`.
2. An enabled id fetches once and exposes the projection.
3. Changing the id discards the previous request's late answer (resolve the first promise after switching; assert the new projection).
4. While `document.visibilityState === 'visible'`, advancing 10 000 ms polls; while hidden, it does not.
5. A `focus` event triggers a fetch.
6. `refresh()` re-fetches and rejects when the call fails.
7. A rejected fetch sets `error` from `describeRequirementsError`.
8. Unmounting after a pending fetch sets no state (assert no act warning; resolve after unmount).

Mock `getRequirements` with `vi.mock('../api/client', ...)`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/hooks/useRequirements.test.ts`
Expected: FAIL — cannot resolve `./useRequirements`.

- [ ] **Step 3: Implement the hook**

Port `apps/web/src/useRequirements.ts` verbatim except: import from `../api/client`, and store `describeRequirementsError(cause)` instead of `getErrorMessage(cause)`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/hooks/useRequirements.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/hooks/useRequirements.ts apps/flowdoc-app/web/src/hooks/useRequirements.test.ts
git commit -m "feat(app-web): poll the requirements projection"
```

---

### Task 6: Projection-to-editor policy mapping

**Files:**
- Create: `apps/flowdoc-app/web/src/requirements/policies.ts`
- Test: `apps/flowdoc-app/web/src/requirements/policies.test.ts`

**Interfaces:**
- Consumes: `SectionPolicyMap`, `BlockPolicyMap` from `flowdoc`; `RequirementsProjection` from `../api/types`; `localizedText` from `../api/text`.
- Produces:
  - `sectionPolicies(projection: RequirementsProjection | null): SectionPolicyMap | undefined`
  - `blockPolicies(projection: RequirementsProjection | null): BlockPolicyMap | undefined`

- [ ] **Step 1: Write the failing tests**

```ts
it('returns undefined for a missing or empty projection', () => {
  expect(sectionPolicies(null)).toBeUndefined();
  expect(blockPolicies(null)).toBeUndefined();
  expect(sectionPolicies(projection({ sections: [], blocks: [] }))).toBeUndefined();
  expect(blockPolicies(projection({ sections: [], blocks: [] }))).toBeUndefined();
});

it('maps sections and blocks with localized labels and fallbacks', ...);
it('keeps a block whose label is blank under its block id', ...);
```

Use a minimal projection fixture helper typed as `RequirementsProjection`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/requirements/policies.test.ts`
Expected: FAIL — cannot resolve `./policies`.

- [ ] **Step 3: Implement the mapping**

Copy the two `useMemo` bodies from `apps/web/src/pages/DocumentPage.tsx:259-297` into pure functions. `sectionPolicies` maps `capabilities`, `canUnlock`, `instructions` (`localizedText(...) || null`), `key`, `label` (`localizedText(...) || section.key`), `requiredMet`, `requiredTotal`. `blockPolicies` maps `blockId`, `instructions`, `label` (`localizedText(...) || 'Untitled block'`), `locked`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/requirements/policies.test.ts`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/requirements/policies.ts apps/flowdoc-app/web/src/requirements/policies.test.ts
git commit -m "feat(app-web): map requirements into editor policies"
```

---

### Task 7: Requirements panel

**Files:**
- Create: `apps/flowdoc-app/web/src/components/RequirementsPanel.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`
- Test: `apps/flowdoc-app/web/src/components/RequirementsPanel.test.tsx`

**Interfaces:**
- Consumes: `acceptDocument`, `reopenDocument`, `returnDocument`, `submitDocument` from `../api/client`; `acceptDocument` etc.; helpers from `../api/requirements`; `RequirementsProjection`, `RequirementAction` from `../api/types`.
- Produces: `RequirementsPanel({ documentId, projection, loading, error, onRefresh, locale = 'en' })` where `onRefresh: () => Promise<void>`.

- [ ] **Step 1: Write the failing tests**

Use `@vitest-environment jsdom`, mock `../api/client` for the four actions. Cover:

1. Empty projection (`{...empty, sections: [], blocks: [], checks: []}`) renders `"No template requirements"` and the refresh button; it does not render action buttons.
2. A populated projection renders the template label, status pill text, submission progress label (`"2 of 5 required blocks complete"`), approval progress, each section label, each block label, block status text, lock badge (`Locked`/`Unlocked`), instructions, and each check message.
3. `allowedActions: ['submit']` renders "Submit for review"; clicking it calls `submitDocument('d1', 'digest-1')` and then `onRefresh`.
4. `allowedActions: ['return']` renders "Return for changes"; clicking it opens a reason form; confirming with blank text shows a validation message and does not call the API; confirming with `"Missing figures"` calls `returnDocument('d1', 'digest-1', 'Missing figures')` and `onRefresh`.
5. A rejected action shows `describeReviewError`'s message and keeps the panel.
6. `error` renders the error text and a retry that calls `onRefresh`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/RequirementsPanel.test.tsx`
Expected: FAIL — cannot resolve `./RequirementsPanel`.

- [ ] **Step 3: Implement the panel and its styles**

Render, in order: header (title, template label, status pill, refresh), error banner with retry, loading state, summary (submission and approval progress bars with their labels; blocking-comment count when above zero), lifecycle action buttons from `visibleDocumentActions(projection.allowedActions)` with `reviewActionLabel`, policy reasons from `policyReasonLabel`, checks (`checkStatusLabel`/tone + message), and `sectionBlockGroups` groups with each block's label, required/optional marker, status pill, lock badge, and instructions. Show the latest sign-off and status event with `reviewTimestampLabel`. Reason form: a `textarea` labelled `Reason`, `Confirm`/`Cancel`; `reasonRequired(kind)` decides whether blank is rejected, with the message `"Explain why this document is being returned."` / `"Explain why this document is being reopened."`.

Action calls: `submit` → `submitDocument(documentId, projection.manifestDigest)`; `accept` → `acceptDocument(documentId, projection.manifestDigest, reason || undefined)`; `return` → `returnDocument(documentId, projection.manifestDigest, reason)`; `reopen` → `reopenDocument(documentId, reason)`. On success show `"<action label> saved."` and `await onRefresh()`; on failure `describeReviewError(error)`.

Add `.requirements-*` styles to `styles.css` using the file's existing custom properties and spacing; two-column layout support at desktop widths, stacked below 960px.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/components/RequirementsPanel.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/components/RequirementsPanel.tsx apps/flowdoc-app/web/src/components/RequirementsPanel.test.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(app-web): add the requirements panel"
```

---

### Task 8: Template gallery and create flow

**Files:**
- Create: `apps/flowdoc-app/web/src/components/TemplateGallery.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`
- Test: `apps/flowdoc-app/web/src/components/TemplateGallery.test.tsx`

**Interfaces:**
- Consumes: `createDocumentFromTemplate`, `getAppConfig`, `getTemplate`, `listTemplates` from `../api/client`; `describeTemplateError`, `groupTemplateBlocks`, `templateBlockSummary`, `templateLabel`, `templateScopeLabel` from `../api/templates`; `DocumentSummary`, `TemplateDetail`, `TemplateSummary` from `../api/types`.
- Produces: `TemplateGallery({ onClose, onCreated }: { onClose: () => void; onCreated: (document: DocumentSummary) => void })`, rendered as a modal dialog with accessible name `"New from template"`. Its create form uses `<input id="template-document-title">`, a `<select>` labelled `"Locale"` with `en`/`ar`, and a submit button labelled `"Create document"` (the e2e proof selects these exact controls).

- [ ] **Step 1: Write the failing tests**

Mock the four client calls. Cover:

1. On mount it loads config + templates and renders each template's label, scope label, and `"N required · M optional"`.
2. An empty list renders `"No templates yet"` and the publish hint `npm run templates:publish`.
3. A load failure renders `describeTemplateError`'s message with a retry that refetches.
4. Selecting a template fetches its detail and shows its section labels and block instructions, plus `#template-document-title` and a locale select.
5. Creating posts `{ bucket, title, templateId, templateVersion, locale }`, calls `onCreated(document)`, and does not close on failure (shows the message).
6. A blank title shows `"Enter a title for the new document."` and does not call create.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/TemplateGallery.test.tsx`
Expected: FAIL — cannot resolve `./TemplateGallery`.

- [ ] **Step 3: Implement the gallery**

Modal with `role="dialog"` and `aria-labelledby`, whose accessible name is `"New from template"`. Fetch `getAppConfig()` and `listTemplates(config.bucket)` in parallel. Cards are buttons; selecting one fetches `getTemplate(id, version)` and shows the detail preview (`groupTemplateBlocks` required/optional rows with instructions) plus the create form (`#template-document-title`, `Locale` select, `Create document`). `createDocumentFromTemplate({ bucket, title, templateId, templateVersion, locale })`, then `onCreated`. Use `describeTemplateError` for every template failure and `"Could not load the app configuration."` when the config call fails. Add `.template-gallery-*` styles to `styles.css`, reusing the existing dialog/banner/card patterns.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/components/TemplateGallery.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/components/TemplateGallery.tsx apps/flowdoc-app/web/src/components/TemplateGallery.test.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(app-web): add the template gallery"
```

---

### Task 9: Documents page template entry

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/DocumentsPage.tsx`
- Test: `apps/flowdoc-app/web/src/pages/DocumentsPage.test.tsx`

**Interfaces:**
- Consumes: `TemplateGallery`; existing `listDocuments`/`createDocument`.
- Produces: a `"New from template"` button beside the blank-document form; `onCreated` navigates to `/doc/<id>`.

- [ ] **Step 1: Write the failing tests**

Mock `../components/TemplateGallery` with a component that renders a `"Created"` button calling `onCreated({id: 'template-doc', ...})` and a `"Close"` button calling `onClose`. Add tests:

1. Clicking `"New from template"` renders the gallery.
2. `onCreated` navigates to `/doc/template-doc` (assert the route marker).
3. Closing hides it.
4. The existing blank create still works and the gallery is not rendered on mount.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/DocumentsPage.test.tsx`
Expected: FAIL — no `"New from template"` control.

- [ ] **Step 3: Implement the entry**

Add `const [galleryOpen, setGalleryOpen] = useState(false)` and render `{galleryOpen ? <TemplateGallery onClose={() => setGalleryOpen(false)} onCreated={(document) => navigate(`/doc/${document.id}`)} /> : null}`. Place the button in `page-heading` actions.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/pages/DocumentsPage.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/pages/DocumentsPage.tsx apps/flowdoc-app/web/src/pages/DocumentsPage.test.tsx
git commit -m "feat(app-web): create documents from templates"
```

---

### Task 10: Document page requirements integration

**Files:**
- Modify: `apps/flowdoc-app/web/src/pages/DocumentPage.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`
- Test: `apps/flowdoc-app/web/src/pages/DocumentPage.test.tsx`

**Interfaces:**
- Consumes: `getDocumentAccess` from `../api/client`; `useRequirements`; `sectionPolicies`/`blockPolicies`; `RequirementsPanel`.
- Produces: the document page passes `sections`, `blocks`, and `readOnly` to `CollaborativeEditor` and renders the panel beside it.

- [ ] **Step 1: Write the failing tests**

Extend the existing mocked page tests:

1. With a projection containing sections and blocks, the captured editor props include the mapped `sections`/`blocks` and `readOnly: false`.
2. `getDocumentAccess` returning `{role: 'viewer'}` yields `readOnly: true`; `{role: 'commenter'}` too; `{role: 'editor'}` and `{role: 'owner'}` yield `false`.
3. A rejected access call yields `readOnly: true` and still renders the editor.
4. With `getRequirements` rejecting, the editor still renders and the panel shows `describeRequirementsError`'s message.
5. With an empty projection, `sections` and `blocks` are `undefined`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/pages/DocumentPage.test.tsx`
Expected: FAIL — the editor props lack `sections`/`blocks` and the panel is absent.

- [ ] **Step 3: Implement the integration**

Load `getDocument`, `getAppConfig`, and `getDocumentAccess` in parallel; on an access rejection set `role` to `'viewer'`. Call `useRequirements(id, { enabled: loaded !== null })`. Map policies with `useMemo` over the projection. Compute `readOnly = role === 'viewer' || role === 'commenter'`. Render a `.document-workspace` grid with the editor and `<RequirementsPanel documentId={id} projection={...} loading={...} error={...} onRefresh={requirements.refresh} />`. Pass `sections`/`blocks` only when defined so flat documents keep today's behavior.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/pages/DocumentPage.test.tsx`
Expected: PASS.

- [ ] **Step 5: Typecheck and commit**

```bash
npm run typecheck -w @flowdoc/app-web
git add apps/flowdoc-app/web/src/pages/DocumentPage.tsx apps/flowdoc-app/web/src/pages/DocumentPage.test.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(app-web): show sectioned requirements in the document page"
```

---

### Task 11: Publish the demo template on stack start

**Files:**
- Modify: `scripts/app-stack.mjs`
- Modify: `README.md`
- Modify: `docs/getting-started.md`
- Modify: `docs/operations.md`
- Regenerate: `docs/guide.html`

**Interfaces:**
- Consumes: the existing `run(command, args, { env })` helper.
- Produces: `startAppStack` publishes `templates/vendor-policy/1.0.0.yaml` at deployment scope after migrations; a failure logs a warning and the stack continues.

- [ ] **Step 1: Add the publish step**

After `await run('npm', ['run', 'db:migrate'], {env});` insert:

```js
try {
  await run(
    'npm',
    ['run', 'templates:publish', '--', 'templates/vendor-policy/1.0.0.yaml', '--scope', 'deployment'],
    {env},
  );
} catch (error) {
  console.warn(`[stack] template publish failed: ${error instanceof Error ? error.message : String(error)}`);
}
```

- [ ] **Step 2: Update the docs**

- `README.md` "Run the real app": after sign-in instructions, state that the app starts with the Vendor policy template published and the gallery offers a sectioned document.
- `docs/getting-started.md`: the app start publishes the bundled template; the app's Documents page has "New from template".
- `docs/operations.md`: the app stack publishes `templates/vendor-policy/1.0.0.yaml` at deployment scope on start; a publish failure is non-fatal and leaves the gallery empty with a hint.

- [ ] **Step 3: Verify the script parses and the docs build**

Run: `node --check scripts/app-stack.mjs`
Expected: no output, exit 0.
Run: `mise run docs-html && mise run docs-check`
Expected: `docs/guide.html is up to date.`

- [ ] **Step 4: Commit**

```bash
git add scripts/app-stack.mjs README.md docs/getting-started.md docs/operations.md docs/guide.html
git commit -m "feat(app-stack): publish the demo template on start"
```

---

### Task 12: Browser proof for the template flow

**Files:**
- Create: `scripts/app-browser.mjs`
- Create: `scripts/app-showcase-e2e.mjs`
- Modify: `scripts/app-two-tab-sync.mjs`
- Modify: `scripts/app-e2e.mjs`

**Interfaces:**
- Consumes: `chromium` from `playwright`; the running stack from `startAppStack`.
- Produces:
  - `scripts/app-browser.mjs` exports `signIn(page, appUrl): Promise<void>` (moved verbatim from `app-two-tab-sync.mjs:38-66`, with its `dexFields` helper).
  - `scripts/app-showcase-e2e.mjs` exports `runShowcaseProof({ appUrl }): Promise<void>`.
  - `app-e2e.mjs` awaits `runShowcaseProof({ appUrl: stack.appUrl })` after `runAppTwoTabSync`, logging `showcase proof: template create + sectioned document + two-tab sync passed`.

- [ ] **Step 1: Extract the sign-in helper**

Move `dexFields` and `signIn` from `scripts/app-two-tab-sync.mjs` into `scripts/app-browser.mjs`; export `signIn`; import it in `app-two-tab-sync.mjs`. No behavior change.

- [ ] **Step 2: Write the showcase proof**

`runShowcaseProof` opens a context and page, calls `signIn(page, appUrl)`, then:

1. Clicks `getByRole('button', { name: 'New from template' })`.
2. Waits for the dialog and a button whose name contains `Vendor policy`; clicks it.
3. Waits for `#template-document-title`; fills `phase1-${unique}`; selects locale `en`; clicks `Create document`.
4. Waits for URL `/\/doc\//`, then for `[data-section-key="finance"]` and `[data-section-key="legal"]`.
5. Waits for the requirements panel containing `Vendor policy` and the status text `Draft`.
6. Types a marker into `[data-section-key="finance"] [contenteditable="true"]`, opens a second page at the same URL, and asserts the marker appears in the second page's body within 5 s.
7. Reloads the first page, waits for the finance section, and asserts the marker persists.

Throw descriptive errors at each failed wait, close both pages and the browser in `finally`, and read the app URL from the argument.

- [ ] **Step 3: Wire it into the e2e**

Import `runShowcaseProof` in `scripts/app-e2e.mjs` and await it after the two-tab proofs inside the existing `try`, before the success line. Keep the existing teardown unchanged.

- [ ] **Step 4: Run the full e2e**

Run: `mise run app:e2e`
Expected: `app e2e: all checks passed` with the four existing proofs plus the showcase proof, no leftover children, and no port collisions.

- [ ] **Step 5: Run the app test suite and commit**

Run: `mise run app:test`
Expected: all Go and app-web tests pass.

```bash
git add scripts/app-browser.mjs scripts/app-showcase-e2e.mjs scripts/app-two-tab-sync.mjs scripts/app-e2e.mjs
git commit -m "test(app-e2e): prove the template and sectioned-document flow"
```

---

## Self-Review

- **Spec coverage:** Phase 1 items 1–6 map to Tasks 1–12 (client, gallery, requirements hook/policies/panel, role gating, template publish, e2e). Phase 1's "no tree" decision is respected. Phases 2–3 are deliberately absent.
- **Step scan:** Each test step lists assertions; each implementation step names files, signatures, and copy source; no step says "handle edge cases" without a named behavior.
- **Type consistency:** `TemplateSummary`/`TemplateDetail`/`RequirementsProjection`/`DocumentRole`/`ReviewStatusEvent` are defined once in `api/types.ts` and imported thereafter; `sectionPolicies`/`blockPolicies` return the editor's own `SectionPolicyMap`/`BlockPolicyMap`.
- **Review Focus:** every listed failure mode has a task test (flat/empty projection, template failures, requirements failure, access failure, blank labels).
- **Proportion:** the plan references sandbox sources for copies rather than transcribing them; only new behavior and test assertions are written out.
