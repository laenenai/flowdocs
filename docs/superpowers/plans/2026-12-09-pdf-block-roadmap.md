# FlowDoc PDF Block Plan Sequence

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md`

The spec spans several subsystems. Each plan produces working, testable
software on its own. Workstreams with disjoint file ownership may run in
parallel in separate worktrees and merge afterward.

| Order | Plan | Delivers | Depends on | File ownership |
|---|---|---|---|---|
| 1a | `2026-12-09-pdfium-wasm-spike.md` | Rust facade, pinned PDFium WASM build, safe corpus, render/text benchmarks, go/no-go | none | `packages/pdfium-wasm`, `scripts/pdf-corpus`, `scripts/pdfium`, `reports`, `mise.toml`, PDF CI job |
| 1b | `2026-12-09-comments-sse.md` | Comment events, authenticated SSE route, adapter `subscribe`, live refresh with polling fallback | none | `packages/server/src/comments*`, `packages/server/src/comment-event*`, `packages/react/src/comments`, comments OpenAPI |
| 1c | `2026-12-09-pdf-package-surface.md` | Extension injection, `PdfViewer` shell, adapters, renderer factory, public exports, package tests | none | `packages/react/src/pdf`, `packages/react/src/extensions.ts`, `packages/react/src/index.ts`, `packages/react/src/types.ts` |
| 1d | `2026-12-09-pdf-security-gate.md` | CSP/headers, worker isolation policy, active-content and resource caps, supply-chain checks, threat model, kill switch | none (policy + server/platform files) | `apps/flowdoc-app/internal/httpserver`, `packages/server/src/api.ts` headers, `.github/workflows`, `docs/SECURITY.md`, security scripts |
| 2 | PDF block, viewer, and text (write after 1a and 1c) | PDF asset path, `PdfNode`, thumbnail, modal viewer, tiles, text layer, find | 1a, 1c | `packages/react/src/pdf`, `packages/server/src/assets*`, `packages/server/src/flowdoc` |
| 3 | `2026-12-09-pdf-marks-comments.md` — PDF marks, comments, and archive (write after 1b and 2) | `pdf_annotations`, PDF anchors, annotation adapter, unified comments, `annotations.json`, archive | 1b, 2 | `packages/react/src/pdf`, `packages/server/src/pdf*`, migrations |
| 4 | `2026-12-09-pdf-go-showcase-e2e.md` — Go showcase and E2E (write after 1b, 1c, 2, 3) | `/pdf` demo, sample PDF, BFF token branch, integration guide, Playwright Chromium/WebKit E2E, CI | 1b, 1c, 2 | `apps/flowdoc-app`, `scripts/pdf-e2e.mjs`, `docs/pdf-integration.md` |
| 5 | Security release gate closes (after 1d and 4) | Audit events, metrics, SBOM, threat model sign-off, kill switch, performance hardening | 1d, 4 | cross-cutting |

**Gate rules:**

- If Plan 1a returns NO-GO, do not start Plan 2. Revisit the renderer with the
  measurement sheet; do not silently substitute PDF.js.
- A red PDF/WASM CI job blocks every downstream plan.
- Parallel work happens in separate worktrees. A workstream never edits a file
  owned by another workstream; interface changes are raised as a ledger ruling
  and applied at merge.
- The Go showcase is the reference integration. A feature that cannot be used
  through the public package API and demonstrated in the showcase is not done.
