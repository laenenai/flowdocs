# PDF Marks and Comments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A user can select text in the PDF viewer, add a highlight/underline/strikeout or a pin, attach a FlowDoc comment thread to it, resolve it, and see a second session update live, with annotations persisted and included in the document export.

**Architecture:** `pdf_annotations` is a first-class server table scoped to a document and asset, separate from comments. A comment thread may anchor to a PDF annotation through a new `pdf` anchor variant. The package renders annotations from an injected `PdfAnnotationsAdapter`, converts DOM selection to PDF quads, and calls host callbacks for comment threads; it never imports server types. The FlowDoc HTTP adapters are one implementation of the package contracts.

**Tech Stack:** TypeScript, Express, Postgres, React, Vitest, existing `flowdoc` comment/SSE plumbing.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` (Annotations, comments, archive; Text and annotations; End-to-end acceptance)

**Execution prerequisite:** run this plan on the integrated branch after Plans 1a, 1b, 1c, 1d, and 2 are merged. The migration numbers (`0012`, `0013`) assume `0011_pdf_assets.sql` (Plan 2 Task 1) is present. Do not execute it on a pre-merge worktree.

## Global Constraints

- An annotation is `{id, assetId, page, kind, geometry, quote, style, authorId, createdAt, updatedAt}`; `page` is 0-based; geometry is in PDF points.
- `kind` is one of `highlight | underline | strikeout | pin | rect | ink`. Validate on the server; never trust the client.
- Only `comment`-capable roles create, update, or delete annotations. `read` can list. A viewer must receive 403, not a silent no-op.
- An annotation belongs to exactly one document + asset; cross-document and cross-asset access is a 404, never a 403 oracle.
- Annotation bodies/quotes stay in Postgres; SSE events carry identifiers only.
- Text and quotes enter the DOM with `textContent`, never HTML.
- Every task ends with a commit.

## Review Focus

- A hostile annotation payload (non-finite geometry, unknown kind, oversized quads, bad page) fails with a typed 4xx and is never stored.
- A viewer cannot create/update/delete an annotation, and a commenter cannot touch another document's annotation.
- A selection across columns or an RTL run produces quads that cover the selected text, not a bounding rectangle over both columns.
- Zoom and rotation change the annotation position on screen but never the stored PDF-point geometry.
- A comment thread can exist without an annotation and an annotation without a comment; deleting one does not silently delete the other.
- Export/import preserves annotations without letting an imported id or asset reference escape the target document.

---

### Task 1: Add the `pdf` comment anchor end-to-end

**Files:**
- Modify: `packages/server/src/comments-types.ts`
- Modify: `packages/server/src/comments-db.ts`
- Create: `packages/server/src/comments-pdf.test.ts`
- Modify: `packages/react/src/comments/types.ts`
- Modify: `packages/react/src/comments/httpAdapter.ts`
- Modify: `packages/react/src/comments/httpAdapter.test.ts`
- Create: `migrations/0012_comment_pdf_anchor.sql`
- Create: `migrations/0012_comment_pdf_anchor.down.sql`
- Modify: `docs/openapi.json`

**Interfaces:**
- Server and client: `CommentAnchor` gains `{kind: 'pdf'; assetId: string; annotationId: string; page: number}`.
- `CreateCommentThreadInput` gains `annotationId?: string` and `page?: number`, used with `assetId`.
- `patch` updates are unchanged.

- [ ] **Step 1: Write the failing server test**

Create `comments-pdf.test.ts` with a real (test-DB) round-trip: create a thread with `{assetId, annotationId, page: 3}`, list it, assert `anchor` equals `{kind:'pdf', assetId, annotationId, page:3}`; assert `page: -1`, `page: 1.5`, a missing `annotationId`, and an unknown anchor kind are rejected. Assert an image anchor and a legacy text anchor still round-trip.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/comments-pdf.test.ts`
Expected: FAIL because `pdf` is not an accepted anchor.

- [ ] **Step 3: Add the migration and mapping**

Add nullable `annotation_id text` and `page integer` to `comment_threads` (reuse `asset_id`). `anchorOf` maps `anchor_kind === 'pdf'` to the new variant only when `asset_id`, `annotation_id`, and a non-negative integer `page` are present; otherwise fall back to text exactly as the image path does for malformed legacy rows. `createCommentThread` writes the three columns and validates the anchor.

- [ ] **Step 4: Add the client type and parser**

Extend the client `CommentAnchor` union and the SSE/HTTP payload validation to accept and preserve the `pdf` variant. Add a fixture test that a malformed `pdf` anchor is dropped rather than crashing the adapter.

- [ ] **Step 5: Update OpenAPI and run the suites**

Add the anchor variant to the comment schemas. Run:
`npm test -w @lexical-collab/server -- src/comments-pdf.test.ts src/comments-image.test.ts src/comments-db.test.ts`
`npm test -w flowdoc -- src/comments/httpAdapter.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/comments* packages/react/src/comments migrations/0012_* docs/openapi.json
git commit -m "feat(comments): anchor threads to PDF annotations"
```

---

### Task 2: Add the `pdf_annotations` table and CRUD routes

**Files:**
- Create: `migrations/0013_pdf_annotations.sql`
- Create: `migrations/0013_pdf_annotations.down.sql`
- Create: `packages/server/src/pdf-annotations.ts`
- Create: `packages/server/src/pdf-annotations-db.ts`
- Create: `packages/server/src/pdf-annotations.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/tree/route-coverage.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `docs/openapi.json`

**Interfaces:**
- `PdfAnnotationKind = 'highlight' | 'underline' | 'strikeout' | 'pin' | 'rect' | 'ink'`.
- `PdfAnnotationGeometry = {quads?: PdfRect[]; rect?: PdfRect; points?: Array<{x:number;y:number}>}`.
- `PdfAnnotation = {id, assetId, page, kind, geometry, quote, style, authorId, createdAt, updatedAt}`.
- Routes:
  - `GET /api/documents/:id/assets/:assetId/annotations` → `{annotations: PdfAnnotation[]}` (`read`)
  - `POST /api/documents/:id/assets/:assetId/annotations` → `PdfAnnotation` (`comment`)
  - `PATCH /api/documents/:id/assets/:assetId/annotations/:annotationId` → `PdfAnnotation` (`comment`)
  - `DELETE /api/documents/:id/assets/:assetId/annotations/:annotationId` → 204 (`comment`)

- [ ] **Step 1: Write the failing HTTP test**

Cover: a viewer can list and gets 403 on create/patch/delete; a commenter can create and the response `authorId` is the actor (not the client's); a non-finite quad, unknown kind, negative page, page beyond the asset's `page_count`, and a 10,000-quad payload are 400/413 and store nothing; a thread for asset A cannot be read or mutated through asset B or another document (404); soft delete hides the row from list and get.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/pdf-annotations.test.ts`
Expected: FAIL because the module and routes do not exist.

- [ ] **Step 3: Implement the table and validator**

`pdf_annotations(id text pk, document_id text not null references documents(id) on delete cascade, asset_id text not null references document_assets(id) on delete cascade, page integer not null, kind text not null, geometry jsonb not null, quote text not null, style jsonb not null, author_id text not null, created_at, updated_at, deleted_at)`. Index `(document_id, asset_id, deleted_at)`. Validate kind, page (non-negative integer and < `page_count` from `document_assets`), finite geometry, quad count <= 256, quote length <= 8 KiB, plain-object style; reject unknown keys? Keep the stored shape to the four fields plus opaque style.

- [ ] **Step 4: Wire the routes and authorization**

Use the existing document access guard. Resolve the asset by `(document_id, asset_id)` and 404 on mismatch. Set `author_id` from the authenticated actor on create; on patch/delete require the actor to be the author or hold `edit`; always require `comment` at minimum. Register every route in `route-coverage.ts` with the correct capability and update the auth matrix and OpenAPI.

- [ ] **Step 5: Run the suites and commit**

Run:
`npm test -w @lexical-collab/server -- src/pdf-annotations.test.ts src/tree/route-coverage.test.ts src/auth-jwt-mode.test.ts src/openapi.test.ts`
Expected: PASS.

```bash
git add packages/server/src/pdf-annotations* packages/server/src/api.ts packages/server/src/tree/route-coverage.ts packages/server/src/auth-jwt-mode.test.ts docs/openapi.json migrations/0013_*
git commit -m "feat(pdf): persist PDF annotations behind document permissions"
```

---

### Task 3: Convert selection to PDF quads and render the annotation layer

**Files:**
- Create: `packages/react/src/pdf/viewer/selection.ts`
- Create: `packages/react/src/pdf/viewer/selection.test.ts`
- Create: `packages/react/src/pdf/viewer/annotationLayer.tsx`
- Create: `packages/react/src/pdf/viewer/annotationLayer.test.tsx`
- Modify: `packages/react/src/pdf/PdfViewer.tsx`
- Modify: `packages/react/src/pdf/PdfViewer.test.tsx`

**Interfaces:**
- `buildSelectionQuads(input: {chars: PdfTextChar[]; start: number; end: number; page: PdfPageInfo; viewport: PdfViewport}): PdfRect[]`
  - `PdfViewport = {scale: number; offsetX: number; offsetY: number; rotation: number}` in CSS px/points as used by the text layer.
- `PdfAnnotationLayer` props: `{annotations, pageIndex, viewport, activeId, onSelect}`.
- Viewer toolbar gains `highlight`, `underline`, `strikeout`, `pin` buttons (only when `canAnnotate` and an adapter is present) and a delete action for the active annotation.

- [ ] **Step 1: Write the failing selection test**

Given two lines of synthetic chars at different y and two columns at different x, selecting indices that cross a column gap must produce separate quads per line and per column (no bounding rectangle), with coordinates converted from CSS px back to PDF points. Add a rotation-90 case and an RTL run case. Assert the inverse transform round-trips.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/viewer/selection.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement selection and the layer**

Render highlights as absolutely positioned elements inside the world container, using quads; render pins as a small marker at the rect center. Text comes from `textContent`. Never read annotation HTML. Only render annotations for the current page; keep a per-page index. Do not store React state per pointermove.

- [ ] **Step 4: Wire the adapter and toolbar**

On mount and when the asset changes, `adapter.list(assetId, signal)`; subscribe when available and refresh on events. On create, call `adapter.create` with the selection quads and quote; on delete, call `adapter.delete`. Surface failures through the existing `onError` path without crashing the viewer. Add tests with a fake adapter: list-on-open, create-from-selection, delete, refresh-on-subscribe, viewer/no-adapter hides the tools, and a failed create leaves no ghost mark.

- [ ] **Step 5: Run the suites and commit**

Run: `npm test -w flowdoc -- src/pdf/viewer/selection.test.ts src/pdf/viewer/annotationLayer.test.tsx src/pdf/PdfViewer.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf/viewer packages/react/src/pdf/PdfViewer.tsx packages/react/src/pdf/PdfViewer.test.tsx
git commit -m "feat(flowdoc): add PDF selection quads and annotation layer"
```

---

### Task 4: Attach comment threads to PDF annotations

**Files:**
- Modify: `packages/react/src/pdf/types.ts`
- Modify: `packages/react/src/pdf/PdfViewer.tsx`
- Modify: `packages/react/src/pdf/PdfProvider.tsx`
- Create: `packages/react/src/pdf/pdfThreads.ts`
- Create: `packages/react/src/pdf/pdfThreads.test.tsx`
- Modify: `packages/react/src/pdf/PdfViewer.test.tsx`

**Interfaces:**
- `PdfViewerProps` gains `onCreateThread?(input: {annotationId; assetId; page; quote}): Promise<PdfCommentThread>`, `onReplyThread?(threadId, body)`, `onResolveThread?(threadId, resolved)`, and `onOpenThread?(threadId)`.
- The viewer renders a thread panel for the active annotation and badges pins with unresolved counts.
- `PdfProviderValue.comments` maps to the viewer callbacks; the host keeps ownership of the comments adapter.

- [ ] **Step 1: Write the failing test**

Given one PDF thread and one text thread, only the PDF thread for the open asset/page renders as a pin; opening it shows its replies; resolving calls `onResolveThread` with `true`; creating from a fresh highlight calls `onCreateThread` after the annotation is created and passes the new `annotationId`; a failed thread create keeps the annotation and reports the error.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/pdfThreads.test.tsx`
Expected: FAIL because the callbacks and panel do not exist.

- [ ] **Step 3: Implement the panel and creation order**

Create the annotation first, then the thread with its id. If the thread create fails, keep the mark and surface a retry; do not roll back the annotation silently. Deleting an annotation leaves its thread intact but unanchored; the panel says so and offers resolve/delete-thread separately. Escape/html is handled by `textContent`.

- [ ] **Step 4: Run the suites and commit**

Run: `npm test -w flowdoc -- src/pdf/pdfThreads.test.tsx src/pdf/PdfViewer.test.tsx src/pdf/PdfProvider.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf
git commit -m "feat(flowdoc): attach PDF comment threads to annotations"
```

---

### Task 5: Add the FlowDoc HTTP annotation adapter and provider wiring

**Files:**
- Create: `packages/react/src/pdf/httpAnnotations.ts`
- Create: `packages/react/src/pdf/httpAnnotations.test.ts`
- Modify: `packages/react/src/index.ts`
- Modify: `packages/react/src/pdf/PdfProvider.tsx`
- Create: `docs/pdf-annotations.md`

**Interfaces:**
- `createHttpPdfAnnotationsAdapter(options: {baseUrl: string; headers?: HeadersInit | (() => HeadersInit | Promise<HeadersInit>); fetch?: typeof fetch}): PdfAnnotationsAdapter`.
- `PdfProviderValue` gains `annotations?: PdfAnnotationsAdapter`; `loadBytes` and comments are unchanged.

- [ ] **Step 1: Write the failing adapter test**

With a mock `fetch`, assert: list uses `GET .../assets/:assetId/annotations` and the bearer header; create posts the validated body and returns the server object; update patches; delete sends DELETE; a 403 becomes a typed error carrying status; a malformed response is rejected rather than returned; an aborted signal rejects with the abort reason.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/httpAnnotations.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the adapter and export it**

Reuse the comments adapter's header resolution and error type patterns. Never put a token in the URL. Export it from the package entry.

- [ ] **Step 4: Write the integration note**

`docs/pdf-annotations.md` documents the routes, permissions, the `pdf` comment anchor, the create-then-thread order, export shape, and that the adapter is optional and app-owned. Link it from `docs/pdf-integration.md`.

- [ ] **Step 5: Run the suites and commit**

Run: `npm test -w flowdoc -- src/pdf/httpAnnotations.test.ts src/pdf/PdfProvider.test.tsx`
`npm run typecheck -w flowdoc && npm run build -w flowdoc`
Expected: PASS.

```bash
git add packages/react/src/pdf/httpAnnotations* packages/react/src/index.ts packages/react/src/pdf/PdfProvider.tsx docs/pdf-annotations.md docs/pdf-integration.md
git commit -m "feat(flowdoc): add the HTTP PDF annotation adapter"
```

---

### Task 6: Include annotations in the document export

**Files:**
- Modify: `packages/server/src/flowdoc/export-service.ts`
- Modify: `packages/server/src/flowdoc/import-service.ts` (or the archive reader)
- Create: `packages/server/src/pdf-annotations-export.test.ts`
- Modify: `docs/flowdoc-format.md` if it describes the archive entries

**Interfaces:**
- Archive entry `annotations.json`: `{version: 1, annotations: Array<PdfAnnotation & {assetId: string}>}`.
- Export omits soft-deleted rows, caps the entry at the existing export byte budget, and emits a warning rather than failing when the cap is hit.
- Import validates every annotation against the target document's assets, rejects unknown asset ids, and assigns fresh ids? No — preserve ids for round-trip, but reject duplicates and cross-document ids.

- [ ] **Step 1: Write the failing round-trip test**

Export a document with two annotations on one PDF asset, read the archive, assert `annotations.json` has both with geometry/quote/author/timestamps; import into an empty document with the same asset and assert they are restored; import an annotation referencing another document's asset and assert it is rejected with a typed error and no partial write.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/pdf-annotations-export.test.ts`
Expected: FAIL because `annotations.json` is absent.

- [ ] **Step 3: Implement export/import and commit**

Run the focused test plus `src/flowdoc/export-service.test.ts` and `src/flowdoc/import-service.test.ts`.

```bash
git add packages/server/src/flowdoc packages/server/src/pdf-annotations-export.test.ts docs/flowdoc-format.md
git commit -m "feat(pdf): round-trip PDF annotations in the document archive"
```

---

## Verification

Run, in order:

1. `npm test -w @lexical-collab/server` — server suite, including the new annotation/anchor/export tests.
2. `npm test -w flowdoc` — package suite.
3. `npm run typecheck && npm run build` — both packages.
4. `npm run security:check` — no new license or audit finding (the annotation route adds no dependency).

The showcase E2E in Plan 4 is the acceptance test: select text, add a highlight, comment, resolve, second session live, reload persistence, archive round-trip.
