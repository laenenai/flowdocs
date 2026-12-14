# PDF Security Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the browser and supply-chain controls in place before any untrusted PDF is parsed, so the PDF feature can be enabled without weakening the platform.

**Architecture:** Security headers land in both the Node API and the Go BFF from one documented policy. A PDF threat model and data-classification note become the review authority. CI gains the missing audit, license, and SBOM checks. Worker isolation and PDF active-content/resource policies are requirements referenced by the renderer plans and verified in their tests.

**Tech Stack:** TypeScript/Express, Go `net/http`, GitHub Actions, `cargo audit`/`cargo deny`, `npm audit`, Node scripts.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` (Production security gate)

## Global Constraints

- No PDF parsing is exposed until the headers, threat model, and supply-chain gate are in place.
- CSP must allow `wasm-unsafe-eval` and `worker-src` for the viewer, but not arbitrary scripts or frames.
- Events and logs carry identifiers only, never PDF text, annotation content, tokens, or keys.
- Every task ends with a commit.

## Review Focus

- A response that sets CSP must not break the existing SPA, SSE, Hocuspocus, or asset fetches.
- `frame-ancestors 'none'` and `object-src 'none'` must be present on both the SPA and API responses.
- The Go BFF and Node API must agree on the policy; drift is a defect.
- The security checks must run in CI, not only by hand.
- No secret, token, or PDF content may appear in a security test fixture or log assertion.

---

### Task 1: Write the PDF/WASM threat model and data classification

**Files:**
- Create: `docs/security/PDF_WASM_THREAT_MODEL.md`
- Modify: `docs/SECURITY.md`

**Interfaces:**
- Produces: the threat list, trust boundaries, data classes, and release checklist that later tasks reference.

- [ ] **Step 1: Write the threat model**

Cover: malicious PDF objects, embedded JS/Launch/URI, embedded files, XFA, fonts/CMaps, decompression and object bombs, huge pages, malformed/truncated files, WASM module tampering, worker escape/network, text-layer XSS, annotation geometry abuse, cache leakage, cross-document worker state, and supply-chain compromise. For each: asset, threat, control, verification.

- [ ] **Step 2: Add the data classification**

Classify PDF bytes, thumbnails, extracted text, annotations, comment bodies, and render metrics. State retention, encryption, and audit expectations.

- [ ] **Step 3: Link the release checklist**

Add a PDF section to `docs/SECURITY.md` that points at the threat model and lists the gate items: headers, worker isolation, caps, active-content policy, supply chain, audit, kill switch.

- [ ] **Step 4: Commit**

```bash
git add docs/security/PDF_WASM_THREAT_MODEL.md docs/SECURITY.md
git commit -m "docs: add PDF/WASM threat model and data classification"
```

---

### Task 2: Add security headers to the Node API

**Files:**
- Create: `packages/server/src/security-headers.ts`
- Create: `packages/server/src/security-headers.test.ts`
- Modify: `packages/server/src/api.ts`

**Interfaces:**
- Produces: `securityHeaders(options?): RequestHandler` and `buildCsp({connectSrc, reportOnly}): string`.
- Defaults: `default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self' blob:`, `img-src 'self' blob: data:`, `style-src 'self' 'unsafe-inline'`, `object-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`, `connect-src` from `CSP_CONNECT_SRC` or `'self'`.

- [ ] **Step 1: Write the failing header test**

```ts
test('sets the PDF-safe CSP and hardening headers', async () => {
  const res = await request('/api/health');
  expect(res.headers['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['permissions-policy']).toBeTruthy();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/security-headers.test.ts`
Expected: FAIL because the middleware does not exist.

- [ ] **Step 3: Implement and mount the middleware**

Mount before routes. Keep `connect-src` configurable so the SPA's API, SSE, and Hocuspocus origins can be listed. Do not add COOP/COEP until a renderer proves it needs threads; document the switch.

- [ ] **Step 4: Run the existing API suite and commit**

Run: `npm test -w @lexical-collab/server -- src/security-headers.test.ts src/api-auth-http.test.ts`
Expected: PASS.

```bash
git add packages/server/src/security-headers.ts packages/server/src/security-headers.test.ts packages/server/src/api.ts
git commit -m "feat(server): add PDF-safe security headers"
```

---

### Task 3: Add security headers to the Go BFF and SPA

**Files:**
- Create: `apps/flowdoc-app/internal/httpserver/security_headers.go`
- Create: `apps/flowdoc-app/internal/httpserver/security_headers_test.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server.go`
- Modify: `apps/flowdoc-app/internal/config/config.go`
- Modify: `.env.app.example`

**Interfaces:**
- Produces: `withSecurityHeaders(next http.Handler, cfg SecurityHeadersConfig) http.Handler`.
- Config: `BFF_CSP_CONNECT_SRC`, `BFF_CSP_REPORT_ONLY` (default false), `BFF_HSTS` (default false in dev).

- [ ] **Step 1: Write the failing Go test**

```go
func TestSecurityHeaders(t *testing.T) {
  h := newRouterFixture(t)
  rec := httptest.NewRecorder()
  h.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
  if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "wasm-unsafe-eval") { t.Fatal("missing wasm CSP") }
  if rec.Header().Get("X-Content-Type-Options") != "nosniff" { t.Fatal("missing nosniff") }
  if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") { t.Fatal("missing frame policy") }
}
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run TestSecurityHeaders`
Expected: FAIL.

- [ ] **Step 3: Implement the middleware**

Wrap the whole mux so SPA, `/api` proxy, and `/bff` responses all carry the headers. Do not set CSP on proxied API responses twice; document whether the BFF or Node API owns API CSP. Ensure SSE responses still flush (`FlushInterval: -1`).

- [ ] **Step 4: Run Go tests and commit**

Run: `cd apps/flowdoc-app && go test ./...`
Expected: PASS.

```bash
git add apps/flowdoc-app/internal/httpserver apps/flowdoc-app/internal/config/config.go .env.app.example
git commit -m "feat(bff): add security headers for PDF/WASM"
```

---

### Task 4: Add supply-chain and license gates to CI

**Files:**
- Create: `deny.toml`
- Create: `scripts/sbom.mjs`
- Modify: `.github/workflows/ci.yml`
- Modify: `package.json`
- Modify: `scripts/security-license-allowlist.json` if PDFium or fonts need entries

**Interfaces:**
- Produces: `npm run security:check` running `npm audit --audit-level=high`, the existing release checks, `cargo audit`, and `cargo deny check` when Rust exists.
- Produces: `npm run security:sbom` writing `reports/sbom.cdx.json`.

- [ ] **Step 1: Write the failing CI script test**

```js
test('security:check fails on a high-severity audit finding', async () => {
  const result = await runWithFakeAudit({high: 1});
  expect(result.status).not.toBe(0);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm run security:check -- --self-test`
Expected: FAIL because the script does not exist.

- [ ] **Step 3: Implement the gate**

Reuse `scripts/tree-security-release-checks.mjs` where possible. Add `cargo audit` only when `packages/pdfium-wasm/Cargo.lock` exists, so the job does not fail on a missing Rust project. Pin PDFium and font licenses in the allowlist and notices. Generate a CycloneDX SBOM.

- [ ] **Step 4: Add the CI job**

Add a `security` job using `jdx/mise-action`; run `npm ci`, `npm run security:check`, and SBOM upload. Keep the PDF/WASM job separate so a Rust failure is attributable.

- [ ] **Step 5: Run and commit**

Run: `npm run security:check && npm run security:sbom`
Expected: PASS, or a documented accepted risk in the allowlist.

```bash
git add deny.toml scripts/sbom.mjs .github/workflows/ci.yml package.json scripts/security-license-allowlist.json reports/sbom.cdx.json
git commit -m "ci: enforce security, license, and SBOM gates"
```

---

### Task 5: Add the PDF serving and cache policy

**Files:**
- Create: `packages/server/src/pdf-serving.ts`
- Create: `packages/server/src/pdf-serving.test.ts`
- Modify: `packages/server/src/api.ts` (asset responses)

**Interfaces:**
- Produces: `pdfResponseHeaders(mimeType: string): Record<string, string>` returning `Content-Disposition: attachment`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff` for PDFs; existing image behavior otherwise.

- [ ] **Step 1: Write the failing policy test**

```ts
expect(pdfResponseHeaders('application/pdf')).toMatchObject({
  'Content-Disposition': 'attachment',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
});
expect(pdfResponseHeaders('image/png')['Content-Disposition']).toBeUndefined();
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/pdf-serving.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement and wire the helper**

Use it in the asset GET route when PDF MIME support lands. The helper exists now so Plan 2 cannot forget it. Do not change image cache behavior.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/pdf-serving.test.ts src/api-auth-http.test.ts`
Expected: PASS.

```bash
git add packages/server/src/pdf-serving.ts packages/server/src/pdf-serving.test.ts packages/server/src/api.ts
git commit -m "feat(server): add PDF serving and cache policy"
```
