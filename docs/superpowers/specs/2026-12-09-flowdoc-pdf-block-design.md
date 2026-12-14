# FlowDoc PDF block with in-place review

- **Status:** Draft for review
- **Date:** 2026-12-09
- **Scope:** A PDF block in the FlowDoc editor, backed by a PDFium-WASM viewer.
  It reuses FlowDoc assets, comments, permissions, and live delivery. Text
  extraction to FlowDoc format is explicitly out of scope for v1.

## Intent

Let a FlowDoc document embed a PDF as a block that shows its first page as a
thumbnail. Clicking the block opens a high-fidelity in-browser viewer where
people read, search, select, copy, highlight, and comment, together and live.
The PDF is reviewed where it lives in the document; nobody has to download it
and open Acrobat.

The viewer uses PDFium compiled to WASM because quality is the point: correct
rendering of complex documents, CJK and RTL text, transparency, gradients, and
colors, with a text layer faithful enough for real reading and search.

## Goals

- A `pdf` block that renders a first-page thumbnail, degrades to a file icon,
  and survives archive export/import like any other asset block.
- A modal viewer with smooth zoom/pan, tiled rendering, page virtualization,
  a real text layer, selection, copy, and find within the PDF.
- Highlights, underlines, strikeouts, region pins, rectangles, and ink, with
  threaded comments attached to marks.
- Comments appear in the existing FlowDoc comments panel and inbox, with the
  existing permissions, mentions, resolve, and SSE live updates.
- Correct anchors in PDF user space, resilient to zoom, re-layout, and viewer
  upgrades.
- A reproducible corpus built from generated and permissively licensed public
  PDFs, with no customer data.
- A reusable `PdfViewer`, `PdfExtension`, and adapter contracts in the
  `flowdoc` package, so any host can embed PDF review without the FlowDoc
  server or this repository's data model.
- The Go BFF showcase as the reference integration and demo: a PDF review page,
  a sample document, and an end-to-end proof that a third-party app can adopt
  it.
- A production security gate appropriate to untrusted PDF rendering: CSP and
  headers, worker isolation, active-content policy, resource caps, supply-chain
  provenance, audit, and an incident kill switch.
- End-to-end acceptance through the Go showcase in Chromium and WebKit, on top
  of unit, integration, and security layers.

## Non-goals

- Extracting PDF text into editable FlowDoc content. That is a later, separate
  ingestion project with its own design.
- Indexing PDF text in FlowDoc's document-wide search. v1 search is inside the
  open viewer only.
- Editing PDF content, filling forms, signatures, or redaction.
- PDF export in v1; the FlowDoc archive is the deliverable. Live, editable PDF
  annotations are out of scope entirely.
- Documents above 15 MiB or 500 pages, scans, CAD, and print-critical files.
- A standalone hosted product. The `PdfViewer` component must be reusable, but
  v1 does not ship a separate app.
- Replacing the existing image annotation path; images keep their current
  block, lightbox, and pins.

## Anti-goals

- A second comment system, a second permission model, or a second asset store.
- A server-side PDF rendering service just to make thumbnails.
- Marks that drift after zoom, rotation, or a viewer upgrade.
- A block that loads a 2.7 MB engine for every document on first paint.
- Any test corpus containing personal or customer data.

## Constraints

- FlowDoc editor is Lexical; blocks are decorator nodes, following
  `ImageNode`.
- Assets are encrypted and fetched through `AssetsContext`; the viewer never
  talks to object storage directly.
- Comment bodies, authors, and permissions live in Postgres behind the comments
  API. Live delivery is SSE, not Yjs, per the live-comments decision.
- PDFium is BSD-3-Clause and must be built from source for WASM. MuPDF is
  excluded by its license.
- Desktop-first: Chrome, Edge, Firefox, Safari. iPad is a fast follow.
- Document envelope: born-digital PDFs, under 500 pages and **15 MiB per
  file**, the existing asset cap. A larger cap is a separate upload-path
  project, not a hidden change here.

## Approaches considered

**A. PDF.js in a worker.** Cheapest path, Apache licensed, text layer and find
for free. Rejected as primary: it cannot meet the fidelity bar on complex
documents. Retained as a reference point, not a funded fallback.

**B. PDFium to WASM behind a thin Rust facade.** Chosen. Best available
browser fidelity, permissive license, text extraction APIs that can back a real
text layer. Costs about 2.7 MB gzipped, roughly 2× native CPU, a font payload
decision, and a build pipeline.

**C. Convert PDFs to image tiles and OCR text.** Rejected. Users need search,
select, and copy; OCR would be applied to born-digital text, adding errors and
cost while losing exact text.

**Decision:** B, with an M0 gate judged on generated and public documents. If
the toolchain cannot meet the bar, stop and revisit with measurements; do not
quietly ship PDF.js at lower fidelity.

## What already exists and gets reused

| Need | Existing piece |
| --- | --- |
| Block that fetches an encrypted asset and shows a thumbnail | `ImageNode`, `AssetImage`, `AssetsContext`, asset variants |
| Click-to-open overlay with focus trap | `ImageLightbox` |
| Threads with mark ids and anchors | `CommentThread`, `CommentAnchor`, comments adapter |
| Document-level permissions and capabilities | comments API, `canComment`, document ACL |
| Live comment delivery | Designed as SSE `/api/documents/:id/comments/events`; **not built yet** — this project builds it |
| Comment bodies and replies | Postgres `comment_threads`, comments API |
| Archive export/import of blocks and comments | FlowDoc archive builder and `comments.json` validator; currently image-only, so this project extends it |

The PDF work adds a `PdfNode`, a `PdfViewer`, a PDF anchor variant, a
`pdf_annotations` table, a PDF upload path, and a shared PDF render worker. It
does not duplicate any of the rows above.

## Reusable surface

The PDF capability ships in the public `flowdoc` package. The FlowDoc app and
the Go showcase are consumers, not owners, of the API.

**Public exports (main entry, lazy engine):**

```ts
// components
PdfViewer, PdfNode, PdfThumbnail, PdfUploadPlugin
$createPdfNode, $isPdfNode, PdfExtension
INSERT_PDF_COMMAND, PDF_ACCEPT, DEFAULT_MAX_PDF_BYTES

// types
PdfViewerProps, PdfNodePayload, SerializedPdfNode, PdfAssetMetadata,
PdfAnnotation, PdfAnnotationAnchor, PdfAnnotationKind, PdfAnnotationGeometry,
PdfAnnotationStyle, PdfCommentAnchor, PdfCommentThread

// adapters
PdfAnnotationsAdapter, PdfRenderer, PdfRendererFactory
```

**Host contracts (all optional, all injectable):**

- `AssetsConfig` stays the single asset gateway. It gains an optional
  `pdf?: {metadata(assetId, signal), loadBytes(assetId, signal)}` and
  `AssetSummary` gains optional `pageCount` and `pdfMetadata` (MediaBox,
  CropBox, rotation, UserUnit). Upload remains `upload(file)`.
- `PdfAnnotationsAdapter` is separate from `CommentsAdapter`:
  `list`, `create`, `update`, `delete`, optional `subscribe`. Bare marks use it.
- `CommentsAdapter` gains optional `subscribe` and a `{kind: 'pdf'}` anchor.
- `PdfRenderer` is injected. The default is `createPdfiumRenderer()`, which
  lazy-loads the WASM module; a host can supply a different engine or a test
  double. The package never imports FlowDoc server types, routes, or tables.
- `PdfViewer` works with a plain source:
  ```ts
  <PdfViewer
    source={{assetId, title, pageCount, metadata}}
    loadBytes={(signal) => assets.pdf.loadBytes(assetId, signal)}
    annotations={adapter}
    comments={commentsConfig}
    canAnnotate={canComment}
    onClose={...}
  />
  ```

**Rules that keep it reusable:**

- No `document_assets`, `comment_threads`, `pdf_annotations`, FlowDoc route, or
  tree-grant type inside the viewer core. Those live behind adapters and in the
  app/server.
- The engine is lazy: a document with no PDF block never downloads it.
- The block is optional. `PdfExtension` can be included or omitted by a host,
  and `CollaborativeEditor` gains an `extensions`/`nodes` injection point so a
  host does not fork the package.
- Public CSS is `lce-pdf-*` plus the existing `--lce-*` variables; no host
  depends on internal DOM selectors.
- The package is ESM-only today; a CJS build is not required for v1, but the
  integration guide states it.

## Go showcase

The Go BFF showcase (`apps/flowdoc-app`) is the reference integration and the
demo third parties copy:

- A `/pdf` route (or a PDF block in a seeded document) that uses only the
  public `flowdoc` API: upload a PDF, show the first-page thumbnail, open the
  viewer, select text, add a highlight and comment, resolve it, and see a
  second session update live.
- The sample document is generated by the safe corpus pipeline, not a customer
  file.
- The BFF mints a document-scoped token for PDF asset reads, annotation routes,
  and the comments SSE path. The current tree-only assumption must not block a
  standalone PDF document; the token source gets an explicit PDF/comments
  branch.
- `docs/pdf-integration.md` explains the package, adapters, server
  responsibilities, CSP/worker requirements, and the showcase as the worked
  example. The package README links to it.
- The showcase is covered by CI: Go tests, app-web tests, and a browser E2E.

## Production security gate

Untrusted PDF rendering is a security boundary. The following are release
requirements, not follow-ups:

- **Isolation.** Parse and render in a dedicated worker with no DOM, no
  cookies, no storage credentials, and no network. Serve the worker with
  `connect-src 'none'`. Terminate and replace the worker on panic, OOM, or a
  resource breach; never share worker state across documents.
- **CSP and headers.** Document policy:
  `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src <api/SSE origins>; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`.
  Add `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
  `Permissions-Policy`, and HSTS at ingress. Add COOP/COEP only if the engine
  uses threads or `SharedArrayBuffer`; then prove it on Safari first.
- **Active content.** Disable embedded JavaScript, Launch/URI actions,
  embedded files/attachments, XFA, and external streams. Verify the PDFium
  build flags; add malicious fixtures that assert they do not execute.
- **Resource caps.** Enforce the 15 MiB file cap, 500 pages, maximum page area,
  decoded-stream and object-count/depth limits, CPU/time budget, and a 400 MB
  worker memory ceiling. Breach means a typed error and a fresh worker.
- **Upload validation.** Sniff `%PDF-` at offset 0, then parse with `pdf-lib`
  under the page and time limits. `PDFDocument.load` parses the xref/trailer
  (and may repair a damaged one), rejects files it cannot load, and rejects
  encrypted files; a failure is a typed 415 and nothing is stored. Do not check
  `Content-Type` to decide the type. Put the PDF parse on the expensive limiter
  with a per-actor quota.
- **Serving.** Do not let a PDF render inline on the app origin by default.
  Use `Content-Disposition: attachment` for downloads and `Cache-Control:
  no-store` for sensitive bytes, or a dedicated viewer origin. The thumbnail
  cache is ciphertext at rest under a per-device key, cleared on logout.
- **Text and annotations.** Insert PDF text with `textContent`, never HTML.
  Escape annotation quotes and labels. Add XSS fixtures with hostile text.
- **Supply chain.** Pin the PDFium revision and SHA-256, keep the build
  reproducible, ship PDFium and font licenses, run `cargo audit`, keep the
  license allowlist current, generate an SBOM, and run the release checks in
  CI rather than manually.
- **Audit and observability.** Record upload, view, download, annotation
  create/update/delete, and worker failure with actor, document, asset, result,
  and request id — identifiers only, never content. Add metrics for parse
  failures, worker crashes, OOM, and CSP violations.
- **Kill switch.** A runtime feature flag disables PDF blocks and the viewer
  and clears caches without a deploy.

A short PDF/WASM threat model and data-classification note lands with the
feature; the existing `docs/SECURITY.md` gains a PDF section.

## End-to-end acceptance

Four layers, all in CI:

1. **Rust/WASM:** `cargo test` and `wasm-pack build`; the Node harness renders
   and extracts text from the gate corpus; WebKit worker probe.
2. **Package:** Vitest for the viewer shell, thumbnail, annotation overlay,
   adapters, and extension injection, with a mocked renderer; no real WASM in
   jsdom.
3. **Server:** integration tests for PDF upload/metadata, annotations,
   comments SSE, permissions, and archive round-trip.
4. **Showcase E2E:** a Playwright-based `scripts/pdf-e2e.mjs` (Chromium and
   WebKit) using the isolated app stack:
   sign in, create a document, upload the sample PDF, see the thumbnail, open
   the viewer, select and copy text, search, add a highlight and comment,
   resolve it, verify a second session receives the SSE update, reload and
   verify persistence, and verify the archive round-trip at the service layer
   if the public archive routes remain removed.

The release gate runs the main CI, the PDF/WASM job, the PDF E2E job, Go BFF
tests, and the security checks. A red PDF CI job blocks the feature.

## Architecture

```
FlowDoc editor
  └─ PdfNode (DecoratorNode, assetId + page-1 aspect)
       ├─ PdfThumbnail ── shared PDF worker (page 1 → cached image)
       └─ PdfViewer (modal)
            ├─ Viewer core (TS): camera, tiles, page virtualization
            ├─ TextLayer (DOM spans, selection, find)
            ├─ AnnotationLayer (marks, pins)
            └─ shared PDF worker (PDFium-WASM + Rust facade)

Comments: comments adapter → Postgres → SSE (built here) → panel/inbox
Assets:   existing AssetsContext (encrypted) → bytes → worker
```

### The block

`SerializedPdfNode` stores only references and layout hints, never bytes:

```ts
type SerializedPdfNode = {
  assetId: string;
  title: string;
  pageCount: number | null;
  width: number | null;   // page-1 aspect for layout before render
  height: number | null;
  thumbnailVersion: number;
};
```

- Insertion mirrors image upload through a `PdfUploadPlugin`, but uses a
  PDF-aware asset path: `application/pdf` is added to the asset MIME allowlist
  and archive extension table, and the existing 15 MiB cap applies. On upload
  the server reads page count and the page-1 MediaBox with a non-rendering
  parser (`pdf-lib`), stores them on the asset, and the client inserts the
  node. If parsing fails, the upload is rejected with the typed 415 and no
  asset is stored; 612×792 fallback dimensions apply only when the document
  parses but the page-1 box data is unreadable or degenerate.
- Rendering mirrors `AssetImage`: measure the column, cap the width, show a
  skeleton, then the thumbnail. A missing asset or failed render must not break
  the document.
- Keyboard and screen-reader behavior: the block is one focusable button named
  "Open <title>, PDF, N pages"; Enter/Space opens the viewer.

### Thumbnail

- Rendered client-side from page 1 by the same worker and engine, at about
  1200 px on the long edge. No server PDF engine in v1.
- Cached in IndexedDB keyed by asset id, page, target size, and renderer
  version. The client never receives the asset DEK, so the cache is encrypted
  with a **per-device, non-extractable WebCrypto key** (AES-GCM) and cleared on
  logout and asset deletion. This is local-at-rest hygiene, not the asset's
  end-to-end guarantee; the doc says so rather than overclaiming.
- Lazy: the engine loads only when a PDF block approaches the viewport. A
  document with no PDF block never pays the download.
- A server-generated `pdf_thumb` variant is a later optimization if first-view
  latency or multi-device cost demands it. It is not on the critical path.

### Viewer

- Opens in a modal reusing `ImageLightbox` behavior (focus trap, Escape,
  backdrop close, full-screen toggle). The underlying document stays mounted.
- One shared render worker per open viewer; PDFium is not thread-safe.
- Tiles: 512 CSS px, visible tiles first, separate LOD levels, LRU cache.
  Pan/zoom is a single compositor transform; sharp tiles replace the preview
  after the gesture settles.
- Text layer: transparent DOM spans over the canvas, from PDFium character
  boxes, in PDFium reading order. This is the selection, copy, and
  accessibility surface; the canvas is `aria-hidden`.
- Find: viewer-local search across all pages (index built from extracted text),
  with result navigation and CSS Custom Highlight. FlowDoc's own find does not
  see inside the PDF in v1.
- Page virtualization keeps only nearby pages mounted; memory budget enforced
  by the tile cache, not by hope.
- No native browser PDF plugin and no iframe; the app controls the experience.

### Annotations and comments

- Geometry is stored in **PDF user space points** (1/72 inch, origin
  bottom-left, y-up) plus page index, with a snapshot of MediaBox/CropBox,
  rotation, `UserUnit`, document asset hash, text-layer hash, and extractor
  version. Rotation and zoom are never baked into stored geometry.
- Mark types v1: text highlight, underline, strikeout, region pin, rectangle,
  ink. Text marks store quads; region marks store a rect; ink stores a polyline
  with pressure.
- A mark is a first-class `pdf_annotation`; a comment thread is optional. A
  bare highlight is valid, and "Add comment" creates a thread linked to it.
- Text marks also carry a `TextQuoteSelector` with prefix/suffix. If the asset
  changes, a confidence-ranked cascade re-anchors: structure, quote in page,
  fuzzy quote, orphan. Orphans surface as "needs attention", never silently
  move.
- Comments are the existing FlowDoc threads: same panel, mentions, resolve,
  permissions, and SSE events. A PDF thread's anchor is
  `{kind: 'pdf', assetId, annotationId, page}`.
- Creating a comment and its mark is one server transaction, so a thread and
  its geometry cannot drift. This mirrors the text-comment create path.

### Data model

Reuse, extend, and add one table:

```sql
-- existing; gains a nullable link to the PDF mark
-- comment_threads(id, document_id, quote, body, author_id, author_name,
--   author_color, anchor_kind, asset_id, asset_x, asset_y, block_id,
--   resolved, created_at, updated_at)
ALTER TABLE comment_threads
  ADD COLUMN pdf_annotation_id uuid;

CREATE TABLE pdf_annotations (
  id uuid PRIMARY KEY,
  document_id text NOT NULL,
  asset_id text NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
  page integer NOT NULL,
  kind text NOT NULL,                 -- highlight | underline | strikeout
                                      -- | pin | rect | ink
  geometry jsonb NOT NULL,            -- quads/points/rect in PDF user space
  quote text NOT NULL DEFAULT '',
  style jsonb NOT NULL DEFAULT '{}',
  author_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX pdf_annotations_document_asset
  ON pdf_annotations(document_id, asset_id) WHERE deleted_at IS NULL;
CREATE INDEX comment_threads_pdf_annotation
  ON comment_threads(pdf_annotation_id) WHERE pdf_annotation_id IS NOT NULL;
```

- `comment_threads.anchor_kind = 'pdf'` for PDF threads; `asset_id` and
  `block_id` are already there.
- API additions: `GET/POST/PATCH/DELETE
  /api/documents/:id/pdf-annotations`, scoped by document and validated against
  the asset's page count. Comment create accepts a mark payload and returns the
  thread plus its annotation.
- The FlowDoc archive gains the new block type and PDF anchors in
  `comments.json`; the validator must reject anchors whose asset or page is
  missing, exactly as it does for images.
- No new Yjs document. Geometry is Postgres-of-record, consistent with the
  existing decision that comment content does not live in the CRDT. Geometry
  updates broadcast as SSE events, and clients refetch the affected
  annotation.

### Archive and compatibility

The archive path is currently image-only, so this project extends it
deliberately:

- Add `application/pdf` to `AssetMimeType`, the extension table, the
  export-service branch, and the importer's non-image path. PDF bytes are
  stored as-is; `processImage` is not run on them.
- Add `lce-pdf` to `KNOWN_NODE_TYPES`, `NODE_FIELDS`, and `visitNode`, and
  remap its `assetId` in `plan.ts` exactly as `lce-image` is remapped.
- Add `features.pdfs` to the manifest, derived from PDF assets. Keep
  `formatVersion: 1`; a reader that does not know `pdfs` must fail cleanly with
  `UnsupportedFeature`, not half-open the archive.
- Add an `annotations.json` file with its own validator, remap, and import
  transaction, carrying every `pdf_annotation` including bare marks. Comment
  threads reference annotations by id. Add `features.pdfAnnotations`.
- `document_assets` gains `page_count` and `pdf_metadata jsonb`; existing
  `width`/`height` hold page-1 dimensions, with 612×792 as the fallback only
  when the document parses but the page-1 box data is unreadable or degenerate.
  An unparseable PDF is rejected at upload with the typed 415 and never stored.
- **Live client skew:** an older client has no `PdfNode` and will reject the
  serialized block. Ship a generic unknown-block fallback first — it preserves
  the node JSON and renders a file icon — and enable PDF blocks behind a
  feature flag only after that fallback is deployed. A client older than the
  fallback gets a clean document error, not a corrupted save.

### Annotation data access

- Add a `PdfAnnotationsAdapter` (`list`, `create`, `update`, `delete`,
  optional `subscribe`) separate from `CommentsAdapter`. Bare marks cannot go
  through the comment adapter, and mixing the two would break embedders.
- Extend the thread type: `CommentAnchor` gains
  `{kind: 'pdf', assetId, annotationId, page}`; `isPdfThread` mirrors
  `isImageThread`, and the comments panel filters it the same way.
- `CreateCommentInput` gains `pdfAnnotationId`, or a mark payload the server
  creates in the same transaction. "Mark + thread" is atomic server-side; the
  client does not sequence two writes.
- The annotations adapter is optional, like the image annotations context. A
  host without a comments backend still renders PDFs and their marks
  read-only, with no annotate action.

### Permissions and live delivery

- Viewing requires the existing `read` capability.
- Creating, editing, or deleting marks and comments requires the `comment`
  capability. Viewers see marks and pins but get no annotate action.
- Resolve/delete follow the existing comment capabilities.
- Live changes use the comments SSE stream that **this project builds** (ADR
  0008 is currently Proposed). Extend it with `annotationId` and annotation
  mutation kinds; comment-only and annotation-only writes both emit. Events
  carry identifiers only, never bodies or geometry.
- Optimistic local updates: a mark appears immediately, and a rejected write
  rolls back with a visible error.

### Text extraction (deferred)

There is no extraction code in v1. The seam is deliberate: an external process
can later consume the original asset and produce a FlowDoc import artifact
(headings, paragraphs, tables), run by an operator, with its own quality and
provenance rules. The PDF block stays the review surface; conversion is a
separate action on a separate document.

Because extraction is deferred, FlowDoc's main search does not index PDF text.
The viewer's own find is the only cross-page search on PDFs in v1. This is a
known limitation, stated in the UI.

## Corpus and provenance

Sensitive customer documents are never used. The gate is built from two tiers:

**Tier 1 — generated, fully controlled (the M0 gate).**
- Synthetic DOCX, PPTX, and XLSX converted with LibreOffice headless: text
  documents, decks, spreadsheets with charts, tables, and long page counts.
- Image-to-PDF from synthetic images and public-domain photography.
- Deliberate stress cases: CJK, Arabic, and Hebrew with Noto fonts; rotated
  pages; CropBox differing from MediaBox; transparency; gradients; CMYK; 500
  pages; malformed and truncated files (qpdf/hex edits).
- Synthetic "scans": rasterize a generated PDF, then re-wrap it as an
  image-only PDF, so scan-like inputs are exercised without third-party data.

**Tier 2 — public and permissively licensed.**
- US federal material (GovInfo), SEC EDGAR filings, IRS forms, World Bank, UN,
  and WHO reports.
- Open test suites (PDF.js, PDFium, veraPDF) where their terms allow; keep a
  fixture local if redistribution is unclear.
- Each fixture gets a provenance row: source URL, license or public-domain
  status, retrieval date, SHA-256, and a note on why it is in the corpus.
- **No court, land, property, medical, or personnel records**, even when
  "public": they routinely contain names, addresses, signatures, and sometimes
  SSNs. If a document like that is ever needed, redact it and record the
  redaction.

**Local-only harness.** A script runs the same fixtures plus optional real
documents on the developer's machine and reports only pass/fail metrics and
timings. Files never leave the machine. This is the escape hatch for testing a
sensitive document without adding it to the corpus.

**M0 gate.** About 30 fixtures, with 5–10 designated gate documents. Pass means
no visible rendering defects, no missing glyphs, correct text order, and
working search/select/copy on every page. Public suites become regression
fixtures after the gate.

## Performance budget

| Metric | Target |
| --- | --- |
| Thumbnail visible, block near viewport, warm cache | < 300 ms |
| First page in viewer, warm engine | < 1.0 s |
| First page in viewer, cold engine | < 3.0 s |
| Tile render p95, 512 px | < 16 ms |
| Pan/zoom main-thread work | p95 <= 16.7 ms, no frame > 50 ms |
| Ink input-to-paint | < 16 ms |
| Text layer ready after page paint | < 100 ms |
| Viewer find, first result, 500 pages | < 150 ms |
| Comment/pin fan-out latency p95 | < 250 ms |
| Memory, 500-page document, desktop | < 400 MB |
| Memory, iPad Safari (fast follow) | < 200 MB, no tab kill |

Long Animation Frames is Chromium-only, so the viewer ships its own
requestAnimationFrame delta histogram and reports p95/max per gesture.

## Quality bar

- Visual diff against native PDFium at the same revision on gate documents and
  regression fixtures. Any missing glyph or wrong text order fails regardless
  of score.
- Selection order and copy output on every gate document; find recall for exact
  and case-insensitive queries.
- Screen-reader walkthrough: block name, viewer landmarks, text layer, comment
  threads, focus return to the block on close.
- Recorded gesture traces replay to assert frame budgets on desktop Chrome,
  Firefox, and Safari; iPad is measured but not launch-blocking.
- Thirty-minute session with heap snapshots: no monotonic growth.

## Security and licensing

- PDFium is BSD-3-Clause; ship notices and keep the build reproducible.
- PDFs are untrusted: parse in a worker, cap pages, pixels, and time, and give
  the worker no network access.
- Assets remain encrypted; bytes are decrypted through the existing asset path.
  The thumbnail cache stores ciphertext, not plaintext images.
- Comments stay plaintext metadata in Postgres, as they are today; PDF marks do
  not change that posture.
- Marks and comments are server-authorized; the viewer is not a permission
  boundary.
- Flattened PDF export, if added later, draws marks into page content; it does
  not emit live `/AP` annotations.
- No SVG or other active content.

## Milestones

- **M0 — Toolchain and corpus (2 weeks).** Build PDFium-WASM plus the Rust
  facade; assemble Tier 1 and Tier 2, record provenance; render and extract
  text; measure fidelity, cold start, tile time, memory, and font payload.
  Prove worker `OffscreenCanvas` + `ImageBitmap` on Safari desktop and one
  iPad. **Gate:** pass on the gate documents, or stop and revisit.
- **M0.5 — Live comments prerequisite (1–2 weeks, parallel with M0).**
  Accept/implement ADR 0008: comments SSE route, adapter `subscribe`, reconnect
  and polling fallback, Postgres `NOTIFY` triggers, and annotation mutation
  events on the same stream.
- **M1 — Reusable package surface (1–2 weeks, parallel with M0.5).** Extension
  injection in `CollaborativeEditor`, `PdfViewer` shell and props,
  `PdfAnnotationsAdapter`, PDF asset metadata, lazy renderer factory, public
  exports, and package tests with a mocked renderer.
- **M2 — Block, viewer, and text (3 weeks).** `PdfNode`, PDF upload, client
  thumbnail and cache, modal viewer, worker, tile scheduler, camera, page
  virtualization, character text layer, selection, copy, and viewer-local find.
- **M3 — Marks, comments, and archive (2–3 weeks).** Annotation overlay and
  tools, PDF anchors, `pdf_annotations` API and migration, annotation events,
  unified comments, permissions, archive round-trip.
- **M4 — Go showcase and end-to-end (1–2 weeks).** `/pdf` demo route, sample
  PDF, BFF token branch, package integration docs, Playwright Chromium/WebKit
  E2E, CI jobs.
- **M5 — Security and release gate (2 weeks).** CSP and headers, worker
  isolation and active-content policy, resource caps, supply-chain provenance
  and SBOM, audit and metrics, threat model, kill switch, performance and
  long-session hardening.

Roughly 12–15 weeks for a small team, with M0 deciding the critical path.

## Risks

| Risk | Severity | Mitigation |
| --- | --- | --- |
| PDFium-WASM + `pdfium-render` toolchain is immature or slow to build | High | M0 gate; try direct PDFium-WASM first, then stop and revisit |
| Fixed-heap OOM on long documents | High | Typed errors, worker replacement, heap config, page caps |
| CJK font payload wrecks cold start | Medium | Latin core, lazy language packs |
| Text layer misorders columns or RTL | Medium | Trust PDFium order, per-language fixtures, manual review |
| Safari canvas/memory ceilings | High | Tiles, strict LRU, iPad measured in M0, desktop-first launch |
| Comment/archive schema churn breaks existing documents | Medium | Additive migration, archive validator tests, versioned block |
| Existing clients cannot open a document containing a PDF block | High | Ship the unknown-block fallback and feature flag before enabling |
| Archive extension regresses image documents | Medium | Additive MIME/feature tests plus round-trip fixtures |
| Live comments SSE slips | Medium | M0.5 is explicit; polling remains the fallback path |
| The 15 MiB cap rejects real documents | Medium | Clear error and limits UI; a larger upload path is a separate project |
| Client thumbnail cost on first view of many blocks | Medium | Lazy viewport trigger, shared worker, encrypted cache |
| Text extraction scope creeps into v1 | High | Explicit non-goal; separate design when it is funded |

## Open questions

1. Is CJK required at launch, or can the font pack be lazy until a CJK document
   appears? (Recommended: lazy.)
2. Do PDF marks need a flattened export in v1, or is the FlowDoc archive enough?
   (Recommended: archive only; export later.)
3. Who signs off on the corpus provenance list and the 30-fixture set? Product
   owns relevance; security owns the no-PII claim.

## Builder's calls (made here, correctable)

- Reuse FlowDoc comments, permissions, and assets; implement the existing SSE
  design rather than inventing a transport, and build no parallel systems.
- Postgres is the durable system of record for PDF geometry; no new Yjs doc.
- The `comment` capability gates marks and comments; viewers are read-only.
- Thumbnails render client-side in the shared worker and cache under a
  per-device WebCrypto key; no server PDF engine in v1.
- Add `pdf_annotations` and `comment_threads.pdf_annotation_id`; keep the
  existing image columns untouched.
- Add a `PdfAnnotationsAdapter` separate from `CommentsAdapter`; mark + thread
  creation is one server transaction.
- Allow bare highlights; comments are optional and linked.
- v1 keeps the 15 MiB asset cap; no new upload path.
- Comments and annotation SSE are built in this project as M0.5.
- The archive gains PDF assets, an `annotations.json`, and `pdfs` /
  `pdfAnnotations` features; `formatVersion` stays 1 with clean rejection
  otherwise.
- Ship the unknown-block fallback and a feature flag before enabling PDF
  blocks, so older clients cannot corrupt or fail on open documents.
- The server reads page count and page-1 dimensions with a non-rendering
  parser; 612×792 is the fallback only for unreadable/degenerate page-1 box
  data, while an unparseable PDF is rejected with the typed 415.
- Modal viewer with full-screen toggle.
- Text extraction to FlowDoc format is entirely deferred.
- Desktop-first; iPad is measured in M0 and supported in M4.

## References

- `reports/Smooth PDF annotation with WASM.md`
- `research_notes/Smooth PDF annotation with WASM/` (six research streams)
- `packages/react/src/assets/ImageNode.tsx`
- `packages/react/src/assets/ImageLightbox.tsx`
- `packages/react/src/assets/ImageAnnotationsContext.tsx`
- `packages/react/src/comments/types.ts`
- `docs/superpowers/specs/2026-12-05-live-comments-design.md`
- `docs/adr/0007-comments-marks-and-backend-bodies.md`
- `docs/superpowers/specs/2026-12-04-host-anchors-images-annotations-design.md`
