# PDF Production Release Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the four PDF production blockers — server parse isolation, worker-only rendering, PDF audit/metrics, and the kill switch — prove active-content/resource-cap behavior, and record a written GO/NO-GO release decision.

**Architecture:** The server moves `pdf-lib` metadata parsing into a `worker_threads` worker with a hard terminate deadline. The viewer gains a worker-backed `PdfRenderer` that transfers `ImageBitmap`s and never exposes DOM/cookies/network to the engine. A runtime kill switch disables PDF upload and the viewer without a deploy. Audit rows and Prometheus counters record identifiers only. Active-content fixtures and explicit renderer limits prove the security boundary.

**Tech Stack:** TypeScript, Express, `node:worker_threads`, React, Web Workers, Vitest, Playwright, Go BFF, Postgres, prom-client.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` (Production security gate; Audit and observability; Kill switch; End-to-end acceptance)

**Execution prerequisite:** run on `feat/pdf-integration` after Plans 1a–1d, 2, 3, and 4. The current head passes typecheck, flowdoc 480, server 1898, app-web 239, Go tests, build, `pdf:ci`, and `security:check`.

## Global Constraints

- `PDF_FEATURE_ENABLED` (Node) and `BFF_PDF_ENABLED` (Go) default to **false**. Tests and the showcase stack opt in explicitly.
- No PDF parse or render may run on the request/main thread in production.
- A worker breach is a typed error plus a fresh worker; never reuse a worker across documents after panic/OOM.
- Audit and metrics carry identifiers only: actor id, document id, asset id, annotation id, result, request id. Never bodies, quotes, authors' names, or bytes.
- Existing PDF downloads remain available as `attachment` + `no-store` for data recovery even when the feature is disabled.
- No threshold, allowlist, or gate may be worsened to pass. Every task ends with a commit.

## Review Focus

- A crafted ≤15 MiB PDF cannot block the Node event loop; the hard deadline terminates the parse worker.
- The render worker cannot read cookies, storage, the DOM, or the network, and a panic/OOM replaces it.
- Disabling the flag rejects a new PDF upload with a typed 503, closes the viewer, and does not delete existing bytes.
- A viewer cannot create/annotate after the flag flips, even if the dialog was already open.
- Active-content fixtures (JS, Launch, URI, embedded file, XFA) render without executing or fetching.
- Audit rows and metrics contain no content and no unbounded label cardinality.

---

### Task 1: Isolate server PDF parsing in a worker thread

**Files:**
- Create: `packages/server/src/pdf-parse.ts`
- Create: `packages/server/src/pdf-parse-worker.ts`
- Create: `packages/server/src/pdf-parse.test.ts`
- Modify: `packages/server/src/assets.ts`
- Modify: `packages/server/src/env.ts` (`PDF_PARSE_HARD_DEADLINE_MS`, default 10_000; `PDF_PARSE_WORKER_MEMORY_MB`, default 256)
- Modify: `packages/server/package.json` only if the build must emit the worker entry
- Modify: `packages/server/tsup.config.ts` (or equivalent) to emit `pdf-parse-worker.js`

**Interfaces:**
- `parsePdfIsolated(bytes: Uint8Array, limits: PdfLimits): Promise<ProcessedPdf>`; rejects with `MalformedPdfError`, `PdfTooManyPagesError`, `PdfParseTimeoutError`, or `PdfParseWorkerError`.
- The worker receives `{bytes, limits}` with the `ArrayBuffer` transferred and returns `{ok:true, result}` or `{ok:false, code, message}`.
- `processPdf(bytes, limits)` remains the pure parser used by unit tests; `parsePdfIsolated` wraps it.

- [ ] **Step 1: Write the failing responsiveness test**

```ts
test('keeps the event loop responsive and terminates a pathological parse', async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 5);
  await expect(parsePdfIsolated(craftedSlowPdf(15 * 1024 * 1024), limits)).rejects.toBeInstanceOf(PdfParseTimeoutError);
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(10);
});
```

Also test: a normal PDF returns the same page count/boxes as `processPdf`; an over-500-page PDF is rejected; a malformed PDF is a typed error; the worker is terminated and a second call gets a fresh worker; a worker crash rejects typed.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/pdf-parse.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the worker and wrapper**

Use `new Worker(new URL('./pdf-parse-worker.js', import.meta.url), {type: 'module', resourceLimits: {maxOldGenerationSizeMb}})`. Set a hard `setTimeout` that calls `worker.terminate()` and rejects with `PdfParseTimeoutError`. On `message`/`error`/`exit`, settle exactly once and terminate the worker. Do not fall back to the synchronous parser on timeout. Update `uploadAsset` to await `parsePdfIsolated`.

- [ ] **Step 4: Run the focused and full server suites, typecheck, build**

Run: `npm test -w @lexical-collab/server -- src/pdf-parse.test.ts src/assets-pdf.test.ts`, then the full suite with `TEST_DATABASE_URL`, typecheck, and build.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/pdf-parse* packages/server/src/assets.ts packages/server/src/env.ts packages/server/package.json packages/server/tsup.config.ts
git commit -m "feat(pdf): isolate server PDF parsing in a worker"
```

---

### Task 2: Run the PDF engine in a dedicated render worker

**Files:**
- Create: `packages/react/src/pdf/worker/pdfWorker.ts`
- Create: `packages/react/src/pdf/worker/workerRenderer.ts`
- Create: `packages/react/src/pdf/worker/workerRenderer.test.ts`
- Modify: `packages/react/src/pdf/pdfiumRenderer.ts` (factory can select the worker implementation)
- Modify: `packages/react/src/pdf/PdfProvider.tsx` / `PdfNode.tsx` only to default to the worker renderer
- Modify: `apps/flowdoc-app/web/src/pages/PdfShowcasePage.tsx` to use the worker renderer
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- `createWorkerPdfRenderer(options?: {workerFactory?: () => Worker}): PdfRenderer`.
- Protocol: `{id, op: 'open'|'pageInfo'|'renderTile'|'textPage'|'close', ...}`; responses `{id, ok, result|error}`; tile results transfer an `ImageBitmap` (or an `ArrayBuffer` when `ImageBitmap` is unavailable).
- The worker imports the engine only inside the worker; the main thread transfers the engine bytes (fetched once) so the worker has no network. The worker has no DOM access; it renders into `OffscreenCanvas`.
- `close` terminates the worker; a panic/OOM (`error`/`exit` non-zero) terminates and rejects, and the next document gets a fresh worker.

- [ ] **Step 1: Write the failing worker-renderer test**

Use a fake `Worker` that echoes the protocol and returns a small `ImageBitmap`/buffer. Assert: open → pageInfo → renderTile → textPage → close; close terminates; a worker error rejects and discards the worker; two documents never share a worker; a pre-aborted open rejects without posting.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/worker/workerRenderer.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the worker and protocol**

Reuse the probe's worker pattern (`scripts/pdf-probe/probe.mjs`) for the engine call sequence. Keep messages structured-cloneable; transfer buffers/bitmaps; never pass DOM nodes, functions, or the document bytes after transfer.

- [ ] **Step 4: Wire the default renderer and run the suite**

Make `createPdfiumRenderer` default to the worker implementation where `Worker` exists, with the main-thread implementation as an explicit fallback only when the host opts in. Run the flowdoc suite, typecheck, build, and the Plan 4 E2E.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/pdf/worker packages/react/src/pdf/PdfProvider.tsx packages/react/src/pdf/PdfNode.tsx packages/react/src/index.ts apps/flowdoc-app/web/src/pages/PdfShowcasePage.tsx
git commit -m "feat(pdf): render PDFs in a dedicated worker"
```

---

### Task 3: Add the runtime kill switch

**Files:**
- Modify: `packages/server/src/env.ts` — `PDF_FEATURE_ENABLED` default `false`
- Modify: `packages/server/src/api.ts` — reject PDF upload with `503 PdfFeatureDisabled`; keep GET download
- Modify: `apps/flowdoc-app/internal/config/config.go` — `BFF_PDF_ENABLED` default `false`
- Modify: `apps/flowdoc-app/internal/httpserver/server.go` — surface `pdfEnabled` in `GET /bff/config`
- Modify: `apps/flowdoc-app/web/src/api/app.ts` — parse `pdfEnabled`
- Modify: `apps/flowdoc-app/web/src/pages/PdfShowcasePage.tsx` — hide create/upload/open and show a disabled notice; close an open viewer on config refetch false
- Modify: `packages/react/src/pdf/PdfNode.tsx` — render the file-icon fallback when the host passes `pdfEnabled: false`
- Modify: `packages/react/src/pdf/PdfProvider.tsx` / `types.ts` — add the host flag
- Create tests in the server, Go config/handler, app-web, and package.

**Interfaces:**
- `PDF_FEATURE_ENABLED=false` → `POST /api/documents/:id/assets` with a `%PDF-` body returns 503 `PdfFeatureDisabled`, stores nothing; GET of an existing PDF still returns `attachment`/`no-store`.
- `/bff/config` → `{..., pdfEnabled: boolean}`; missing/false is disabled.
- The SPA refetches config on focus; a false value closes the viewer and clears the in-memory thumbnail cache (the package's `PdfThumbnailScope` is per-provider, so unmount/remount is the purge) without a deploy.
- Tests opt in by setting the flags true in the app stack and unit tests.

- [ ] **Step 1: Write the failing tests** for the server 503, the Go config false/true, the SPA disabled state, and the package fallback.
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the flags, config, UI gating, and cache clear.**
- [ ] **Step 4: Run the suites and the Plan 4 E2E with the flags true; run the disabled-path unit tests with false.**
- [ ] **Step 5: Commit** `feat(pdf): add the PDF kill switch`.

---

### Task 4: Emit PDF audit events and metrics

**Files:**
- Create: `migrations/0014_pdf_audit_events.sql` + down
- Create: `packages/server/src/pdf-audit.ts` + test
- Modify: `packages/server/src/api.ts` (asset upload/view/download, annotation create/update/delete, feature-denied)
- Modify: `packages/server/src/metrics.ts` (counters)
- Modify: `packages/server/src/observability.ts` (route/error codes)
- Modify: `apps/flowdoc-app/internal/httpserver/security_headers.go` or a new `csp-report.go` for `POST /api/csp-report`
- Create tests for the audit rows, counters, and CSP report endpoint

**Interfaces:**
- `pdf_audit_events(id, at, actor_id, document_id, asset_id, annotation_id, action, result, request_id)` with an index on `(document_id, at DESC)`; no content columns.
- Actions: `upload`, `view`, `download`, `annotation.create`, `annotation.update`, `annotation.delete`, `worker.failure`, `feature.denied`.
- Metrics: `flowdoc_pdf_parse_failures_total`, `flowdoc_pdf_worker_crashes_total`, `flowdoc_pdf_oom_total`, `flowdoc_pdf_csp_reports_total`; labels limited to a small result/action set.
- `POST /api/csp-report` accepts a CSP report, increments the counter, and logs a sanitized event; it must be rate-limited and unauthenticated (CSP reports carry no credentials), with a body cap.

- [ ] **Step 1: Write the failing audit/counter tests** (real DB where possible).
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the migration, audit helper, route hooks, counters, and CSP report.**
- [ ] **Step 4: Run the focused and full server suites, typecheck, and the security check.**
- [ ] **Step 5: Commit** `feat(pdf): audit PDF access and worker failures`.

---

### Task 5: Prove active-content and resource-cap behavior

**Files:**
- Create: `packages/pdfium-wasm/test-fixtures/security/*` (JS action, Launch, URI, embedded file, XFA; generated, no customer data)
- Create: `packages/pdfium-wasm/tests/active-content.test.mjs`
- Modify: `packages/pdfium-wasm/src/lib.rs` / `js/pdfium-glue.mjs` for explicit caps (max page area, max decoded bytes/objects/depth if the vendored API exposes them)
- Modify: `docs/security/PDF_WASM_THREAT_MODEL.md` (build flags and evidence)
- Create a build-flag assertion in the Rust/CI job

**Interfaces:**
- The fixtures render without executing JS, launching a URI, writing an embedded file, or processing XFA; assert no network/DOM side effect and a typed error for an unsupported feature where PDFium rejects.
- Caps: a page area above the limit or a decoded stream above the budget is a typed `ResourceLimitError`, not OOM; the render worker is terminated and replaced.
- The PDFium build flags are asserted in CI (JS disabled, XFA disabled, no external streams) or the decision is recorded as an accepted, named risk.

- [ ] **Step 1: Generate the fixtures and write the failing tests.**
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement the caps and the build-flag assertion.**
- [ ] **Step 4: Run the Rust/Node/CI gates and the E2E.**
- [ ] **Step 5: Commit** `test(pdf): prove active-content and resource-cap behavior`.

---

### Task 6: Write the release decision

**Files:**
- Create: `reports/pdf-release-gate.md`
- Modify: `docs/SECURITY.md` and `docs/security/PDF_WASM_THREAT_MODEL.md` (gate evidence)
- Regenerate: `reports/sbom.cdx.json`, `docs/guide.html`, `docs/mcp-tools.json`

**Interfaces:**
- The report names each gate item, its evidence command/artifact, and GO/NO-GO. Any open item is named; no averaging.
- The release decision is **GO** only if Tasks 1–5 pass, the Plan 4 Chromium+WebKit E2E passes with the flags true, and the physical iPad probe is either completed or explicitly deferred with sign-off.

- [ ] **Step 1: Run the full gate**: typecheck, flowdoc, server (real DB), app-web, Go, `mise run pdf:ci`, `mise run app:test`, `npm run security:check`, the Chromium+WebKit E2E, and the archive suite.
- [ ] **Step 2: Fill the report** with the exact results and the remaining named risks (physical iPad, visual corpus pass).
- [ ] **Step 3: Regenerate the SBOM/docs and commit** `docs: record the PDF production release decision`.
