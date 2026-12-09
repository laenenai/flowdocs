# PDF and image annotation viewer on PDFium-WASM

- **Status:** Draft for review
- **Date:** 2026-12-09
- **Scope:** Standalone product exploration, independent of FlowDoc. Nothing here
  changes the FlowDoc editor or its data model.

## Intent

Build a browser app where people open PDFs and images, mark them up, and discuss
the marks in threaded comments, together and in real time. The original file is
never modified; annotations live in an app-owned sidecar and can be exported.

The reason to choose PDFium over PDF.js is quality: accurate rendering of
complex business and technical documents, CJK and RTL text, correct
transparency, gradients, and color, and a text layer faithful enough that
reading, search, select, and copy behave the way people expect.

## Goals

- Render PDFs with PDFium-class fidelity at interactive speed, including large
  and unusual documents.
- Read, search, select, and copy text document-wide, not just the mounted
  page; expose the same content to assistive technology.
- Annotate text and regions: highlight, underline, strikeout, ink, shapes, text
  boxes, and pinned comment threads.
- Comment threads with replies, resolve/reopen, mentions, read state, and live
  updates; presence for collaborators.
- Sidecar-first annotation storage with lossless app export and honest,
  documented PDF export.
- Smooth interaction: 60 fps pan/zoom and ink on desktop, graceful on Safari and
  iPad.
- Keep a clean seam so the renderer can be swapped or A/B tested.

## Non-goals

- Editing PDF content, filling forms, signatures, or redaction in v1.
- Live PDF annotation export; recipient exports are flattened.
- Documents above 100 MB or 500 pages, scans, CAD, and print-critical files.
- Office document conversion; the input is PDF and raster images only.
- Native desktop or mobile apps.
- End-to-end encryption of comments in v1.
- Real-time co-editing of a single comment body (last-write-wins on save is
  acceptable; presence and new/edited comments are still live).
- Printing-fidelity color management beyond what PDFium provides.

## Anti-goals

- A viewer that looks right on a demo page but drops glyphs, reorders text, or
  drifts marks on real documents.
- "Smooth" measured only by time-to-first-paint while dragging a highlight
  repaints at 30 fps.
- An annotation model that cannot survive a re-upload or a second document
  revision.
- Adopting a renderer whose license or font payload makes the product
  undistributable.

## Constraints

- Browser web app, evergreen Chrome, Edge, Firefox, Safari. Desktop-first:
  M1–M4 target desktop, with iPad Safari as a fast follow in M5. M0 still
  validates one real iPad so the architecture is not a dead end there.
- Realistic document envelope: born-digital PDFs, under 500 pages and under
  100 MB. Scans, CAD, and print-critical files are not the v1 target.
- PDFium is BSD-3-Clause and must be built from source for WASM; MuPDF is
  excluded by its AGPL/commercial license.
- Original documents are immutable; all derived data is rebuildable.
- Comments are user data: searchable and moderatable on the server, not buried
  in a CRDT blob.

## Approaches considered

**A. PDF.js in a worker plus a custom tile scheduler.** Cheapest path, Apache
licensed, text layer and find for free. Rejected as the primary because it
cannot meet the quality bar on complex documents and pushes rasterization
quality problems onto us. Retained as a reference point, not a funded fallback.

**B. PDFium compiled to WASM behind a thin Rust facade.** Chosen. Chrome's
engine, permissive license, best available fidelity in a browser, and text
extraction APIs that can back a real text layer. Costs ~2.7 MB gzipped of
engine, roughly 2x native CPU, a font payload decision, and a build pipeline.

**C. Convert every document to image tiles and OCR a text layer.** Rejected.
Users need search, select, and copy; OCR would be applied even to born-digital
text, adding errors and cost while losing exact text and ballooning storage.

**Decision:** B, with a Phase 0 spike gate. The gate is judged on 5–10
anonymized representative documents supplied by the product side: they must
render with no visible defects, correct text order, and working search,
select, and copy. If the PDFium-WASM plus Rust toolchain cannot meet that bar
within budget, **stop and revisit the decision with the measurements in hand**;
do not quietly ship PDF.js at lower fidelity. The facade boundary keeps that
re-decision cheap.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│ Shell (React + TypeScript)                                  │
│  ├─ Viewer core (imperative, no React on the hot path)      │
│  │   ├─ DocSession      camera, page virtualization         │
│  │   ├─ TileScheduler   priority, LOD, LRU cache            │
│  │   ├─ PageLayer       canvas tiles                        │
│  │   ├─ TextLayer       DOM spans, selection, find          │
│  │   └─ AnnotationLayer canvas/SVG marks + DOM pins         │
│  ├─ Comment UI (React)  threads, composer, sidebar          │
│  └─ Collab (Yjs)        geometry, thread ids, awareness     │
└───────────────┬─────────────────────────────┬───────────────┘
                │ postMessage                 │ Yjs / HTTP / SSE
┌───────────────▼──────────────┐   ┌──────────▼───────────────┐
│ Render worker                │   │ App server (Node/TS)     │
│  ├─ pdfium.wasm              │   │  ├─ auth + document ACL  │
│  ├─ Rust facade (WASM)       │   │  ├─ comments API         │
│  └─ tile + text extraction   │   │  ├─ Yjs (Hocuspocus)     │
└──────────────────────────────┘   │  └─ export service       │
                                   └──────────┬───────────────┘
                                              │
                          ┌───────────────────┼───────────────────┐
                          │ Postgres          │ S3-compatible     │
                          │ annotations,      │ source files,     │
                          │ comments, events  │ tile cache        │
                          └───────────────────┴───────────────────┘
```

### Rendering pipeline

- **Tiles, not pages.** Fixed 512 CSS px tiles on a per-page pyramid. Visible
  tiles first, then nearby and next-scale levels. Tiles are rendered only for
  the scale the viewport needs, so boundary copies stay around 1 MB instead of
  16 MB per page.
- **Camera on the compositor.** Pan and zoom are a single
  `transform: translate3d(...) scale(...)` written once per animation frame.
  During the gesture the existing tiles are transformed; tile re-render is
  debounced until the gesture settles.
- **Worker-owned rasterization.** PDFium renders in a worker against an
  `OffscreenCanvas`; tiles cross to the main thread as transferable
  `ImageBitmap`s. The main thread never blocks on rasterization.
- **Progressive first paint.** A fit-scale preview of the visible page paints
  first, sharp tiles replace it as they arrive.
- **One document per render worker.** PDFium is not thread-safe; a document
  handle and its heap stay on one worker. We start with one render worker per
  open document and shard by page only if measurements demand it. Multiple
  workers each opening the same bytes multiply memory and are a last resort.
- **DPR and zoom caps.** Render at `devicePixelRatio`, capped by a memory
  budget; beyond the cap, upscale the last crisp level. This is the honest
  trade that keeps Safari alive.
- **Tile compositing.** One `<canvas>` per mounted page, sized to the page's
  current on-screen bounds, with cached `ImageBitmap` tiles drawn onto it via
  `drawImage`. No canvas per tile and no `transferFromImageBitmap` compositing,
  both of which are measurable Safari/memory hazards.
- **Large-file loading (v1).** The whole file is downloaded and opened in the
  render worker's heap. The agreed envelope makes hard caps easy: 100 MB and
  500 pages, with a clear product error above them. HTTP range loading and
  page-arena eviction are deliberately out of scope; the facade is designed so
  adding them stays inside the worker.

### Rust facade (WASM)

A deliberately coarse, buffer-in/buffer-out API. No per-glyph, per-event, or
per-frame calls.

```rust
open_document(bytes) -> DocHandle
page_count() -> u32
page_info(page) -> { width_pt, height_pt, rotation, media_box,
                     crop_box, user_unit }
render_tile(page, clip_pt, scale, rotation) -> ImageBitmap
text_page(page) -> { chars: [{ unicode, x, y, w, h, size, dir }] }
links(page) -> [...]
outline() -> [...]
```

- Built with Rust + `wasm-bindgen`, linking PDFium compiled to `wasm32`.
  `pdfium-render` is the reference wrapper; the Phase 0 spike confirms whether
  to link PDFium statically into the facade or load a separately built
  `pdfium.wasm` module and call it directly from the facade.
- Recursion and heap: PDFium builds have fixed-size heaps that OOM
  unrecoverably. The facade reports allocation failures as typed errors, and
  the worker is replaced on panic rather than limping.
- Fonts are a product decision, not a detail. Ship a Latin core; lazy-load a
  Noto CJK pack only when a document's fonts require it. Never pay 24 MB on
  first load for a product that mostly opens English contracts.

### Text layer

- Extracted per page as characters in PDF user space, transformed to screen
  with the same viewport matrix as raster tiles.
- Rendered as absolutely positioned, transparent DOM spans over the canvas so
  native selection, copy, and browser Find work. This is also the accessibility
  surface; the canvas is `aria-hidden`.
- Reading order comes from PDFium's text page order, not from geometric
  sorting, so columns and RTL produce sensible selection.
- **Document-wide search is an M1 requirement.** Extracted per-page text feeds
  an in-memory index on open (and a server-built index for documents too large
  to index in the tab). Results jump across virtualized pages and highlight
  through the CSS Custom Highlight API. Browser Find only sees mounted pages,
  so it is a bonus, never the product search.
- Character boxes are the source of truth for text-quad highlights and for the
  text-quote half of the anchor. Each anchor records the text-layer hash and
  extractor version, so a PDFium upgrade that changes boxes triggers the
  re-anchor cascade rather than silently shifting marks.

### Annotation model

Marks are stored in **PDF default user space points** (1/72 inch, origin
bottom-left, y-up), with the page index and a snapshot of the boxes, rotation,
`UserUnit`, and document hash in force when the mark was created. Rotation and
zoom are never baked into stored geometry. Image marks use **level-0 source
pixels** (top-left origin) with the asset hash.

Every text-bearing mark also carries a composite anchor:

1. Structural: page plus quad points.
2. Text: selected character range plus `TextQuoteSelector` with prefix/suffix.
3. Visual: a small patch hash of the rendered page region (scans, images).

Resolution is a confidence-ranked cascade: exact structure, then quote in page,
then global fuzzy quote ranked by page distance and overlap, then patch, then
**orphan**. Orphans are surfaced as a review queue ("3 marks need attention"),
never silently moved.

Mark types in v1: text highlight/underline/strikeout, ink with pressure,
rectangle/ellipse/arrow, text box, sticky pin, and image region.

**Durable geometry.** Postgres is the system of record, not the CRDT. Every
mark has an `annotations` row (kind, geometry, style, author, thread id,
revision) plus an append-only `annotation_events` log. Yjs is the live
transport and offline buffer: the client commits on pointer-up and throttled
checkpoints, the server accepts and broadcasts. A CRDT snapshot is a recovery
cache, never the only copy, so a bare highlight survives losing its room.
`threads.anchor` references an annotation id, and the annotation row is
authoritative if the two ever disagree.

### Comments and collaboration

Following the proven split in this codebase's ADR 0007, but independently
implemented:

- The CRDT holds **geometry and thread ids only**.
- Bodies, authors, replies, resolved state, mentions, and read state live in
  Postgres behind an API, where they can be searched, moderated, and
  permissioned.
- A stable `document_id` owns ACLs, threads, read state, and the revision
  chain; each immutable revision has its own hash and its own `Y.Doc`. A room is
  keyed by revision hash, but replaying a revision is a lookup through
  `document_id`, never a lost island. Root map keyed by ULID; a nested map per
  annotation; per-field last-writer-wins for geometry; fractional indexes for
  ordering; explicit `deletedAt` tombstones.
- Drags update local state at frame rate but write to the CRDT on pointer-up
  plus a throttled checkpoint, never per pointermove.
- Presence uses the Yjs awareness protocol: throttled cursors, selected
  annotation ids rather than geometry, visible-page scoping.
- New and edited comments fan out over SSE (or the same WebSocket) from the app
  server; simultaneous edits to one body are last-write-wins in v1.
- Permissions are enforced by the server: owner, editor (all markup and
  geometry), commenter (may create their own anchor mark and comment, may not
  edit others' geometry), viewer. A read-only document session can still create
  comments and their anchor, which is why the Yjs write policy is per-object,
  not per-room.

### Images

Images share the page/tile/text/annotation pipeline. A single image is treated
as a one-page document with a tile pyramid; EXIF orientation is baked at ingest;
ICC profiles are honored where the browser supports them. Images without text
support region comments only; OCR is the Phase 4 path that gives them a text
layer and text search.

### Export

Two exports, because each is lossy in a different way and users deserve to
know:

- **App archive (lossless):** sidecar JSON (W3C Web Annotation-shaped) plus the
  original file.
- **Flattened PDF (for recipients):** marks are drawn into the page content, so
  they are visible in every viewer and printer, at the cost of being no longer
  editable. This is the agreed export and does not require a native PDFium
  server build.

Live, editable PDF annotations with `/AP` appearance streams are **out of
scope**. That also removes the native-PDFium server build and the Chrome/Acrobat
appearance verification from the plan. The export dialog states what is lost:
editability, rich text, reply trees, reactions, mentions, read state,
permissions, anchor confidence.

A new source revision creates a new room keyed by the new hash and re-anchors
old annotations into it; the live room is never mutated underneath connected
clients. Threads, ACLs, and read state follow the stable `document_id`; the
revision row records its predecessor, and a `reanchor_map` table records where
each old annotation landed in the new revision (or that it was orphaned).

## Data model (sketch)

```sql
-- stable identity and revision chain
documents(id uuid pk, title text, created_at timestamptz)
document_revisions(id uuid pk, document_id uuid fk, hash text unique,
                   prev_revision_id uuid, bytes_object_key text,
                   page_count int, created_at timestamptz)
document_acl(document_id uuid, user_id text, role text,
             primary key(document_id, user_id))

-- marks are durable user data, never CRDT-only
annotations(id uuid pk, revision_id uuid fk, kind text, page int,
            geometry jsonb, style jsonb, author text, thread_id uuid,
            deleted_at timestamptz, created_at timestamptz)
annotation_events(id bigint pk, annotation_id uuid, actor text, kind text,
                  payload jsonb, created_at timestamptz)
reanchor_map(old_annotation_id uuid, new_revision_id uuid,
             new_annotation_id uuid, confidence real, state text,
             primary key(old_annotation_id, new_revision_id))

-- discussion
threads(id uuid pk, document_id uuid fk, annotation_id uuid, page int,
        anchor jsonb, resolved_at timestamptz, created_by text,
        created_at timestamptz)
comments(id uuid pk, thread_id uuid fk, author text, body_md text,
         created_at timestamptz, edited_at timestamptz, deleted_at timestamptz)
comment_events(id bigint pk, thread_id uuid, actor text, kind text,
               payload jsonb, created_at timestamptz)
read_state(document_id uuid, user_id text, last_seq bigint,
           primary key(document_id, user_id))
```

CRDT (per document hash): `Y.Map<annotationId, Y.Map<property>>` with
`kind, page, quads|points|rect, color, opacity, threadId, author, createdAt,
deletedAt, z`. Thread ordering by fractional index. Comment bodies are not in
the CRDT.

## Performance budget

| Metric | Target |
|---|---|
| First page visible, warm cache | < 1.0 s |
| First page visible, cold engine | < 3.0 s |
| Tile render p95, 512 px | < 16 ms |
| Continuous pan/zoom main-thread work | p95 <= 16.7 ms, no frame > 50 ms |
| Ink input-to-paint | < 16 ms |
| Text layer ready after page paint | < 100 ms |
| Document-wide search, 1,000-page index | first result < 150 ms |
| Comment/pin fan-out latency p95 | < 250 ms |
| Memory, 100-page document, desktop | < 400 MB |
| Memory, iPad Safari | < 200 MB, no tab kill |
| Anchor resolution, unchanged doc | 100% exact |

Long Animation Frames is Chromium-only, so the app ships its own
requestAnimationFrame delta histogram and reports p95/max per gesture.

## Quality bar and corpus

The M0 gate is judged on **5–10 anonymized representative documents supplied by
product**. Pass means no visible rendering defects, no missing glyphs, correct
text order, and working search, select, and copy on every page. Public suites
(PDF.js, PDFium, MuPDF) become regression fixtures after the gate; they do not
redefine it. There is no funded fallback branch — a failed gate stops the work
and returns the question with measurements.

Baseline hardware for the budgets: an M1-class laptop and a mid-range Windows
laptop. One real iPad is used in M0 as a feasibility check, but desktop is the
launch target and iPad is not launch-blocking.

- **Rendering:** visual diff against native PDFium at the same revision on the
  gate documents and public regression fixtures. Fixtures may include scanned
  pages, CJK, Arabic/Hebrew, rotated and CropBox pages, transparency, gradients,
  CMYK, JBIG2/JPX, forms, 1000+ page files, and malformed PDFs to catch
  regressions; they do not expand the v1 envelope. Accept SSIM/PSNR thresholds
  per fixture, with human review of diffs; any missing glyph or wrong text order
  fails regardless of score.
- **Text:** selection order and copy output on the same corpus; search recall
  for exact and case-insensitive queries; screen-reader walkthrough of a page
  and its threads.
- **Interaction:** recorded gesture traces replayed to assert frame budgets on
  Chrome, Safari, and iPad Safari.
- **Long session:** 30 minutes of pan/zoom/annotate with heap snapshots, no
  monotonic growth.

## Security and licensing

- PDFium is BSD-3-Clause; ship its notice and keep the build reproducible.
- Source files are untrusted: parse in the worker sandbox, cap pages, pixels,
  and time; no network access from the render worker.
- Comments are plaintext metadata in v1; per-document encryption is a later
  decision with search and moderation consequences.
- ACLs are enforced server-side. The CRDT is not a permission boundary.
- Exports are user-initiated and logged; they are a disclosure event.
- SVG and other active content remain excluded.

## Milestones

- **M0 — Toolchain spike (2 weeks).** Collect the 5–10 gate documents; build
  PDFium-WASM plus the Rust facade; render and extract text with visual diffs
  versus native PDFium; measure cold start, tile time, memory, and font
  payload. **Also prove worker `OffscreenCanvas` + `ImageBitmap` on Safari
  desktop and one real iPad**, the riskiest platform, not defer it to M5.
  **Gate:** pass means no visible defects and working text on all gate
  documents. A failure stops the work and revisits the renderer choice with the
  measurement sheet; it does not trigger a silent PDF.js downgrade.
- **M1 — Viewer core (2–3 weeks).** Worker, tile scheduler, camera, page
  virtualization, text layer, document-wide search index and navigation,
  rotation, DPR caps.
- **M2 — Annotations (2–3 weeks).** Overlay, mark tools, coordinate model,
  anchor cascade, sidecar persistence, app archive export.
- **M3 — Comments and real time (2–3 weeks).** Threads and bodies API, Yjs
  geometry, presence, permissions, live fan-out.
- **M4 — Images and OCR (1–2 weeks).** Image pyramid, region comments, OCR
  text layer for scans and images.
- **M5 — Hardening (2 weeks).** Performance, Safari and iPad fast follow,
  accessibility, security review, flattened PDF export.

Roughly 10–14 weeks for a small team, with M0 deciding the schedule.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| PDFium-WASM + `pdfium-render` toolchain is immature or too slow to build | High | M0 gate; try direct PDFium-WASM first, then stop and revisit |
| Fixed-heap OOM on long documents | High | Typed errors, worker replacement, heap growth config, page caps |
| Real documents exceed the 100 MB / 500-page envelope | Low | Envelope agreed; clear product error above it; range streaming is a separate decision |
| Document-wide index too large for the tab | Medium | Server-built index for huge documents; chunked client index |
| CJK font payload wrecks cold start | Medium | Latin core, lazy language packs |
| Text layer misorders columns/RTL | Medium | Trust PDFium text order, corpus tests, per-page manual fixtures |
| Safari canvas/memory ceilings kill the tab | High | Tiles, strict LRU, `4096²` assumption until probed, iPad trace tests |
| Anchor drift on re-upload | Medium | Composite anchors, patch hash, orphan queue |
| Comment fan-out leaks or races | Medium | Server-enforced ACL, event log, sequence-based read state |

## Open questions

1. Can product deliver the 5–10 anonymized gate documents, and by when? This is
   an M0 blocker.
2. Is CJK required at launch, or can the font pack be lazy until a CJK document
   appears? (Recommended: lazy.)
3. Self-hosted or SaaS, and is there a preferred auth provider? This affects
   storage, CDN, and ACL design.
4. Should this live in a new repository rather than inside this workspace?
   (Recommended: new repo; this workspace holds only research and the design.)
5. Comment bodies: plaintext in Postgres (recommended, searchable) or
   end-to-end encrypted (separate design)?

## Builder's calls (made here, correctable)

- React + TypeScript + Vite shell, because the ecosystem and the team's
  familiarity outweigh any micro-framework gain; the viewer core is imperative
  and framework-agnostic.
- Node/TypeScript app server (Hocuspocus for Yjs, Postgres, S3-compatible
  storage) to keep one language across the stack.
- One render worker per open document initially.
- Document-wide search in M1; browser Find is a bonus, not the search feature.
- Comment bodies in the backend rather than the CRDT, following the proven
  split in ADR 0007.
- Postgres is the durable system of record for annotation geometry; Yjs is live
  transport and offline buffer.
- A stable `document_id` owns ACLs, threads, and read state; revision hashes
  are children, not the identity.
- v1 loads the whole file with a 100 MB / 500-page cap; streaming is a
  deliberate post-v1 change.
- Flattened PDF is the only recipient export; live annotations are out of
  scope, so there is no native-PDFium server build.
- Per-page canvas compositing from cached `ImageBitmap` tiles, not a canvas per
  tile.
- Commenters may create their own anchor marks, not edit others' geometry.
- Desktop is the launch target; M0 validates Safari desktop and one real iPad,
  and iPad support follows in M5.
- No funded PDF.js fallback: if M0 fails, the work stops and the renderer
  choice is revisited with measurements.

## References

- `reports/Smooth PDF annotation with WASM.md`
- `research_notes/Smooth PDF annotation with WASM/` (six research streams)
- `docs/adr/0007-comments-marks-and-backend-bodies.md` (pattern precedent)
- `docs/superpowers/specs/2026-12-04-host-anchors-images-annotations-design.md`
  (image anchor precedent)
