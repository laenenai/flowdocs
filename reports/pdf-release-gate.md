# PDF production release gate — decision record

**Date:** 2026-12-10
**Branch:** `feat/pdf-integration`
**Gate commit:** `d797b24` (this record is committed on top)
**Decision:** **NO-GO for production enablement.** The feature is complete, default-off, and
acceptance-tested; six named items still block enabling `PDF_FEATURE_ENABLED` /
`BFF_PDF_ENABLED` in production. This is not a request to change code before the
next review — it is the honest state of the gate.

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
| 6 | **Active content (engine + host realm)** | 25 generated synthetic fixtures (JS, Launch, URI, embedded file, XFA, oversized page, Flate bombs in direct/indirect/escaped/comment forms, forward/backward length, object/xref streams); real PDFium; no JS/XFA/action/host side effects observed; build-flag/artifact assertion in the `pdfium-wasm` CI job | ⚠️ engine-side ✅, browser-side open (R3) |
| 7 | **Resource caps** | 15 MiB input; 14,400 pt side; 25,000,000 pt² area; 64 MiB per decoded Flate stream; 256 MiB aggregate; linear, budgeted preflight with fail-closed object/token/depth budgets; 15 MiB adversarial input rejected in ~90 ms with zero engine opens; typed `ResourceLimitError` → fatal worker → fresh worker (real browser probe) | ⚠️ single-Flate ✅, other codecs open (R1), object/depth open (R2) |
| 8 | **End-to-end acceptance** | `scripts/pdf-e2e.mjs`, one isolated Dex → Go BFF → Node API → Vite → Postgres/Redis stack; Chromium **PASS**, WebKit **PASS**; independent native clipboard; observed SSE `event → pin` causality (**41 ms** Chromium, **44 ms** WebKit; `pinBeforeEvent=false`); find highlight; resolve + reload persistence; ink fraction; fail-closed teardown | ✅ |
| 9 | **Supply chain** | `npm run security:check` PASS (0 high/critical, 0 blocking license, 2 accepted-risk exceptions); `cargo audit`/`cargo deny` PASS; SBOM regenerated; engine pinned by revision + SHA-256 | ✅ |
| 10 | **Regression suites** | typecheck; flowdoc **512**; server **1966** (real Postgres); app-web **246**; Go **9 packages**; build; `mise run pdf:ci` **15**; docs checks | ✅ |

`docs/SECURITY.md` §8 carries the requirement table; this record is the
evidence/decision companion.

---

## 2. Named open items (block production enablement)

| ID | Item | Why it blocks | Compensating control today | Close-out |
| --- | --- | --- | --- | --- |
| **R1** | Non-single-Flate expansion is not preflight-capped: LZW, RunLength, image codecs (DCT/JPX/JBIG2/CCITT), multi/stacked filters, and filters reached through object streams. | Gate item 3 requires decoded-stream caps. A crafted multi-codec stream can expand inside PDFium beyond the preflight budget. | 15 MiB file cap, 256 MB aggregate *preflight* accounting for Flate/raw, WASM heap limit, 30 s request deadline, worker termination + replacement, no DOM/network in the worker. | Add codec-aware accounting or an engine-side decoded-bytes budget; extend the bomb fixture matrix; re-review. |
| **R2** | No generic object-count/depth cap; the prebuilt public API exposes no object-graph traversal. | The threat model's 200k-object / depth-64 budget is unenforced. | Linear preflight budgets (objects/streams/tokens/depth) on the *stream inventory path*, 15 MiB cap, worker memory/deadline. | Build/pdfium with an introspection hook, or a security-approved alternative; fixture + measured memory proof. |
| **R3** | Browser-level active-content evidence is limited to build flags + host-realm sentinels; no positive control that a JS-enabled engine could not execute in an internal realm, and XFA-only (no static page) is uncovered. | Gate item 4 wants "nothing executes/navigates/fetches" proven, not inferred. | Build assertion on the actual upstream recipe/artifacts; URI/Launch/attachment fixtures inert in the engine; CSP `script-src 'self' 'wasm-unsafe-eval'`, `object-src 'none'`. | Add a real-browser side-effect probe (fetch/beacon/navigation/SubmitForm sinks) and an XFA-only fixture, or obtain a signed risk acceptance. |
| **R4** | Manual visual corpus pass not performed (page-by-page rendering/layout/text). | Quality gate for born-digital documents; automated ink/find checks do not catch every layout defect. | Automated corpus render/text tests and the two-browser showcase. | Human pass over the approved corpus (SEC EDGAR public record, UN DESA CC BY 3.0 IGO, generated fixtures), recorded. |
| **R5** | Physical iPad / iOS Safari probe not performed. | The desktop-first product has an iPad fast-follow; WebKit-on-Linux is not a device. | Desktop Playwright WebKit passes; worker fallback path exists. | Real-device probe of worker `OffscreenCanvas`, `ImageBitmap`, touch selection, and file upload. |
| **R6** | The vendored PDFium is a prebuilt binary; the build assertion checks the pinned recipe and artifact hashes but is not reproducible-build attestation. | Supply-chain gate item 5 says "reproducible". | Revision + SHA-256 pin, hash assertion in CI, license/notices, `cargo audit`/`cargo deny`. | Build from source with a recorded toolchain, or document a signed exception. |

Additionally, the local macOS WebKit run requires a live display (a locked
display moves the window offscreen and offsets input); the harness now fails
fast with the `caffeinate` remedy. This is an environment note, not a product
risk.

---

## 3. Deferrals requiring explicit sign-off

The plan allows the iPad probe to be "explicitly deferred with sign-off". No
sign-off is recorded in this repository, so **R4 and R5 are open, not deferred**.

---

## 4. What would make this GO

1. Close R1 and R2 with engine-side decoded-byte/object accounting and the
   corresponding bomb fixtures, re-reviewed.
2. Close R3 with a real-browser active-content probe (or a signed acceptance).
3. Record the manual corpus pass (R4) and the physical iPad probe (R5), or
   obtain written product-owner sign-off for each.
4. Resolve R6 (reproducible build or signed exception).
5. Re-run §5 on the resulting commit and update this record to GO.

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
| Engineering (CTO) | maintainer | **Accept NO-GO**; `PDF_FEATURE_ENABLED` / `BFF_PDF_ENABLED` stay false; enable only after R1–R3 close and R4–R6 complete or are signed | 2026-12-10 |
| Product (CPO) | — | — | — |
| Security (CISO) | — | — | — |

Accepted means the default-off capability may merge and ship; it does not
authorize enabling PDF in any environment. The isolated E2E stack still opts in
explicitly (`PDF_FEATURE_ENABLED=true`, `BFF_PDF_ENABLED=true`) because that is
the only place the shipped path is exercised end to end.
