# PDFium-WASM Toolchain and Corpus Spike Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove that PDFium compiled to WASM can render and extract text from a safe generated/public corpus at the quality and speed the FlowDoc PDF block needs, or stop before building the block.

**Architecture:** A Rust crate in `packages/pdfium-wasm/` wraps PDFium behind a coarse, buffer-in/buffer-out facade and builds with `wasm-pack`. A Node harness drives that module against a generated corpus, compares renders to poppler reference images, records timings and memory, and produces a written go/no-go report.

**Tech Stack:** mise-managed Rust, `wasm-bindgen`, `wasm-pack`, `emsdk`, `cmake`, `ninja`, and poppler; PDFium WASM, Node 22, Vitest, `sharp`, `pdf-lib`, LibreOffice (`soffice`), Playwright WebKit.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md`

## Global Constraints

- PDFium only, BSD-3-Clause. No MuPDF, no AGPL renderer.
- Documents in scope: born-digital, under 500 pages and 15 MiB per file.
- No customer data. The corpus is generated or permissively licensed public material, with provenance.
- The Rust facade is coarse: `open_document`, `page_count`, `page_info`, `render_tile`, `text_page`. No per-glyph or per-frame calls.
- Desktop Chrome, Firefox, and Safari are launch targets; iPad is measured here but not launch-blocking.
- Every task ends with a commit.
- All build tools are pinned in `mise.toml`; CI uses the existing `jdx/mise-action` and `mise exec`. No brew or global `cargo install` for these tools.

## Review Focus

- A malformed or truncated PDF must return a typed error and never crash or hang the worker.
- A rotated page, or a page whose CropBox differs from its MediaBox, must render and map text correctly.
- CJK, Arabic, and Hebrew text must not lose glyphs or come back in the wrong order.
- A 500-page generated document must stay inside the memory budget and not OOM.
- Safari and iPad worker `OffscreenCanvas` plus `ImageBitmap` must be proven, not assumed.

---

### Task 1: Pin the Rust/WASM toolchain and prove a trivial build

**Files:**
- Modify: `mise.toml`
- Modify: `.github/workflows/ci.yml`
- Create: `packages/pdfium-wasm/Cargo.toml`
- Create: `packages/pdfium-wasm/src/lib.rs`
- Create: `packages/pdfium-wasm/package.json`
- Modify: `.gitignore`

**Interfaces:**
- Produces: `packages/pdfium-wasm` is an npm workspace package named `pdfium-wasm` with scripts `build` and `test`.
- Produces: `facade_version() -> &'static str` returning `env!("CARGO_PKG_VERSION")`.

- [ ] **Step 1: Add and install the toolchain through mise**

Add to `mise.toml` under `[tools]`:

```toml
rust = "stable"
cmake = "4.5"
ninja = "1.13"
emsdk = "7.0"
"cargo:wasm-pack" = "0.15"
poppler = "26.12"
```

Run `mise install`, then `mise exec -- rustup target add wasm32-unknown-unknown`. Verify `mise exec -- rustc --version`, `mise exec -- wasm-pack --version`, `mise exec -- emcc --version`, and `mise exec -- cmake --version`. If a listed version is unavailable, use the nearest version `mise ls-remote` reports and record it. Do not install these with brew or global cargo.

- [ ] **Step 2: Write the failing native test**

```rust
// packages/pdfium-wasm/src/lib.rs
#[cfg(test)]
mod tests {
    #[test]
    fn version_is_non_empty() {
        assert!(!super::facade_version().is_empty());
    }
}
```

- [ ] **Step 3: Run it to verify it fails**

Run: `cd packages/pdfium-wasm && cargo test`
Expected: FAIL because `facade_version` does not exist.

- [ ] **Step 4: Implement the version function**

```rust
pub fn facade_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
```

- [ ] **Step 5: Run tests and the WASM build**

Run: `cargo test` then `wasm-pack build --target web --release --out-dir pkg`
Expected: native test PASS; `packages/pdfium-wasm/pkg/pdfium_wasm_bg.wasm` exists.

- [ ] **Step 6: Add CI and ignores**

Add a CI job that runs `mise install`, `mise exec -- rustup target add wasm32-unknown-unknown`, `mise exec -- cargo test`, and `mise exec -- wasm-pack build`. Add `packages/pdfium-wasm/target/` and `packages/pdfium-wasm/pkg/` to `.gitignore`.

- [ ] **Step 7: Commit**

```bash
git add mise.toml .github/workflows/ci.yml .gitignore packages/pdfium-wasm
git commit -m "build: pin Rust/WASM toolchain for PDFium spike"
```

---

### Task 2: Define the facade contract and pure geometry tests

**Files:**
- Create: `packages/pdfium-wasm/src/types.rs`
- Create: `packages/pdfium-wasm/src/geometry.rs`
- Modify: `packages/pdfium-wasm/src/lib.rs`

**Interfaces:**
- Produces:
  ```rust
  pub struct Rect { pub x: f32, pub y: f32, pub w: f32, pub h: f32 }
  pub struct PageInfo { pub width_pt: f32, pub height_pt: f32, pub rotation: i32,
                        pub media_box: Rect, pub crop_box: Rect, pub user_unit: f32 }
  pub struct TextChar { pub unicode: u32, pub x: f32, pub y: f32,
                        pub w: f32, pub h: f32, pub size: f32, pub dir: f32 }
  pub fn tile_rects(page: Rect, tile_css_px: f32, scale: f32) -> Vec<Rect>;
  ```

- [ ] **Step 1: Write the failing geometry test**

```rust
#[test]
fn tiles_cover_the_page_without_overlap() {
    let page = Rect { x: 0.0, y: 0.0, w: 612.0, h: 792.0 };
    let tiles = tile_rects(page, 512.0, 1.0);
    assert!(tiles.len() >= 4);
    assert_eq!(tiles.iter().map(|t| t.w * t.h).sum::<f32>(), 612.0 * 792.0);
}
```

- [ ] **Step 2: Run it to verify it fails**

Run: `cargo test tiles_cover -- --nocapture`
Expected: FAIL because `tile_rects` does not exist.

- [ ] **Step 3: Implement `Rect`, `PageInfo`, `TextChar`, and `tile_rects`**

Tile in PDF points: `tile_pt = tile_css_px / scale`, clipped at page edges. Keep `f32` only in this layer; the viewer may use `f64` later.

- [ ] **Step 4: Run tests**

Run: `cargo test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/pdfium-wasm/src
git commit -m "feat(pdfium-wasm): define facade types and tile geometry"
```

---

### Task 3: Obtain a pinned PDFium WASM build and open a document

**Files:**
- Create: `scripts/pdfium/fetch-pdfium.mjs`
- Create: `packages/pdfium-wasm/vendor/pdfium/README.md`
- Create: `packages/pdfium-wasm/tests/open.test.mjs`
- Create: `docs/decisions/2026-12-09-pdfium-wasm-build.md`
- Modify: `packages/pdfium-wasm/src/lib.rs`
- Modify: `packages/pdfium-wasm/package.json`

**Interfaces:**
- Produces:
  ```rust
  pub struct PdfDocument { /* handle */ }
  impl PdfDocument {
      pub fn open(bytes: &[u8]) -> Result<PdfDocument, PdfError>;
      pub fn page_count(&self) -> u32;
  }
  pub struct PdfError { pub code: &'static str, pub message: String }
  ```

- [ ] **Step 1: Write the failing Node test**

```js
// packages/pdfium-wasm/tests/open.test.mjs
import {test, expect} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';
import {readFileSync} from 'node:fs';

test('opens a one-page PDF', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/one-page.pdf'));
  expect(doc.page_count()).toBe(1);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w pdfium-wasm -- tests/open.test.mjs`
Expected: FAIL because the helper and binding do not exist.

- [ ] **Step 3: Acquire and pin PDFium**

Evaluate `@hyzyla/pdfium` first; if it exposes render and text APIs, fetch it, pin the exact version and SHA-256, and record the license in `docs/decisions/2026-12-09-pdfium-wasm-build.md`. If it does not, build PDFium from a pinned revision with the mise-managed `emsdk` (`mise exec -- emcc --version` must succeed); record the revision and build flags. `scripts/pdfium/fetch-pdfium.mjs` must verify the SHA-256 and write a provenance JSON.

- [ ] **Step 4: Implement `PdfDocument::open` and `page_count`**

Load PDFium through the facade. Convert a failed load into `PdfError { code: "OpenFailed" }`; never `unwrap()` on untrusted bytes. `page_count` returns 0 for an empty document.

- [ ] **Step 5: Add a negative test**

```js
expect(() => facade.open_document(Buffer.from('not a pdf'))).toThrow(/OpenFailed/);
```

- [ ] **Step 6: Run tests and commit**

Run: `npm test -w pdfium-wasm -- tests/open.test.mjs`
Expected: PASS.

```bash
git add scripts/pdfium packages/pdfium-wasm docs/decisions/2026-12-09-pdfium-wasm-build.md
git commit -m "feat(pdfium-wasm): open documents through pinned PDFium build"
```

---

### Task 4: Render a tile and match a reference image

**Files:**
- Create: `packages/pdfium-wasm/tests/render.test.mjs`
- Create: `packages/pdfium-wasm/test-fixtures/shapes.pdf`
- Create: `scripts/pdf-corpus/compare.mjs`
- Modify: `packages/pdfium-wasm/src/lib.rs`

**Interfaces:**
- Produces: `render_tile(page: u32, clip: Rect, scale: f32, rotation: i32) -> Result<Vec<u8>, PdfError>` returning RGBA, `clip` in PDF points.

- [ ] **Step 1: Generate the fixture and reference**

Create a one-page PDF with a filled rectangle, a diagonal line, and 12 pt text. Render the reference with `pdftoppm -r 144 -png` and record its SHA-256.

- [ ] **Step 2: Write the failing render test**

```js
const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
const rgba = doc.render_tile(0, {x: 0, y: 0, w: 612, h: 792}, 2.0, 0);
const png = await rgbaToPng(rgba, 1224, 1584);
expect(mismatchRatio(png, referencePng)).toBeLessThan(0.005);
```

- [ ] **Step 3: Run it to verify it fails**

Run: `npm test -w pdfium-wasm -- tests/render.test.mjs`
Expected: FAIL because `render_tile` does not exist.

- [ ] **Step 4: Implement `render_tile`**

Create a PDFium bitmap for the clipped device rect, render with the page matrix, copy RGBA out, and free every PDFium handle. Return `PdfError { code: "RenderFailed" }` on failure.

- [ ] **Step 5: Run tests and commit**

Run: `npm test -w pdfium-wasm -- tests/render.test.mjs`
Expected: PASS.

```bash
git add packages/pdfium-wasm scripts/pdf-corpus/compare.mjs
git commit -m "feat(pdfium-wasm): render clipped tiles with reference-image test"
```

---

### Task 5: Extract text in reading order, including CJK

**Files:**
- Create: `packages/pdfium-wasm/tests/text.test.mjs`
- Create: `packages/pdfium-wasm/test-fixtures/two-columns-cjk.pdf`
- Modify: `packages/pdfium-wasm/src/lib.rs`

**Interfaces:**
- Produces: `text_page(page: u32) -> Result<Vec<TextChar>, PdfError>` with page-space boxes and Unicode scalars.

- [ ] **Step 1: Write the failing test**

```js
const chars = doc.text_page(0);
const text = chars.map(c => String.fromCodePoint(c.unicode)).join('');
expect(text.indexOf('Heading')).toBeLessThan(text.indexOf('Left column'));
expect(text.indexOf('Left column')).toBeLessThan(text.indexOf('Right column'));
expect(text).toContain('日本語');
expect(text).toContain('العربية');
expect(text).toContain('עברית');
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w pdfium-wasm -- tests/text.test.mjs`
Expected: FAIL because `text_page` does not exist.

- [ ] **Step 3: Implement `text_page`**

Use PDFium's text page APIs: load the page text, count characters, read Unicode, read each character box, font size, and angle. Free the text page. Skip characters with invalid Unicode (0 or surrogate-only) but keep their boxes out of the result.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w pdfium-wasm -- tests/text.test.mjs`
Expected: PASS.

```bash
git add packages/pdfium-wasm
git commit -m "feat(pdfium-wasm): extract text characters in reading order"
```

---

### Task 6: Generate the Tier 1 corpus with provenance

**Files:**
- Create: `scripts/pdf-corpus/sources/` (HTML, CSV, flat-ODF inputs)
- Create: `scripts/pdf-corpus/generate.mjs`
- Create: `scripts/pdf-corpus/provenance.json`
- Create: `packages/pdfium-wasm/tests/corpus.test.mjs`
- Modify: `package.json` (dev dependencies `pdf-lib`, `sharp`, `pixelmatch`, `pngjs` if absent)
- Modify: `.gitignore` (`packages/pdfium-wasm/test-fixtures/generated/`)

**Interfaces:**
- Produces: at least 30 fixtures under `packages/pdfium-wasm/test-fixtures/generated/`, each listed in `provenance.json` with `{id, path, source, license, sha256, notes}`.

- [ ] **Step 1: Write the failing corpus test**

```js
test('generates the gate corpus with provenance', async () => {
  const provenance = JSON.parse(readFileSync('scripts/pdf-corpus/provenance.json'));
  expect(provenance.fixtures.length).toBeGreaterThanOrEqual(30);
  for (const f of provenance.fixtures) {
    expect(existsSync(f.path)).toBe(true);
    expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(f.source).toBeTruthy();
    expect(f.license).toBeTruthy();
  }
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w pdfium-wasm -- tests/corpus.test.mjs`
Expected: FAIL because the corpus does not exist.

- [ ] **Step 3: Implement the generator**

Use `soffice --headless --convert-to pdf` for text, decks, and spreadsheets. Build simple HTML/CSV/flat-ODF sources in the script. Use `pdf-lib` for image-to-PDF and for rotated/CropBox fixtures, `sharp` for synthetic images, and qpdf-free byte edits for the two malformed fixtures. Generate fake scans by rasterizing a generated PDF and re-wrapping it with `pdf-lib`. Include the 500-page fixture, CJK/Arabic/Hebrew fixtures, transparency/gradient fixtures, and page-box variants.

- [ ] **Step 4: Generate, hash, and record provenance**

Run the generator, compute each SHA-256, and write `provenance.json`. Assert no fixture exceeds 15 MiB.

- [ ] **Step 5: Add the rotated/CropBox contract test**

```js
const doc = facade.open_document(readFileSync(fixture('rotated-cropbox.pdf')));
const info = doc.page_info(0);
expect(info.rotation).toBe(90);
expect(info.crop_box).not.toEqual(info.media_box);
expect(() => doc.render_tile(0, info.crop_box, 1.0, info.rotation)).not.toThrow();
```

- [ ] **Step 6: Run tests and commit**

Run: `npm test -w pdfium-wasm -- tests/corpus.test.mjs`
Expected: PASS.

```bash
git add scripts/pdf-corpus package.json package-lock.json .gitignore
git commit -m "test: generate safe PDF gate corpus with provenance"
```

---

### Task 7: Fetch the Tier 2 public fixtures by pinned hash

**Files:**
- Create: `scripts/pdf-corpus/fetch-public.mjs`
- Create: `scripts/pdf-corpus/public-sources.json`
- Modify: `.gitignore` (`packages/pdfium-wasm/test-fixtures/public/`)
- Modify: `scripts/pdf-corpus/provenance.json` generation

**Interfaces:**
- Produces: `fetch-public.mjs` downloads each source to the path in `public-sources.json`, verifies SHA-256, and refuses on mismatch.

- [ ] **Step 1: Write five source entries**

Use GovInfo, SEC EDGAR, an IRS form, a World Bank report, and a UN/WHO report. Record `{id, url, sha256, license, retrievedAt}`. Do not include court, land, medical, or personnel records.

- [ ] **Step 2: Write a hash-mismatch test**

Run the fetcher against a deliberately wrong hash and assert it exits non-zero without writing the file.

- [ ] **Step 3: Implement and run the fetcher**

Run: `node scripts/pdf-corpus/fetch-public.mjs`
Expected: five files downloaded and verified.

- [ ] **Step 4: Commit**

```bash
git add scripts/pdf-corpus/fetch-public.mjs scripts/pdf-corpus/public-sources.json .gitignore
git commit -m "test: pin public PDF fixtures by hash and license"
```

---

### Task 8: Benchmark startup, tiles, and memory

**Files:**
- Create: `scripts/pdf-corpus/bench.mjs`
- Create: `packages/pdfium-wasm/tests/perf.test.mjs`
- Create: `reports/pdfium-wasm-gate.json`

**Interfaces:**
- Produces: `bench.mjs` writes `{coldStartMs, firstPageMs, tileP50Ms, tileP95Ms, wasmHeapBytes, fixtures: [...]}`.

- [ ] **Step 1: Write the failing threshold test**

```js
const report = JSON.parse(readFileSync('reports/pdfium-wasm-gate.json'));
expect(report.coldStartMs).toBeLessThan(3000);
expect(report.tileP95Ms).toBeLessThan(16);
expect(report.wasmHeapBytes).toBeLessThan(400 * 1024 * 1024);
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w pdfium-wasm -- tests/perf.test.mjs`
Expected: FAIL because the report does not exist.

- [ ] **Step 3: Implement the harness**

Time module instantiation, first page render, and 20 tile renders per fixture at 144 dpi. Read the WASM memory size from the module. Write the JSON report. Record failures per fixture instead of throwing.

- [ ] **Step 4: Add the explicit 500-page memory test**

```js
const doc = facade.open_document(readFileSync(fixture('500-pages.pdf')));
expect(doc.page_count()).toBe(500);
doc.render_tile(499, {x: 0, y: 0, w: 612, h: 792}, 1.0, 0);
expect(report.wasmHeapBytes).toBeLessThan(400 * 1024 * 1024);
```

- [ ] **Step 5: Run the benchmark and the test**

Run: `node scripts/pdf-corpus/bench.mjs` then `npm test -w pdfium-wasm -- tests/perf.test.mjs`
Expected: PASS, or a report that documents the failing fixtures and thresholds.

- [ ] **Step 6: Commit**

```bash
git add scripts/pdf-corpus/bench.mjs packages/pdfium-wasm/tests/perf.test.mjs reports/pdfium-wasm-gate.json
git commit -m "test: benchmark PDFium-WASM startup, tiles, and memory"
```

---

### Task 9: Prove Safari and iPad worker rendering

**Files:**
- Create: `scripts/pdf-probe/index.html`
- Create: `scripts/pdf-probe/probe.mjs`
- Create: `scripts/pdf-probe/probe.spec.ts`
- Modify: `playwright.config.ts` if one exists, otherwise create `scripts/pdf-probe/playwright.config.ts`

**Interfaces:**
- Produces: a page that loads the WASM module in a worker, renders a tile to `OffscreenCanvas`, transfers an `ImageBitmap`, and reports `{ok, ms, error}` to the window.

- [ ] **Step 1: Write the failing WebKit test**

```ts
test('renders in a worker on WebKit', async ({page}) => {
  await page.goto('/scripts/pdf-probe/index.html');
  const result = await page.evaluate(() => (window as any).__probeResult);
  expect(result.ok).toBe(true);
  expect(result.error).toBeUndefined();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx playwright test scripts/pdf-probe/probe.spec.ts --project=webkit`
Expected: FAIL because the probe page does not exist.

- [ ] **Step 3: Implement the probe**

Load the facade in a dedicated worker, open a fixture, render a 512 px tile into an `OffscreenCanvas`, call `transferToImageBitmap`, and post timing back. Report `OffscreenCanvas` and `ImageBitmap` support explicitly. Add a manual iPad checklist to the gate report.

- [ ] **Step 4: Run the test and commit**

Run: `npx playwright test scripts/pdf-probe/probe.spec.ts --project=webkit`
Expected: PASS on WebKit, or a recorded failure that blocks the gate.

```bash
git add scripts/pdf-probe
git commit -m "test: probe worker OffscreenCanvas rendering on WebKit"
```

---

### Task 10: Write the gate report and decide

**Files:**
- Create: `reports/pdfium-wasm-gate.md`

**Interfaces:**
- Consumes: `reports/pdfium-wasm-gate.json`, corpus provenance, Safari probe output.
- Produces: a written Go/No-Go decision naming every failing fixture.

- [ ] **Step 1: Complete the per-fixture table**

For each gate fixture record: render pass/fail, text order pass/fail, search/select/copy pass/fail, tile p95, memory, and notes.

- [ ] **Step 2: Verify the gate criteria**

Pass requires no visible defects, no missing glyphs, correct text order, and working search/select/copy on every gate document. Any failure is listed, not averaged away.

- [ ] **Step 3: State the decision**

Write `GO`, or `NO-GO` with the measurement sheet and the next choice (direct PDFium-WASM binding, or stop and revisit). Do not propose PDF.js as a silent downgrade.

- [ ] **Step 4: Commit**

```bash
git add reports/pdfium-wasm-gate.md
git commit -m "docs: record PDFium-WASM gate decision"
```
