# Vendored PDFium WASM build

This directory holds the pinned, prebuilt PDFium engine used by the
`pdfium-wasm` workspace. The engine binary and its JavaScript wrapper are
**not committed**: they are fetched and hash-verified on demand by

```sh
node scripts/pdfium/fetch-pdfium.mjs
```

The script downloads the npm tarball pinned below, refuses anything whose
SHA-256 does not match, extracts the artifacts listed in
`provenance.json`, and (re)writes that provenance file. Re-running the script
when the artifacts are already present and correct is a no-op that verifies
hashes only, without network access. The decision to pin this build instead
of compiling PDFium from source with emsdk is recorded in
[`docs/decisions/2026-12-09-pdfium-wasm-build.md`](../../../../docs/decisions/2026-12-09-pdfium-wasm-build.md).

## Pin

| Field         | Value |
| ------------- | ----- |
| Package       | `@hyzyla/pdfium` 3.0.1 (npm) |
| Tarball       | `https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz` |
| Tarball SHA-256 | `39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca` |
| `pdfium.wasm` SHA-256 | `beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c` |
| Engine        | PDFium `chromium/8046` branch, built by pdfium-lib release `8046d` with Emscripten 6.0.0 (V8 and XFA disabled) |

Per-artifact hashes are pinned in `scripts/pdfium/fetch-pdfium.mjs` and
recorded after each fetch in `provenance.json`.

## Contents

| File | Purpose |
| ---- | ------- |
| `pdfium.mjs`   | Emscripten glue plus the wrapper API, extracted from the tarball's `dist/index.esm.js` (self-contained ESM, no imports). |
| `pdfium.wasm`  | The PDFium engine binary, extracted from the tarball's `dist/pdfium.wasm`. |
| `provenance.json` | Machine-readable record of the last fetch: source URL, hashes, engine build, licenses, retrieval time. Committed. |
| `LICENSE.md`, `THIRD_PARTY_NOTICES.md` | Upstream license texts, mirrored from the tarball and committed. |

## Licenses

The wrapper `@hyzyla/pdfium` is MIT-licensed. The bundled `pdfium.wasm` is
PDFium under BSD-3-Clause and Apache-2.0, and statically links third-party
components under their own licenses (FreeType, HarfBuzz, ICU, Abseil,
libjpeg-turbo, zlib, Little CMS, OpenJPEG, AGG 2.3, fast_float, musl,
libc++/compiler-rt). The full component list and license texts are in
`THIRD_PARTY_NOTICES.md` in this directory.
