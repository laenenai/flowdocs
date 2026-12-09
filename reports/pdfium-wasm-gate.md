# PDFium-WASM M0 gate decision

**Decision: GO.** Adopt PDFium (via the vendored WASM facade) as the PDF renderer. This decision covers the engine and the measured performance/quality budgets. It is not a production enablement: the release blockers below must close first. The Plan 4 Go-showcase E2E now passes in Chromium and WebKit, so the engine, viewer, text/find, marks, comments, live refresh, and reload path are acceptance-tested end to end.

**Date:** 2026-12-09
**Artifacts:** `reports/pdfium-wasm-gate.json`, `reports/pdfium-wasm-tile-experiment.json`, `packages/pdfium-wasm/test-fixtures/` provenance, `scripts/pdf-probe/`.

## Gate criteria and result

| Criterion | Result | Evidence |
|---|---|---|
| No visible defects | **Partially verified** | Independent Poppler references match for the shapes/rotation/clipping fixtures (<0.5% mismatch). The remaining corpus pages were rendered without a typed failure but have no pixel reference; a manual visual pass is still open. |
| Correct text order | **Verified on the gate document** | `two-columns-cjk.pdf`: heading before left column, left before right, and Japanese/Arabic/Hebrew strings present; text order is PDFium's, not geometrically sorted. |
| Search / select / copy | **Verified** | Plan 2 Task 5's text layer, native selection, find highlight, and selection seam pass the Plan 4 Chromium+WebKit E2E: native keyboard copy/paste matches the selection, find highlights the match, and selection survives reload. |
| Tile p95 < 16 ms | **Pass** | Serialized final: **13.717 ms** p95, 28.915 ms cold start, 187.9 MiB peak heap. Three serialized runs at 512 px: 11.034–13.855 ms. |
| Memory < 400 MiB | **Pass** | 187.9 MiB peak across the corpus, including page 499 of the 500-page fixture. |

### Benchmark protocol (part of the result)

The first gate run reported 22.079 ms and a NO-GO. That run overlapped three reviewer processes on the same host. Re-running serially produced 11.0–13.9 ms at 512 px; all serialized runs at 256/384/512 pass. **A single contended run is not a gate input.** The gate artifact must be produced on an idle host with at least two runs; the median is the reported number. This is now a documented prerequisite.

## Per-page latency (the aggregate hides image-heavy pages)

At 512 px, three fixtures exceed the per-page budget even though the corpus-wide p95 passes:

| Fixture | Median p95 @512 | Range across 4 runs | Median p95 @256 |
|---|---:|---:|---:|
| un-wpp-2024 | 42.154 | 38.856–48.027 | 40.139 |
| image-png-large | 32.771 | 30.918–53.922 | 30.612 |
| sec-edgar-annual-report | 24.856 | 13.809–27.025 | 7.953 |

The two worst pages are decode-bound: shrinking the tile to 256 px does not help (ratios 1.05/1.07), while one full-page render plus client-side slicing measured **4.35x** and **7.03x** cheaper than 20 per-tile re-renders. `sec-edgar-annual-report` is fill-bound and 256 px brings it to 8.0 ms. **Binding result:** Plan 2 Task 4 must select the topology per page (512 tiles by default; full-page + slice for decode-bound pages; 256 px for fill-bound pages) and retain one large buffer at most. Tiling every page at 512 px is not production behavior for image-heavy documents.

## Per-fixture sheet

Text/select/copy is marked `pending` for every corpus fixture: the text-order test uses the dedicated `two-columns-cjk.pdf` gate document, and the UI acceptance is Plan 2 Task 5. A `rejected` render is a typed failure, not a crash.

| Fixture | Pages | Render | Text/select/copy | Tile p95 (ms) | Heap (MiB) | Notes |
|---|---:|---|---|---:|---:|---|
| text-report-en | 1 | ok | pending | 1.440 | 26.8 |  |
| text-table | 1 | ok | pending | 0.573 | 26.8 |  |
| text-hyperlinks | 1 | ok | pending | 0.491 | 26.8 |  |
| text-cjk | 1 | ok | pending | 0.481 | 26.8 |  |
| text-arabic | 1 | ok | pending | 0.471 | 26.8 |  |
| text-hebrew | 1 | ok | pending | 0.594 | 26.8 |  |
| text-mixed-scripts | 1 | ok | pending | 0.326 | 26.8 |  |
| text-emoji-symbols | 1 | ok | pending | 0.433 | 26.8 |  |
| spreadsheet-csv | 1 | ok | pending | 0.341 | 26.8 |  |
| spreadsheet-formulas | 1 | ok | pending | 0.433 | 26.8 |  |
| text-pagebreaks | 8 | ok | pending | 0.252 | 26.8 |  |
| text-500-pages | 500 | ok | pending | 0.219 | 26.8 |  |
| deck-slides | 6 | ok | pending | 0.637 | 26.8 |  |
| image-jpeg-landscape | 1 | ok | pending | 4.724 | 49.6 |  |
| image-jpeg-portrait | 1 | ok | pending | 17.077 | 49.6 |  |
| image-png-alpha | 1 | ok | pending | 12.128 | 49.6 |  |
| image-gradient | 1 | ok | pending | 3.206 | 49.6 |  |
| image-png-large | 1 | ok | pending | 35.851 | 187.9 | decode-bound; full-page+slice required |
| image-multi-page | 3 | ok | pending | 5.071 | 187.9 |  |
| image-tiled | 1 | ok | pending | 1.809 | 187.9 |  |
| rotated-cropbox | 1 | ok | pending | 0.416 | 187.9 |  |
| rotated-180 | 1 | ok | pending | 0.312 | 187.9 |  |
| rotated-270 | 1 | ok | pending | 0.305 | 187.9 |  |
| cropbox-offset | 1 | ok | pending | 0.337 | 187.9 |  |
| mediabox-nonzero-origin | 1 | ok | pending | 0.304 | 187.9 |  |
| transparency-native | 1 | ok | pending | 0.925 | 187.9 |  |
| shading-axial | 1 | ok | pending | 1.453 | 187.9 |  |
| tiny-one-word | 1 | ok | pending | 0.135 | 187.9 |  |
| malformed-broken-xref | 8 | ok | pending | 0.256 | 187.9 | PDFium repairs the bad xref; opens |
| truncated-stream | — | rejected: OpenFailed | pending | — | 187.9 | expected typed OpenFailed (malformed fixture) |
| fake-scan-grayscale | 1 | ok | pending | 13.952 | 187.9 |  |
| fake-scan-color | 1 | ok | pending | 4.888 | 187.9 |  |
| govinfo-cfr-title1 | 175 | ok | pending | 4.077 | 187.9 |  |
| sec-edgar-annual-report | 49 | ok | pending | 15.180 | 187.9 | fill-bound; 256 px meets budget |
| irs-form-1040-2024 | 2 | ok | pending | 2.703 | 187.9 |  |
| worldbank-gep-2025-ch3 | 64 | ok | pending | 6.972 | 187.9 |  |
| un-wpp-2024 | 69 | ok | pending | 44.671 | 187.9 | decode-bound; full-page+slice required |

`truncated-stream` is the expected rejection: a malformed file must never reach the viewer. `malformed-broken-xref` is repaired by PDFium and opens; that is acceptable because the fixture is a corruption case, not an active-content case.

## Browser support

- **Chromium:** worker + OffscreenCanvas + `transferToImageBitmap` render a real 512×512 tile (non-blank, page-side readback). Pass.
- **WebKit (Playwright 1.65):** same probe passes. This is desktop WebKit, **not iOS Safari**.
- **Physical iPad:** **pending.** The manual checklist (Safari/iPadOS version, PWA vs tab, rotation, background/foreground, memory warning) is in the Task 9 report. Until it runs, the iPad fast-follow is unproven.

## Production release blockers (not engine-selection blockers)

1. **Worker-thread parse isolation.** The cooperative `pdf-lib` parse budget cannot preempt a synchronous parse; a crafted ≤15 MiB PDF can block the event loop. Accepted as input-bounded for v1, but a release blocker before PDF is enabled in production (threat model §8, security gate row 9).
2. **Manual visual review of the corpus pages.** Browser search/select/copy is now verified by the Plan 4 E2E; a manual page-by-page visual pass remains.
3. **Physical iPad probe.**
4. ~~Annotation/comment acceptance.~~ **Closed:** Plan 3 and the Plan 4 Chromium+WebKit E2E pass, including live SSE delivery (event→pin 58 ms Chromium / 37 ms WebKit), resolve, and reload persistence.

## Rejected alternatives

- **PDF.js fallback:** not adopted. The engine meets the budget and the text-order requirement; a silent downgrade would discard the pinned, audited renderer.
- **A smaller tile as the fix:** rejected. 256 px does not fix the decode-bound pages and quadruples tile count; the topology change is the correct fix.

## Sign-off

- Engine decision: **GO**.
- Production enablement: **NO-GO until the four release blockers close.**
