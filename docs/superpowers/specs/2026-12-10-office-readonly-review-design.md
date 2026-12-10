# Read-only Word/PPT review — design

**Date:** 2026-12-10
**Status:** superseded by
`2026-12-10-office-to-pdf-review-design.md` (server-side commercial conversion).
Kept as the record of the client-side Option 2 fallback.
**Scope:** read-only `.docx` and `.pptx` assets with FlowDoc-native comments.
No Office editing, saving, or round-tripping. PDF page thumbnails are a
separate change.

## Intent

FlowDoc review currently works for text and PDF. Teams also receive Word and
PowerPoint files that need review inside the same document, with the same
comment threads, authors, replies, resolve state, and audit trail. Reviewers
should not have to download the file, annotate it in Office, and send it back.

Option 2 was chosen: embed a read-only Office renderer and drive FlowDoc's
review layer over it. Option 1 (render the file and its embedded Office
comments only) is the fallback if FlowDoc-native comments prove too costly.

## Goals

- Accept `.docx` and `.pptx` as document assets.
- Render them read-only in the FlowDoc review surface with page/slide
  navigation, text selection, zoom, find, and thumbnails.
- Let reviewers create FlowDoc threads on Word text or PowerPoint text in
  Phase 1, with replies and resolve. Element comments (images, charts, shapes)
  are Phase 2.
- Show a document-wide comment rail grouped by page/slide, using the same
  stable per-page numbering as PDF.
- Include Office threads in the main FlowDoc comments panel with an action that
  opens the asset at the anchored page/slide.
- Keep existing Office comments visible as read-only "from the file" content;
  do not merge them into FlowDoc threads.
- Round-trip Office assets and anchors through FlowDoc archive export/import.
- Keep the Office file immutable and encrypted at rest.
- Fail closed on hostile OOXML and on unsupported content.
- Reuse the PDF viewer's modal, comment rail, author/reply UI, audit, and
  feature-flag patterns where practical.

## Non-goals

- Editing, saving, or round-tripping DOCX/PPTX.
- Element comments on DOCX images/charts/shapes or PPTX non-text elements
  (Phase 2).
- Comments in repeating DOCX headers/footers. Body, footnote, endnote, and
  text-box stories are in scope; headers/footers are rejected with a clear
  message.
- XLSX, legacy `.doc`/`.ppt`, ODT/ODP, macro-enabled files, or embedded OLE.
- Physical iPad support or a production-readiness claim.
- Replacing the PDF pipeline or converting Office files to PDF.
- Pixel-identical Microsoft Office rendering. Fidelity is measured against a
  reviewed corpus and published as best effort.
- Cross-file anchor migration when an asset is replaced. Assets are immutable;
  a replacement is a new asset with new threads.

## Constraints and security boundaries

### Library

Use `@silurus/ooxml` pinned exactly, initially `0.91.2`. It is MIT, ESM,
Rust/WASM plus Canvas 2D, read-only by design, and exposes the APIs this design
depends on:

- `DocxDocument` / `PptxPresentation` headless engines.
- `DocxScrollViewer.fromDocument` / `PptxScrollViewer.fromDocument`.
- `enableTextSelection` and `onSelectionContextChange`; element selection is
  reserved for Phase 2.
- `collectPageRuns` / `collectSlideRuns` for our own highlight geometry.
- `getSelectionContext()` with DOCX `source`/`paragraphId`/`runIndex` and PPTX
  `slideIndex`/`shapeId`/`elementIndex`/`origin`/`runIndex` locators.
- `comments: {cards: false, markers: false}` so FlowDoc owns the review UI.
- `mode: 'worker'`, `progressiveLayout`, `workerTimeoutMs`, and
  `resourceLimits`.

The package is large (~22.6 MB unpacked), young, and its README states the
codebase is AI-generated. Pin the version, review the license/notices, serve
its WASM from our own origin, and treat upgrades as a security review.

### Server preflight

The asset pipeline currently accepts images and PDF only. Office uploads must
pass a new preflight before storage. Preflight runs in the existing isolated
parse worker and admission queue, with a hard deadline, not inline on the
request event loop. The worker gets the same bounded queue, timeout, crash
containment, and typed busy/timeout errors as PDF parsing; it is generalized
from "PDF parser" to "asset parser" rather than bypassing that control. The
preflight must:

- Sniff ZIP magic, read the central directory, and require
  `[Content_Types].xml` plus exactly one main part:
  `word/document.xml` or `ppt/presentation.xml`.
- Reject CFB/encrypted containers (`D0 CF 11 E0 A1 B1 1A E1`), macro-enabled
  MIME types, `vbaProject.bin`, `vbaData.xml`, ActiveX, OLE objects, and
  embedded packages.
- Reject external relationships except hyperlinks. Hyperlinks are disabled in
  the viewer, so no navigation or external fetch occurs.
- Enforce budgets before parsing XML:
  - compressed upload: 25 MiB
  - archive entries: 4,096
  - one inflated entry: 64 MiB
  - distinct inflated total: 192 MiB
  - compression ratio: 100:1
  - XML depth: 256; entity expansion disabled
- Parse `docProps/app.xml` only as a hint for page/slide counts. Enforce the
  hard limits at runtime: 500 pages, 300 slides.
- Reject malformed archives and unsupported content with typed errors.

Use a bounded SAX parser rather than a DOM parser for preflight. `yauzl` is
already a server dependency for PDF annotation archives; reuse it for the ZIP
index and inflate with explicit byte counters.

### Runtime budgets

- `mode: 'worker'` with `workerTimeoutMs: 30_000` for load and a shorter
  render deadline if the library exposes one.
- If `Worker` or `OffscreenCanvas` is unavailable, fail closed to the
  download-only fallback. Do not silently render on the main thread.
- In worker mode, thumbnails use `renderPageToBitmap` /
  `renderSlideToBitmap` and release each bitmap after encoding.
- `resourceLimits` aligned with the server budgets, not the library defaults.
- One Office engine per open viewer; destroy it on close.
- No external fonts by default. Use installed fonts only; a curated offline
  font pack is a later decision.
- `enableHyperlinks: false`.
- No media playback in Phase 1; reject or display a placeholder for audio and
  video.

### Storage and transport

- Store original bytes encrypted with the existing asset envelope encryption.
- No thumb/medium variants; the viewer renders covers client-side.
- Serve with the OOXML MIME type, `X-Content-Type-Options: nosniff`,
  `Content-Disposition: attachment`, and a restrictive
  `Content-Security-Policy`.
- Audit upload and download like PDF.
- CSP must allow the package's worker and WASM asset paths
  (`worker-src`, `script-src 'wasm-unsafe-eval'`, `connect-src 'self'`).

## Data model

### Assets

Extend `AssetMimeType` with:

- `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
- `application/vnd.openxmlformats-officedocument.presentationml.presentation`

Add `OfficeAssetMetadata`:

```ts
type OfficeAssetMetadata = {
  format: 'docx' | 'pptx';
  pageCountHint: number | null; // DOCX docProps/app.xml <Pages>
  slideCountHint: number | null; // PPTX presentation.xml sldIdLst
};
```

`pageCount` remains the authoritative PDF field. Office counts are hints; the
viewer publishes the authoritative count after layout. Office assets have no
intrinsic page-1 dimensions, so `document_assets.width` and `height` become
nullable for Office rows rather than storing a misleading sentinel.

### Audit

Generalize the PDF-specific audit table to `asset_audit_events` with an
`asset_kind` column (`pdf`, `docx`, `pptx`) and a migration that preserves
existing rows. Upload, download, failure, and comment-anchor actions use the
same table and metrics. Do not fork a second audit table.

### Comments

Add `anchor_kind = 'office'` and a validated `office_anchor jsonb` column.
`asset_id` is reused. `page` stores the resolved zero-based page for DOCX and
zero-based slide for PPTX as a display hint. It is not authoritative: DOCX
pagination depends on host fonts, so the viewer re-resolves the page on open
and re-buckets the rail.

Phase 1 supports text anchors only:

```ts
type OfficeTextAnchor = {
  version: 1;
  format: 'docx' | 'pptx';
  kind: 'text';
  quoteHash: string;
  page: number; // first page/slide; display hint, re-derived on open
  pages: number[]; // pages touched by the selection, for rail grouping
  docx?: {
    source: {story: string; storyInstance: string; path: number[]};
    paragraphId?: string;
    runs: Array<{
      pageIndex: number;
      runIndex: number;
      paragraphId?: string;
      source?: {story: string; storyInstance: string; path: number[]};
    }>;
  };
  pptx?: {
    slideIndex: number;
    shapeId?: string;
    elementIndex?: number;
    origin?: string;
    runs: Array<{runIndex: number; shapeId?: string}>;
  };
  geometry?: {x: number; y: number; width: number; height: number}; // normalized fallback
};
```

Element anchors (DOCX images/charts/shapes, PPTX non-text elements) are Phase
2. The server does not accept `kind: 'element'` in Phase 1.

Rules:

- DOCX: a selection must stay within one story. Multi-paragraph and
  multi-page selections are allowed; store the bounded run locators and the
  page list. Reject cross-story selections and repeating header/footer stories
  with a clear message.
- PPTX: a selection must stay within one slide and one shape. Reject
  cross-shape and cross-slide selections.
- Store at most 64 run locators; the quote is already bounded by the existing
  comment limits.
- ID-based anchors are authoritative. On open, resolve `paragraphId`/`shapeId`
  and run ranges first. If that fails, try quote matching within the same
  story/slide. If that fails, use normalized geometry only to show the thread
  as "approximate." Never silently move a thread to unrelated text.
- Because `page` is re-derived, the rail's page groups and per-page numbers can
  change across host font environments. Thread creation order is the stable
  identity; the number is stable within a resolved page group.
- Orphaned threads stay visible with a warning and a "remove anchor" action.
  They are never deleted automatically.
- `office_anchor` is validated server-side against a closed schema, size cap,
  asset ownership, and MIME/format match. Unknown keys are rejected.

### Archive export/import

Office must round-trip through the FlowDoc archive:

- Add both Office MIME types to the asset extension table and export the
  original bytes.
- Add `lce-office` to `KNOWN_NODE_TYPES`, `NODE_FIELDS`, and `visitNode`, and
  remap its `assetId` on import.
- Add a manifest feature so older readers fail with `UnsupportedFeature`
  instead of silently dropping an Office block.
- Validate `office_anchor` in `comments.json`.
- Fix `features.images` so it is derived from an image MIME type, not from
  "asset is not PDF."
- Preserve asset and thread IDs on import.

### API and adapter

Extend the comment HTTP adapter to parse and serialize `kind: 'office'`.
`CreateCommentInput` gains `officeAnchor?: OfficeTextAnchor`. Existing text,
image, and PDF shapes are unchanged.

### Main comments panel

Office threads appear in the document-wide `CommentsPanel`, labelled with the
asset name and `Word · Page N` or `PowerPoint · Slide N`, with an action that
opens the Office viewer at the anchored page/slide. They have no Lexical mark,
so they never render editor marks; the panel action is the navigation path.
The Office viewer rail shows the same threads. PDF and text behavior is
unchanged.

## Client architecture

### New package

Add `packages/office-viewer` as `flowdoc-office`:

```
src/
  index.ts                 OfficeReviewViewer + styles
  core.ts                  anchor types, comment rail, no CSS
  docx/                    lazy DOCX entry
  pptx/                    lazy PPTX entry
  anchors.ts               selection-context -> anchor, resolve, quote hash
  highlight.ts             collectPageRuns / collectSlideRuns -> rects
  officeThreads.ts         per-page/slide numbering and grouping
```

Dynamic-import the format entry so a DOCX viewer never downloads the PPTX
parser or renderer. The WASM files ship beside the package and are copied into
the viewer build; the host can override URLs for a CDN.

FlowDoc keeps `OfficeNode` (Lexical block), `OfficeExtension`, asset hooks, and
the HTTP comment adapter, and re-exports the viewer API, mirroring the PDF
split.

### Viewer composition

For each format:

1. `DocxDocument.load(bytes)` or `PptxPresentation.load(bytes)` once.
2. `DocxScrollViewer.fromDocument` / `PptxScrollViewer.fromDocument` for the
   detail pane, with text selection enabled. Element selection stays off in
   Phase 1.
3. A left thumbnail rail rendered from the same engine. In worker mode use
   `doc.renderPageToBitmap(i, {width: 160})` /
   `presentation.renderSlideToBitmap(i, {width: 160})`, encode, then close the
   bitmap. Lazy and capped.
4. A right FlowDoc comment rail, grouped by page/slide, with stable numbering.
5. A toolbar with page/slide navigation, zoom, find, thumbnails, and comments.

The built-in Office comment cards and markers stay off. Existing Office
comments appear in a separate read-only "From the file" section, collapsed by
default, showing threads with replies, authors, dates, and resolved state.
Clicking a file comment uses `goToComment()` to reveal it.

The editor block shows a format file card (DOCX/PPTX icon, file name, page or
slide count hint) until the viewer opens. It does not parse the file to render
a cover; covers are only in the viewer's thumbnail rail.

### Creating and showing FlowDoc comments

- `onSelectionContextChange` enables an "Add comment" affordance for text.
- Capture the selection context and store the ID-first anchor plus the quote
  and bounded run locators. Multi-page DOCX selections store the page list;
  PPTX selections must stay within one shape.
- After creating a thread, draw a highlight using `collectPageRuns` /
  `collectSlideRuns` and the stored locators. Clicking a rail row jumps to the
  page/slide, activates the thread, and scrolls the highlight into view.
- Replies, resolve, delete, and live updates reuse the existing comments
  adapter and SSE stream.
- Reuse the PDF rail's mobile bottom sheet, 44px targets, sticky composer, and
  collapse-after-jump behavior.

### Thumbnails

Office thumbnails are part of this viewer, not the separate PDF thumbnail
change. Render at ~160px from the shared headless engine, cache a bounded LRU,
release bitmaps, and render only visible items. The product default is
collapsed; remember the last choice per user.

### Error and unsupported states

- Typed upload errors: malformed archive, unsupported content, macro/OLE,
  external relationship, encrypted, too large, too many pages/slides.
- Viewer errors: load timeout, worker crash, unsupported part, missing font
  fallback, failed thumbnail.
- A failed part renders a placeholder; the rest of the document remains
  reviewable when the library supports it.
- If the Office renderer cannot load, show a download-only fallback with the
  file name and a clear message. Never silently show a blank page.

## Packaging and flags

- `flowdoc-office` package, versioned with `flowdoc-pdf`.
- `OFFICE_REVIEW_ENABLED` default `false`, with separate
  `OFFICE_DOCX_ENABLED` / `OFFICE_PPTX_ENABLED` kill switches.
- Feature flag gates upload, viewer, and comment creation; existing files
  remain downloadable when disabled.
- No npm publish and no production enablement in this change.

## Testing and release gates

### Unit and integration

- Preflight: valid DOCX/PPTX, wrong magic, CFB/encrypted, macro, OLE,
  ActiveX, external relationship, zip bomb, entry/total/depth limits, missing
  main part, malformed XML, oversized page/slide hints.
- Anchor round-trip: DOCX text (single- and multi-page), PPTX text
  (single-shape); cross-story, header/footer, cross-shape, and cross-slide
  rejection; orphan fallback; quote-hash fallback; page re-bucketing when
  pagination changes.
- Comment numbering per page/slide, replies in-thread, resolved threads keep
  numbers.
- Main comments panel: Office threads appear with the right asset/page label
  and open the viewer at the anchor.
- Archive export/import: Office assets, `lce-office` blocks, manifest feature,
  office anchors, ID remapping, and `features.images`.
- Server: MIME sniffing, asset ownership, office anchor validation, audit,
  worker timeout/busy/crash paths.

### Browser proof

- Chromium and WebKit: load DOCX/PPTX fixtures, select text, create a comment,
  reload and re-resolve, reply, resolve, jump from rail, thumbnails, mobile
  sheet.
- Worker mode, CSP, WASM asset paths, and no external network requests.
- Hostile-file suite: the viewer must reject or contain each fixture without
  hanging or crashing the page.

### Visual corpus

Add a reviewed DOCX/PPTX corpus (public or licensed fixtures) covering fonts,
tables, images, headers/footers, footnotes, text boxes, shapes, charts, RTL,
and long documents. This is the Office equivalent of the PDF R4 gate. Until it
passes, Office review is internal-only and production stays disabled.

## Rollout

1. **Spike:** prove the library in a sandbox: worker mode, CSP, text selection,
   anchor capture, re-resolve, highlight, thumbnails, and one hostile file.
2. **Server:** MIME types, preflight, storage, metadata, audit, comments
   schema, validation.
3. **Viewer:** package, modal, document block, Office render, rail,
   thumbnails, mobile.
4. **Hardening:** corpus, browser proofs, hostile suite, accessibility
   transcript, performance budgets.
5. **Flagged internal rollout**, then a release decision. No production claim
   before the corpus and security gates pass.

## Decisions made

- Option 2 now; Option 1 remains the fallback for view-only.
- Phase 1 supports text comments only. Element comments (images/charts/shapes)
  are Phase 2.
- FlowDoc comments are authoritative; existing Office comments are read-only
  and separate. They are not imported into FlowDoc threads in Phase 1.
- DOCX selections may span paragraphs and pages within one story; repeat
  header/footer stories are rejected. PPTX selections must stay within one
  shape and slide.
- `page` is a re-derived display hint, not an identity. Thread creation order
  is stable; numbering is stable within the resolved page group.
- Office threads appear in the main comments panel with an action that opens
  the asset at the anchor.
- Archive export/import is in scope and must round-trip assets, blocks,
  anchors, and IDs.
- Preflight runs in the isolated asset parse worker with a hard deadline.
  Worker/OffscreenCanvas absence fails closed to download-only.
- One engine per viewer, worker mode, offline fonts by default, hyperlinks and
  media disabled.
- The editor block shows a file card, not a parsed cover. Covers are only in
  the viewer rail.
- Find is in Phase 1 because the library exposes it.
- Audit is generalized to `asset_audit_events`.
- PDF page thumbnails are a separate small change.

## Open questions

None blocking. Phase 2 candidates: element comments, importing Office comments,
XLSX, legacy Office/ODT, and a curated offline font pack for closer fidelity.
