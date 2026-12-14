# PDF production release gate — decision record

**Date:** 2026-12-10
**Branch:** `feat/pdf-integration`
**Gate commit:** `3ab06f3` (accepted R2/R6 release commit)
**Revision 5 (2026-12-10):** R1, R2, R3, and R6 are closed or accepted. R5
(physical iPad probe) was explicitly deferred by the repository owner for the
desktop-first release; iPad support is not claimed and R5 reopens before any
iPad release. Only **R4** (manual visual corpus pass) remains.
**Decision:** **NO-GO for production enablement.** The feature is complete,
default-off, and acceptance-tested; only the human visual corpus pass **R4**
remains. This is not a request to change code before the next review — it is
the honest state of the gate.

The kill switch ships **false** by default, so this decision does not block
merging: with both flags false, PDF upload and annotation mutations are
rejected (`503 PdfFeatureDisabled`), PDF blocks render as file icons, and
existing download/read paths keep working. Enabling PDF for the demo/canary is a
deliberate, reversible configuration change.

---

## 1. What is verified

All commands were run on the gate commit above. Full logs:
`.superpowers/sdd/2026-12-09-pdf-release-gate/` (gitignored); the reproducible
commands are in §5.

| # | Gate item | Evidence | Result |
| --- | --- | --- | --- |
| 1 | **Engine performance/quality (M0)** | `reports/pdfium-wasm-gate.md`: serialized tile p95 **13.7 ms** (budget < 16 ms), cold open 28.9 ms, heap 187.9 MiB; Chromium/WebKit worker probe | ✅ |
| 2 | **Server parse isolation** | `packages/server/src/pdf-parse.ts`: `worker_threads`, hard `worker.terminate()` deadline (`PDF_PARSE_HARD_DEADLINE_MS`, 10 s), 256 MB worker cap, admission (max 4, queue 16, 5 s wait); event-loop responsiveness test; server suite **1966/1966** | ✅ |
| 3 | **Worker-only rendering** | `packages/react/src/pdf/worker/*`: engine bytes fetched on the main thread and transferred, no DOM/storage/network in the worker, `ImageBitmap` transfer + buffer fallback, one worker per document, 30 s per-request deadline, fatal panic/OOM termination; flowdoc **512/512** | ✅ |
| 4 | **Kill switch** | `PDF_FEATURE_ENABLED` (Node) and `BFF_PDF_ENABLED` (Go) default false; `503 PdfFeatureDisabled` before parser work; annotation mutations gated, reads/downloads kept; `/bff/config.pdfEnabled`; SPA closes the viewer, clears/revokes thumbnails, refetches on focus, fails closed on missing/stale config | ✅ |
| 5 | **Audit and observability** | Migration `0014_pdf_audit_events` (identifiers only); atomic mutation+audit (transaction / upload compensation); best-effort read audit; bounded Prometheus counters; unauthenticated, 8 KiB-capped, per-IP-limited `POST /api/csp-report` in Node with a credential-free Go forwarder; `report-uri` in both CSPs | ✅ |
| 6 | **Active content (engine + host realm)** | 25 generated synthetic fixtures (JS, Launch, URI, embedded file, XFA, oversized page, Flate bombs in direct/indirect/escaped/comment forms, forward/backward length, object/xref streams); real PDFium; no JS/XFA/action/host side effects observed; build-flag/artifact assertion in the `pdfium-wasm` CI job; `scripts/pdf-probe/active-content.spec.ts` opens all eight active-content fixtures in Chromium and WebKit, including XFA-only, with zero popups/downloads/dialogs/off-viewer navigations and committed positive controls for request, beacon, popup, download, dialog, and frame navigation | ✅ engine + browser (R3) |
| 7 | **Resource caps** | 15 MiB input; 14,400 pt side; 25,000,000 pt² area; 64 MiB per decoded Flate stream; 256 MiB aggregate; linear, budgeted preflight with fail-closed object/token/depth budgets; xref `/W` and xref decode budgets; images charge 4 B/pixel; 12 MP image probe: 182 ms, 244 MB RSS delta; 15 MiB adversarial input rejected in ~90 ms with zero engine opens; typed `ResourceLimitError` → fatal worker → fresh worker (real browser probe) | ✅ R1/R2 accepted |
| 8 | **End-to-end acceptance** | `scripts/pdf-e2e.mjs`, one isolated Dex → Go BFF → Node API → Vite → Postgres/Redis stack; Chromium **PASS**, WebKit **PASS**; independent native clipboard; observed SSE `event → pin` causality (**41 ms** Chromium, **44 ms** WebKit; `pinBeforeEvent=false`); find highlight; resolve + reload persistence; ink fraction; fail-closed teardown | ✅ |
| 9 | **Supply chain** | `npm run security:check` PASS (0 high/critical, 0 blocking license, 2 accepted-risk exceptions); `cargo audit`/`cargo deny` PASS; SBOM regenerated with the vendored PDFium wrapper, engine identity, wrapper/WASM hashes, and notices; vendor notices copied into the built SPA; engine pinned by branch label + immutable artifact hashes; R6 exception accepted by CISO | ✅ R6 accepted |
| 10 | **Regression suites** | typecheck; flowdoc **540**; server **1966** (real Postgres); app-web **296**; Go **9 packages**; build; `mise run pdf:ci`; 207 PDFium tests including R2 stress; 18 active-content tests; docs checks | ✅ |

`docs/SECURITY.md` §8 carries the requirement table; this record is the
evidence/decision companion.

---

## 2. Named open items (block production enablement)

| ID | Item | Why it blocks | Compensating control today | Close-out |
| --- | --- | --- | --- | --- |
| **R4** | Manual visual corpus pass not performed (page-by-page rendering/layout/text). | Quality gate for born-digital documents; automated ink/find checks do not catch every layout defect. | Automated corpus render/text tests, the two-browser showcase, and a 911-page review index. | Human pass using `reports/pdf-r4-review.md` and `index.html`; record PASS/defects and sign the review. |


Additionally, the local macOS WebKit run requires a live display (a locked
display moves the window offscreen and offsets input); the harness now fails
fast with the `caffeinate` remedy. This is an environment note, not a product
risk.

---

## 3. Deferrals requiring explicit sign-off

R5 (physical iPad / iOS Safari probe) is **deferred with product-owner
sign-off** for the desktop-first release. The signed record is
`docs/security/signoffs/2026-12-10-r5-deferral.md`. This is not a pass and does
not authorize an iPad/iOS support claim; R5 must be completed before any iPad
release. **R4 remains open.**

---

## 4. What would make this GO

1. Record the manual visual corpus pass (R4) using
   `reports/pdf-r4-review.md`.
2. Re-run §5 on the resulting commit and update this record to GO.
3. Complete R5 before any iPad/iOS release; it is deferred, not waived.

---

## 5. Reproduce

```bash
mise install
npm ci
mise run pdf:build
npm run build -w flowdoc

npm run typecheck
npm test -w flowdoc
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm test -w @lexical-collab/server
npm test -w @flowdoc/app-web
(cd apps/flowdoc-app && APP_TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/flowdoc_app_test go test ./...)
npm run build
npm run docs:html:check && npm run docs:mcp:check
mise run pdf:ci
mise exec -- npm run security:check
npm run security:sbom

# Both browsers; macOS must have an awake display.
caffeinate -dimsu node scripts/pdf-e2e.mjs
```

---

## 6. Sign-off

| Role | Name | Decision | Date |
| --- | --- | --- | --- |
| Engineering (CTO) | maintainer | **Accept NO-GO**; `PDF_FEATURE_ENABLED` / `BFF_PDF_ENABLED` stay false; R1–R3 and R6 closed/accepted, R5 deferred, only R4 open | 2026-12-10 |
| Product (CPO) | Pascal (repository owner) | **Defer R5 physical iPad probe** for desktop-first release; no iPad support claim | 2026-12-10 |
| Security (CISO) | Pascal | **Accept R2 preflight-only scope and R6 prebuilt-engine exception** for commit `3ab06f3` | 2026-12-10 |

Accepted means the default-off capability may merge and ship; it does not
authorize enabling PDF in any environment. The isolated E2E stack still opts in
explicitly (`PDF_FEATURE_ENABLED=true`, `BFF_PDF_ENABLED=true`) because that is
the only place the shipped path is exercised end to end.

## Package extraction (2026-12-10)

The PDF viewer, provider, PDFium adapter, and worker now live in the
`flowdoc-pdf` workspace package (`packages/pdf-viewer`). FlowDoc keeps the
Lexical block, extension, asset hooks, comments integration, and HTTP
annotation adapter, and re-exports the same PDF surface from
`flowdoc-pdf/core` and `flowdoc-pdf/pdfium`.

This is a package-boundary change only: PDF behavior, the R2/R6 acceptance,
and the R3 active-content proof are unchanged. **R4 remains open** (the manual
visual corpus pass is not signed) and **R5 remains deferred** (no iPad release
or support claim).
