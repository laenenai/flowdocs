# FlowDoc PDF Block Plan Sequence

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md`

The spec spans four subsystems. Each plan produces working, testable software
on its own. The two M0 workstreams are independent and can run in parallel.

| Order | Plan | Delivers | Depends on |
|---|---|---|---|
| 1a | `2026-12-09-pdfium-wasm-spike.md` | Rust facade, PDFium WASM build, safe corpus, render/text benchmarks, and a written go/no-go gate | none |
| 1b | `2026-12-09-comments-sse.md` | Comment events, authenticated SSE route, adapter `subscribe`, live refresh with polling fallback | none |
| 2 | PDF block and viewer (write after M0 GO) | PDF asset path, `PdfNode` and thumbnail, modal viewer, tiling, text layer, viewer-local find | 1a, and the asset/archive parts of the spec |
| 3 | PDF marks, comments, and archive (write after Plan 2) | `pdf_annotations`, PDF anchors, annotation adapter, unified comment panel, `annotations.json`, archive round-trip | 1b, 2 |
| 4 | Hardening (write after Plan 3) | Performance, Safari and iPad, long-session memory, accessibility, flattened export if approved | 2, 3 |

**Gate rule:** if Plan 1a returns NO-GO, do not start Plan 2. Revisit the
renderer with the measurement sheet. Do not silently substitute PDF.js.

**Why not one plan:** each subsystem has its own failure modes and review
surface. A single 11-week plan would hide the gate and mix unrelated schemas.
