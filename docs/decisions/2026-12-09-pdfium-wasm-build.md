# Decision: pin the prebuilt `@hyzyla/pdfium` WASM build

- **Status:** Accepted
- **Date:** 2026-12-09
- **Deciders:** PDFium-WASM spike (Task 3)
- **Related:** `docs/superpowers/plans/2026-12-09-pdfium-wasm-spike.md`,
  `packages/pdfium-wasm/vendor/pdfium/README.md`,
  `scripts/pdfium/fetch-pdfium.mjs`

## Context

The FlowDoc PDF block needs PDFium in the browser. The spike plan allows two
ways to obtain the engine:

1. **Prebuilt:** the npm package `@hyzyla/pdfium` bundles PDFium compiled to
   WebAssembly by the pdfium-lib project. The plan says to evaluate it first
   and take it if it exposes render and text APIs.
2. **Self-built:** check out PDFium at a pinned revision and build it with the
   mise-managed `emsdk` (verified available: `mise exec -- emcc --version`
   reports Emscripten 7.0.3).

The evaluation criterion was met by the prebuilt package, version 3.0.1:

- **Render API:** `page.render({scale, render, viewport, ...})` returns raw
  RGBA bitmaps, plus `FPDF_RenderPageBitmap` reachable through the bundled
  emscripten module for the tile clipping the spike needs.
- **Text API:** `page.getText()` returns extracted page text, backed by
  PDFium's `FPDFText_*` C API, which is also exported by the bundled module
  for the per-character boxes Task 5 needs.
- **Packaging:** zero runtime dependencies; a single self-contained ESM bundle
  for the wrapper plus a separate `pdfium.wasm`; documented support for
  Node.js 22+, Chrome 85+, Firefox 79+, Safari 15+, module workers, and
  loading via bundlers or without one.
- **Engine build:** pdfium-lib release `8046d`, built from PDFium's
  `chromium/8046` branch with Emscripten 6.0.0, V8 and XFA disabled.

A self-build was not needed to satisfy the criterion, and it carries risk the
prebuilt avoids: a multi-gigabyte PDFium checkout fetched through
depot_tools/gclient, a long GN/Ninja build, and — decisively — an
Emscripten-targeted static library that cannot be linked into the
`wasm32-unknown-unknown` crate that Task 1's wasm-pack build produces. The
mise-managed emsdk remains installed and working as the fallback if the
prebuilt later proves insufficient.

## Decision

Pin `@hyzyla/pdfium@3.0.1` as the PDFium engine, fetched and verified by
`scripts/pdfium/fetch-pdfium.mjs` into
`packages/pdfium-wasm/vendor/pdfium/` (not committed; see that directory's
README). The script refuses any download whose SHA-256 does not match the
pinned values, verifies every extracted artifact the same way, and writes
`vendor/pdfium/provenance.json`.

### Pins

| Field | Value |
| ----- | ----- |
| Package | `@hyzyla/pdfium` 3.0.1 |
| Tarball | `https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz` |
| Tarball SHA-256 | `39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca` |
| `pdfium.wasm` SHA-256 | `beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c` |
| Engine source | PDFium `chromium/8046` branch, via pdfium-lib release `8046d` |
| Engine toolchain | Emscripten 6.0.0, V8 and XFA disabled |

Per-artifact hashes (including the wrapper `pdfium.mjs` and the upstream
license texts) are pinned inside the fetch script and echoed in
`provenance.json` after every fetch.

### Licensing

The wrapper `@hyzyla/pdfium` is MIT. The bundled `pdfium.wasm` is PDFium
under BSD-3-Clause and Apache-2.0, statically linking third-party components
under their own licenses (FreeType/FTL, HarfBuzz/MIT, ICU, Abseil/Apache-2.0,
libjpeg-turbo, zlib, Little CMS, OpenJPEG, AGG 2.3, fast_float, musl, and
LLVM libc++/compiler-rt). The full component list and license texts are
vendored next to the engine in
`packages/pdfium-wasm/vendor/pdfium/THIRD_PARTY_NOTICES.md` and must ship with
the product if the engine does. This satisfies the spike constraint "PDFium
only, BSD-3-Clause": the renderer is PDFium, and no AGPL engine is involved.

## Integration

Because an Emscripten-built binary cannot be linked into a
`wasm32-unknown-unknown` crate, the Rust facade drives the engine at runtime
instead of compile time:

```
JS viewer → wasm facade (this crate)
              └─ engine module (Rust, wasm32)
                   └─ js/pdfium-glue.mjs  ← registered via init_engine
                        └─ vendored pdfium.mjs + pdfium.wasm (pinned)
```

`js/pdfium-glue.mjs` is the single place that talks to the vendored module
and is free of Node built-ins. `loadPdfium({wasmBinary})` accepts injected
bytes; `loadPdfium({url, expectedSha256})` fetches a browser/worker URL and
verifies it with Web Crypto before initialization. Only the Node test helper
`test-helpers/load-facade.mjs` reads the vendored binary from disk and injects
those bytes. Its open/close sequence mirrors the MIT-licensed loader inside
`@hyzyla/pdfium` (`FPDF_LoadMemDocument` into the engine heap, error mapping
via `FPDF_GetLastError`, `FPDF_CloseDocument` then `free`). Allocation and
PDF engine runtime failures are caught in the adapter, JavaScript boundary
calls use wasm-bindgen's `catch`, and document-open failures surface as typed
`OpenFailed` errors rather than escaping JavaScript exceptions. Everything
above it stays behind the coarse facade contract (`open_document`,
`page_count`, and the later `page_info`, `render_tile`, `text_page`), so a
future engine swap only touches the glue.

Known trade-offs:

- Bytes cross JS → wasm facade → glue → engine heap, one extra copy per
  `open_document`. Acceptable for the ≤15 MiB documents in scope; Task 8
  measures the real cost.
- The engine is a 5.3 MB binary fetched at setup time, not committed. CI and
  fresh clones must run `node scripts/pdfium/fetch-pdfium.mjs` (and
  `npm run build -w pdfium-wasm`) before the Node tests.
- If PDFium upstream fixes are ever needed sooner than pdfium-lib releases
  them, the self-build fallback (pinned revision + mise emsdk) remains
  available and this decision should be revisited.

## Reproducing

```sh
mise exec -- emcc --version                     # fallback toolchain present
node scripts/pdfium/fetch-pdfium.mjs           # download, verify, vendor
mise exec -- npm run build -w pdfium-wasm      # wasm-pack build
npm test -w pdfium-wasm -- tests/open.test.mjs # opens a real PDF
```
