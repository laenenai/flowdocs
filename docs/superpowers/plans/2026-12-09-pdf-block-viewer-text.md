# PDF Block, Viewer, and Text Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A PDF uploaded through FlowDoc gets a real page-1 thumbnail, opens a tiled viewer with the real PDFium-WASM engine, and supports text selection, copy, and find, all through the reusable package surface.

**Architecture:** The server accepts and validates PDF assets and stores page metadata. The package gains a lazy `createPdfiumRenderer` adapter that implements the existing `PdfRenderer` contract over `pdfium-wasm`. `PdfNode` and `PdfViewer` consume an injected renderer and asset loader; the viewer internals add a tile scheduler, camera, text layer, and find.

**Tech Stack:** TypeScript, Express, Postgres migrations, `pdf-lib`, React, Vitest, `pdfium-wasm`, `@lexical` none.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` (Reusable surface, Rendering pipeline, Text layer)

## Global Constraints

- PDF inputs are untrusted: 15 MiB and 500 pages maximum; parse with page/time limits.
- Assets remain encrypted and document-scoped; the viewer gets bytes through the adapter only.
- The package must not import FlowDoc server types; `pdfium-wasm` is lazy.
- Text layer uses `textContent`, never HTML.
- Tiles are 512 CSS px; pan/zoom uses a compositor transform; no per-frame React state.
- Every task ends with a commit.

## Review Focus

- A PDF upload over 500 pages or 15 MiB must fail with a typed error, not a worker crash.
- A malformed PDF must fail the upload cleanly and never reach the viewer.
- A document with no PDF block must not load the WASM engine.
- Text selection must not break on proportional fonts, columns, or RTL.
- The viewer must not leak document handles or tile bitmaps on close.

---

### Task 1: Server PDF asset support

**Files:**
- Modify: `packages/server/src/assets-types.ts`
- Modify: `packages/server/src/assets.ts`
- Modify: `packages/server/src/assets-db.ts`
- Create: `migrations/0011_pdf_assets.sql` and `migrations/0011_pdf_assets.down.sql`
- Modify: `packages/server/src/api.ts`
- Create: `packages/server/src/assets-pdf.test.ts`
- Modify: `packages/server/package.json` (`pdf-lib`)

**Interfaces:**
- `AssetMimeType` gains `'application/pdf'`.
- `processPdf(bytes, limits): Promise<ProcessedPdf>` where
  `ProcessedPdf = {bytes, pageCount, width, height, metadata: {mediaBox, cropBox, rotation, userUnit}}`.
- `document_assets` gains `page_count integer` and `pdf_metadata jsonb`.

- [ ] **Step 1: Write the failing upload test**

```ts
test('stores a PDF with page metadata and serves it as an attachment', async () => {
  const pdf = makePdf({pages: 3});
  const created = await upload(DOC, pdf, 'application/pdf');
  expect(created.mimeType).toBe('application/pdf');
  expect(created.pageCount).toBe(3);
  const res = await getAsset(DOC, created.id);
  expect(res.headers['content-disposition']).toBe('attachment');
  expect(res.headers['cache-control']).toBe('no-store');
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/assets-pdf.test.ts`
Expected: FAIL with `UnsupportedImageError` / unknown MIME.

- [ ] **Step 3: Implement MIME detection and PDF processing**

Sniff `%PDF-`; do not trust `Content-Type`. Parse page count and the page-1 MediaBox/CropBox with `pdf-lib` under a page cap and a time budget. Store `width`/`height` from page 1, `page_count`, and `pdf_metadata`. Do not run `sharp` or generate thumb/medium variants for PDFs.

- [ ] **Step 4: Add the migration and DB helpers**

Add nullable `page_count`/`pdf_metadata` to `document_assets`; update `InsertAssetRecord`/`AssetSummary` and `assets-db.ts` selects. Include the down migration.

- [ ] **Step 5: Add limits and negative tests**

Reject malformed PDFs, over 15 MiB, and over 500 pages with typed 4xx errors. Assert images still take the old path.

- [ ] **Step 6: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/assets-pdf.test.ts src/assets-image.test.ts src/api-auth-http.test.ts`
Expected: PASS.

```bash
git add packages/server migrations
git commit -m "feat(assets): accept PDF assets with page metadata"
```

---

### Task 2: `createPdfiumRenderer` adapter

**Files:**
- Create: `packages/react/src/pdf/pdfiumRenderer.ts`
- Create: `packages/react/src/pdf/pdfiumRenderer.test.ts`
- Modify: `packages/react/src/index.ts`
- Modify: `packages/react/package.json` (`pdfium-wasm`)

**Interfaces:**
- `createPdfiumRenderer(options?: {loadModule?: () => Promise<PdfiumModule>}): PdfRenderer`.
- Returns a `PdfRenderer` whose `open(bytes)` implements the existing `PdfDocumentHandle` (`pageCount`, `pageInfo`, `renderTile`, `textPage`, `close`).

- [ ] **Step 1: Write the failing adapter test**

```ts
test('maps the wasm facade to the renderer contract', async () => {
  const renderer = createPdfiumRenderer({loadModule: async () => fakeModule});
  const handle = await renderer.open(new Uint8Array([1]));
  expect(handle.pageCount()).toBe(2);
  expect(await handle.pageInfo(0)).toMatchObject({widthPt: 612});
  await handle.close();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/pdfiumRenderer.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the lazy adapter**

Dynamic `import('pdfium-wasm')` only inside `open`/the module loader. Map `page_info`, `render_tile` (RGBA to `ImageData`), and `text_page` to the contract. `close` releases the document exactly once. Never import the engine at module top level.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/pdfiumRenderer.test.ts`
Expected: PASS.

```bash
git add packages/react/src/pdf packages/react/src/index.ts packages/react/package.json
git commit -m "feat(flowdoc): add lazy PDFium renderer adapter"
```

---

### Task 3: Wire the block thumbnail and viewer

**Files:**
- Create: `packages/react/src/pdf/PdfProvider.tsx`
- Modify: `packages/react/src/pdf/PdfNode.tsx`
- Modify: `packages/react/src/pdf/PdfViewer.tsx`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/types.ts`
- Create: `packages/react/src/pdf/PdfProvider.test.tsx`

**Interfaces:**
- `PdfProvider` value: `{renderer: PdfRenderer, loadBytes(assetId, signal), annotations?, comments?, canAnnotate}`.
- `CollaborativeEditorProps.pdf?: PdfProviderValue`.
- `PdfNode` opens `PdfViewer` with the provider value; thumbnail uses `assets.pdf.loadThumbnail` or renders page 1 once and caches it.

- [ ] **Step 1: Write the failing integration test**

```tsx
test('opens the viewer with the injected renderer and loads bytes once', async () => {
  render(<EditorWithPdf pdf={{renderer: fakeRenderer, loadBytes: loadBytesSpy}} />);
  fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(loadBytesSpy).toHaveBeenCalledWith('asset', expect.any(AbortSignal));
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/PdfProvider.test.tsx`
Expected: FAIL because the provider/prop do not exist.

- [ ] **Step 3: Implement the provider and wiring**

Add the context and prop; pass it through `PdfNode` to `PdfViewer`. Thumbnail rendering must be lazy and must not block the editor. Keep zero-config behavior unchanged.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/PdfProvider.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf packages/react/src/CollaborativeEditor.tsx packages/react/src/types.ts
git commit -m "feat(flowdoc): wire the PDF block to the viewer and renderer"
```

---

### Task 4: Tile scheduler and camera

**Files:**
- Create: `packages/react/src/pdf/viewer/tileScheduler.ts`
- Create: `packages/react/src/pdf/viewer/camera.ts`
- Create: `packages/react/src/pdf/viewer/tileScheduler.test.ts`
- Create: `packages/react/src/pdf/viewer/camera.test.ts`
- Modify: `packages/react/src/pdf/PdfViewer.tsx`

**Interfaces:**
- `TileScheduler({tileSize=512, maxTiles=200})` with `visibleTiles(pageInfo, viewport, scale)`, `prioritize`, and LRU eviction.
- `Camera` with `setViewport`, `pan`, `zoomAt`, `settle`.
- `PageTopology` (or equivalent) selecting `tiles | full-page-slice` per page from a measured/declared per-page tile cost.

**M0 topology constraint (binding, from `reports/pdfium-wasm-tile-experiment.json`):**
512 px tiling passes the aggregate `<16 ms` budget (13.717 ms p95) but is not sufficient for image-heavy pages: `un-wpp-2024` (42 ms) and `image-png-large` (33 ms) are decode-bound at both 512 and 256 px, and one full-page render plus client-side slicing measured 4.35x/7.03x cheaper than 20 per-tile re-renders. `sec-edgar-annual-report` is fill-bound (24.9 ms at 512, 8.0 ms at 256). The scheduler must therefore support two topologies: 512 px tiles by default, and a full-page render sliced client-side for a page whose measured tile p95 exceeds 16 ms (or an explicit `PdfAssetMetadata` hint). Do not retain a full-page device buffer and a large tile grid for the same page; a full-page buffer is ~48 MB at 4000x3000. Add a test for topology selection and a measurement note for `sec-edgar`.

- [ ] **Step 1: Write the failing scheduler test**

```ts
test('returns visible tiles first and evicts beyond the cap', () => {
  const s = new TileScheduler({tileSize: 512, maxTiles: 4});
  const tiles = s.visibleTiles(page(612, 792), {x: 0, y: 0, w: 800, h: 600}, 2);
  expect(tiles[0]).toMatchObject({level: 1, row: 0, col: 0});
  expect(s.size).toBeLessThanOrEqual(4);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/viewer/tileScheduler.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement scheduler and camera**

Compute tiles in PDF points from the device viewport and scale; cache `ImageBitmap`/`ImageData`; evict LRU. Camera writes one transform per animation frame; no React state per pointermove.

- [ ] **Step 4: Mount the layers in the viewer**

Canvas tiles, text layer, and annotation layer in one transformed container; render visible pages only; re-render sharp tiles after settle. Select the topology per page (tiles vs full-page + slice) per the M0 constraint above, and release the buffer that is not in use.

- [ ] **Step 5: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/viewer/tileScheduler.test.ts src/pdf/viewer/camera.test.ts src/pdf/PdfViewer.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf
git commit -m "feat(flowdoc): add PDF tile scheduler and camera"
```

---

### Task 5: Text layer and find

**Files:**
- Create: `packages/react/src/pdf/viewer/textLayer.ts`
- Create: `packages/react/src/pdf/viewer/find.ts`
- Create: `packages/react/src/pdf/viewer/textLayer.test.ts`
- Create: `packages/react/src/pdf/viewer/find.test.ts`
- Modify: `packages/react/src/pdf/PdfViewer.tsx`

**Interfaces:**
- `buildTextSpans(chars: PdfTextChar[], viewport): TextSpan[]` with `text` and `left/top/width/height` in CSS px.
- `findMatches(pages: string[], query: string): FindMatch[]` with page and range.

- [ ] **Step 1: Write the failing text-layer test**

```ts
test('builds positioned spans in reading order without HTML', () => {
  const spans = buildTextSpans([{unicode: 65, x: 10, y: 20, w: 6, h: 12, size: 12, dir: 0}], viewport);
  expect(spans[0].text).toBe('A');
  expect(spans[0].left).toBeGreaterThan(0);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/viewer/textLayer.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the text layer and find**

Render transparent absolutely-positioned spans with `textContent` so native selection/copy works; build a per-page text index from `textPage`; `findMatches` is case-insensitive and returns page/range; highlight with the CSS Custom Highlight API.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/viewer/textLayer.test.ts src/pdf/viewer/find.test.ts src/pdf/PdfViewer.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf
git commit -m "feat(flowdoc): add PDF text layer and find"
```
