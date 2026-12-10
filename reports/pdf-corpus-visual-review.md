# PDF corpus visual review — quantitative evidence

**Status: quantitative artifacts were generated for every page the facade opened. Any open/page failures are listed below and are not a render pass. Visual verdicts are pending the lead’s inspection. No visual pass is claimed.**

## Method and exact command

- Run from the repository root: `node scripts/pdf-corpus/render-review.mjs`.
- Enumerated `packages/pdfium-wasm/test-fixtures/generated/*.pdf` and local public fixtures recorded in `scripts/pdf-corpus/provenance.json`; excluded `test-fixtures/security` and made no network requests. Generated files are ordered by filename, then public files in provenance order.
- Loaded the real built `pdfium-wasm` package facade with `loadPdfium()`; called `open_document`, then `page_info`, `render_tile`, and `text_page` for every page of each opened document. Open failures are preserved as quantitative failures, never counted as successful renders.
- Rendered each full CropBox at 1.5× (108 DPI), with 512-device-pixel tiles where required (nonzero rotations use one full-page raster), assembled the RGBA page, and wrote one non-empty RGBA PNG using Node `zlib` and PNG chunks (no new dependency). Render time includes `render_tile` calls and RGBA assembly, excluding PNG encoding and text extraction.
- Ink is a white-composited luminance below 245 using Rec. 709 weights. Non-white rows/columns count rows/columns containing at least one ink pixel. Edge ink flags (top/right/bottom/left) are clipping-review signals, not defect verdicts.
- Text length is the number of facade character records/Unicode code points. Character coverage reports unique non-whitespace code points and replacement-character count. First/last comparisons are `n/a` where provenance supplies no expected source text; no proxy comparison was substituted.
- Review images and the script-free contact sheet are in [`pdf-corpus-review/index.html`](pdf-corpus-review/index.html). Runtime: 58750.856 ms.

## Counts

| Metric | Count/value |
|---|---:|
| Approved generated PDFs enumerated | 32 |
| Public PDFs present locally | 5 |
| Public PDFs not fetched | 0 |
| Documents opened | 35 / 37 |
| Expected typed-open rejections (no page render) | 1 |
| Pages reported by facade for opened documents | 846 |
| Pages recorded in public-source provenance but unreachable after a failed open | 64 |
| Expected review pages (opened + public-source count for failed opens) | 910 |
| Pages rendered and measured | 846 |
| Non-empty PNGs verified | 846 |
| Unexpected open/page render/measurement failures | 1 |
| Total extracted characters | 1089348 |
| Pages with any edge-ink signal | 60 |
| PNG bytes | 72543008 |

## Provenance and file totals

License/source lines are copied from `scripts/pdf-corpus/provenance.json`.

| File | Tier | Path | License | Source | Pages | PNGs | Status/error |
|---|---|---|---|---|---:|---:|---|
| cropbox-offset | generated | `packages/pdfium-wasm/test-fixtures/generated/cropbox-offset.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| deck-slides | generated | `packages/pdfium-wasm/test-fixtures/generated/deck-slides.pdf` | MIT | scripts/pdf-corpus/sources/deck-slides.fodp rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 6 | 6 | present |
| fake-scan-color | generated | `packages/pdfium-wasm/test-fixtures/generated/fake-scan-color.pdf` | MIT | rasterized from deck-slides.pdf (poppler 26.12.0 pdftoppm) and re-wrapped with pdf-lib 1.17.1 in scripts/pdf-corpus/generate.mjs | 1 | 1 | present |
| fake-scan-grayscale | generated | `packages/pdfium-wasm/test-fixtures/generated/fake-scan-grayscale.pdf` | MIT | rasterized from text-report-en.pdf (poppler 26.12.0 pdftoppm) and re-wrapped with pdf-lib 1.17.1 in scripts/pdf-corpus/generate.mjs | 1 | 1 | present |
| image-gradient | generated | `packages/pdfium-wasm/test-fixtures/generated/image-gradient.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| image-jpeg-landscape | generated | `packages/pdfium-wasm/test-fixtures/generated/image-jpeg-landscape.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| image-jpeg-portrait | generated | `packages/pdfium-wasm/test-fixtures/generated/image-jpeg-portrait.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| image-multi-page | generated | `packages/pdfium-wasm/test-fixtures/generated/image-multi-page.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 3 | 3 | present |
| image-png-alpha | generated | `packages/pdfium-wasm/test-fixtures/generated/image-png-alpha.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| image-png-large | generated | `packages/pdfium-wasm/test-fixtures/generated/image-png-large.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| image-tiled | generated | `packages/pdfium-wasm/test-fixtures/generated/image-tiled.pdf` | MIT | scripts/pdf-corpus/generate.mjs (sharp 0.35.6 SVG scene + pdf-lib 1.17.1) | 1 | 1 | present |
| malformed-broken-xref | generated | `packages/pdfium-wasm/test-fixtures/generated/malformed-broken-xref.pdf` | MIT | byte edit of text-pagebreaks.pdf in scripts/pdf-corpus/generate.mjs (corrupted startxref keyword and offset) | 8 | 8 | present |
| mediabox-nonzero-origin | generated | `packages/pdfium-wasm/test-fixtures/generated/mediabox-nonzero-origin.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| rotated-180 | generated | `packages/pdfium-wasm/test-fixtures/generated/rotated-180.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| rotated-270 | generated | `packages/pdfium-wasm/test-fixtures/generated/rotated-270.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| rotated-cropbox | generated | `packages/pdfium-wasm/test-fixtures/generated/rotated-cropbox.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| shading-axial | generated | `packages/pdfium-wasm/test-fixtures/generated/shading-axial.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| spreadsheet-csv | generated | `packages/pdfium-wasm/test-fixtures/generated/spreadsheet-csv.pdf` | MIT | scripts/pdf-corpus/sources/spreadsheet-csv.csv rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| spreadsheet-formulas | generated | `packages/pdfium-wasm/test-fixtures/generated/spreadsheet-formulas.pdf` | MIT | scripts/pdf-corpus/sources/spreadsheet-formulas.fods rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-500-pages | generated | `packages/pdfium-wasm/test-fixtures/generated/text-500-pages.pdf` | MIT | scripts/pdf-corpus/sources/text-500-pages.fodt rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 500 | 500 | present |
| text-arabic | generated | `packages/pdfium-wasm/test-fixtures/generated/text-arabic.pdf` | MIT | scripts/pdf-corpus/sources/text-arabic.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-cjk | generated | `packages/pdfium-wasm/test-fixtures/generated/text-cjk.pdf` | MIT | scripts/pdf-corpus/sources/text-cjk.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-emoji-symbols | generated | `packages/pdfium-wasm/test-fixtures/generated/text-emoji-symbols.pdf` | MIT | scripts/pdf-corpus/sources/text-emoji-symbols.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-hebrew | generated | `packages/pdfium-wasm/test-fixtures/generated/text-hebrew.pdf` | MIT | scripts/pdf-corpus/sources/text-hebrew.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-hyperlinks | generated | `packages/pdfium-wasm/test-fixtures/generated/text-hyperlinks.pdf` | MIT | scripts/pdf-corpus/sources/text-hyperlinks.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-mixed-scripts | generated | `packages/pdfium-wasm/test-fixtures/generated/text-mixed-scripts.pdf` | MIT | scripts/pdf-corpus/sources/text-mixed-scripts.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-pagebreaks | generated | `packages/pdfium-wasm/test-fixtures/generated/text-pagebreaks.pdf` | MIT | scripts/pdf-corpus/sources/text-pagebreaks.fodt rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 8 | 8 | present |
| text-report-en | generated | `packages/pdfium-wasm/test-fixtures/generated/text-report-en.pdf` | MIT | scripts/pdf-corpus/sources/text-report-en.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| text-table | generated | `packages/pdfium-wasm/test-fixtures/generated/text-table.pdf` | MIT | scripts/pdf-corpus/sources/text-table.html rendered with soffice --headless --convert-to pdf (LibreOffice 26.8.3.1) | 1 | 1 | present |
| tiny-one-word | generated | `packages/pdfium-wasm/test-fixtures/generated/tiny-one-word.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| transparency-native | generated | `packages/pdfium-wasm/test-fixtures/generated/transparency-native.pdf` | MIT | scripts/pdf-corpus/generate.mjs (pdf-lib 1.17.1) | 1 | 1 | present |
| truncated-stream | generated | `packages/pdfium-wasm/test-fixtures/generated/truncated-stream.pdf` | MIT | byte truncation of text-report-en.pdf at 55% length in scripts/pdf-corpus/generate.mjs | 0 | 0 | expected typed rejection (no page render): OpenFailed: UnsupportedStreamSyntax: stream object 46 extends beyond the PDF input |
| govinfo-cfr-title1 | public | `packages/pdfium-wasm/test-fixtures/public/govinfo-cfr-2023-title1-vol1.pdf` | Public domain (U.S. Government work, 17 U.S.C. § 105) | U.S. Government Publishing Office (GovInfo); https://www.govinfo.gov/content/pkg/CFR-2023-title1-vol1/pdf/CFR-2023-title1-vol1.pdf | 175 | 175 | present |
| sec-edgar-annual-report | public | `packages/pdfium-wasm/test-fixtures/public/sec-edgar-twindisc-ars-2025.pdf` | Public SEC EDGAR filing; publicly available corporate disclosure | SEC EDGAR (Twin Disc, Inc., form ARS); https://www.sec.gov/Archives/edgar/data/100378/000010037825000002/twindiscars.pdf | 49 | 49 | present |
| irs-form-1040-2024 | public | `packages/pdfium-wasm/test-fixtures/public/irs-form-1040-2024.pdf` | Public domain (U.S. Government work, 17 U.S.C. § 105) | U.S. Internal Revenue Service; https://www.irs.gov/pub/irs-prior/f1040--2024.pdf | 2 | 2 | present |
| worldbank-gep-2025-ch3 | public | `packages/pdfium-wasm/test-fixtures/public/worldbank-gep-2025-chapter3.pdf` | CC BY 3.0 IGO | World Bank Open Knowledge Repository; https://openknowledge.worldbank.org/server/api/core/bitstreams/7c3cf4fc-7fea-4e17-9d52-0aa7ed15fd15/content | 0 (64 expected from provenance) | 0 | failed: OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| un-wpp-2024 | public | `packages/pdfium-wasm/test-fixtures/public/un-wpp-2024-advance-unedited.pdf` | CC BY 3.0 IGO | United Nations Department of Economic and Social Affairs, Population Division; https://www.un.org/development/desa/pd/sites/www.un.org.development.desa.pd/files/undesa_pd_2024_wpp_2024_advance_unedited.pdf | 69 | 69 | present |

## Public fixtures not fetched

None; every public fixture recorded in provenance was already present locally.

## Per-file/page metrics

Dimensions are PDF points. Ink fractions are rounded to six decimal places; render times to 0.001 ms. PNG links are relative to this report.

| File | Page | PNG | Width × height (pt) | Rotation | Tiles | Ink fraction | Non-white rows | Non-white columns | Edge ink T/R/B/L | Text chars | Unique non-ws chars | U+FFFD chars | First/last expected | Render ms | Error |
|---|---:|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|---:|---|
| cropbox-offset | 1 | [PNG](pdf-corpus-review/cropbox-offset/page-0001.png) | 468 × 648 | 0 | 4 | 0.197480 | 259 | 594 | --BL | 111 | 24 | 0 | n/a (no expected text) | 7.597 |  |
| deck-slides | 1 | [PNG](pdf-corpus-review/deck-slides/page-0001.png) | 793.701 × 446.457 | 0 | 6 | 0.455954 | 393 | 942 | ---- | 101 | 28 | 0 | n/a (no expected text) | 8.977 |  |
| deck-slides | 2 | [PNG](pdf-corpus-review/deck-slides/page-0002.png) | 793.701 × 446.457 | 0 | 6 | 0.457887 | 393 | 942 | ---- | 94 | 22 | 0 | n/a (no expected text) | 4.101 |  |
| deck-slides | 3 | [PNG](pdf-corpus-review/deck-slides/page-0003.png) | 793.701 × 446.457 | 0 | 6 | 0.457798 | 393 | 942 | ---- | 90 | 20 | 0 | n/a (no expected text) | 3.803 |  |
| deck-slides | 4 | [PNG](pdf-corpus-review/deck-slides/page-0004.png) | 793.701 × 446.457 | 0 | 6 | 0.458191 | 393 | 942 | ---- | 87 | 20 | 0 | n/a (no expected text) | 3.501 |  |
| deck-slides | 5 | [PNG](pdf-corpus-review/deck-slides/page-0005.png) | 793.701 × 446.457 | 0 | 6 | 0.458135 | 393 | 942 | ---- | 88 | 23 | 0 | n/a (no expected text) | 4.467 |  |
| deck-slides | 6 | [PNG](pdf-corpus-review/deck-slides/page-0006.png) | 793.701 × 446.457 | 0 | 6 | 0.457839 | 393 | 942 | ---- | 75 | 22 | 0 | n/a (no expected text) | 4.753 |  |
| fake-scan-color | 1 | [PNG](pdf-corpus-review/fake-scan-color/page-0001.png) | 793.701 × 446.457 | 0 | 6 | 0.459198 | 402 | 950 | ---- | 0 | 0 | 0 | n/a (no expected text) | 53.875 |  |
| fake-scan-grayscale | 1 | [PNG](pdf-corpus-review/fake-scan-grayscale/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.064969 | 483 | 777 | ---- | 0 | 0 | 0 | n/a (no expected text) | 128.239 |  |
| image-gradient | 1 | [PNG](pdf-corpus-review/image-gradient/page-0001.png) | 600 × 400 | 0 | 4 | 1.000000 | 600 | 900 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 18.771 |  |
| image-jpeg-landscape | 1 | [PNG](pdf-corpus-review/image-jpeg-landscape/page-0001.png) | 960 × 600 | 0 | 6 | 1.000000 | 900 | 1440 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 40.589 |  |
| image-jpeg-portrait | 1 | [PNG](pdf-corpus-review/image-jpeg-portrait/page-0001.png) | 600 × 900 | 0 | 6 | 1.000000 | 1350 | 900 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 86.884 |  |
| image-multi-page | 1 | [PNG](pdf-corpus-review/image-multi-page/page-0001.png) | 960 × 600 | 0 | 6 | 1.000000 | 900 | 1440 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 41.835 |  |
| image-multi-page | 2 | [PNG](pdf-corpus-review/image-multi-page/page-0002.png) | 600 × 400 | 0 | 4 | 1.000000 | 600 | 900 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 16.87 |  |
| image-multi-page | 3 | [PNG](pdf-corpus-review/image-multi-page/page-0003.png) | 400 × 300 | 0 | 2 | 0.330700 | 256 | 436 | ---- | 0 | 0 | 0 | n/a (no expected text) | 13.275 |  |
| image-png-alpha | 1 | [PNG](pdf-corpus-review/image-png-alpha/page-0001.png) | 400 × 300 | 0 | 2 | 0.330700 | 256 | 436 | ---- | 0 | 0 | 0 | n/a (no expected text) | 10.499 |  |
| image-png-large | 1 | [PNG](pdf-corpus-review/image-png-large/page-0001.png) | 2000 × 1500 | 0 | 30 | 1.000000 | 2250 | 3000 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 1433.218 |  |
| image-tiled | 1 | [PNG](pdf-corpus-review/image-tiled/page-0001.png) | 612 × 792 | 0 | 6 | 0.475342 | 720 | 720 | ---- | 0 | 0 | 0 | n/a (no expected text) | 9.767 |  |
| malformed-broken-xref | 1 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.005041 | 44 | 403 | ---- | 83 | 25 | 0 | n/a (no expected text) | 2.474 |  |
| malformed-broken-xref | 2 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0002.png) | 595.304 × 841.89 | 0 | 6 | 0.004944 | 43 | 628 | ---- | 114 | 23 | 0 | n/a (no expected text) | 1.862 |  |
| malformed-broken-xref | 3 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0003.png) | 595.304 × 841.89 | 0 | 6 | 0.006556 | 60 | 648 | ---- | 160 | 24 | 0 | n/a (no expected text) | 2.233 |  |
| malformed-broken-xref | 4 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0004.png) | 595.304 × 841.89 | 0 | 6 | 0.001629 | 45 | 124 | ---- | 23 | 14 | 0 | n/a (no expected text) | 1.641 |  |
| malformed-broken-xref | 5 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0005.png) | 595.304 × 841.89 | 0 | 6 | 0.004728 | 45 | 600 | ---- | 110 | 22 | 0 | n/a (no expected text) | 2.536 |  |
| malformed-broken-xref | 6 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0006.png) | 595.304 × 841.89 | 0 | 6 | 0.004165 | 44 | 526 | ---- | 96 | 24 | 0 | n/a (no expected text) | 1.837 |  |
| malformed-broken-xref | 7 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0007.png) | 595.304 × 841.89 | 0 | 6 | 0.002959 | 43 | 277 | ---- | 57 | 21 | 0 | n/a (no expected text) | 2.422 |  |
| malformed-broken-xref | 8 | [PNG](pdf-corpus-review/malformed-broken-xref/page-0008.png) | 595.304 × 841.89 | 0 | 6 | 0.002874 | 44 | 255 | ---- | 52 | 20 | 0 | n/a (no expected text) | 2.15 |  |
| mediabox-nonzero-origin | 1 | [PNG](pdf-corpus-review/mediabox-nonzero-origin/page-0001.png) | 612 × 792 | 0 | 6 | 0.149296 | 310 | 765 | ---- | 120 | 27 | 0 | n/a (no expected text) | 2.192 |  |
| rotated-180 | 1 | [PNG](pdf-corpus-review/rotated-180/page-0001.png) | 612 × 792 | 180 | 1 | 0.147813 | 309 | 765 | ---- | 115 | 26 | 0 | n/a (no expected text) | 2.698 |  |
| rotated-270 | 1 | [PNG](pdf-corpus-review/rotated-270/page-0001.png) | 792 × 612 | 270 | 1 | 0.111921 | 231 | 764 | ---- | 115 | 26 | 0 | n/a (no expected text) | 1.549 |  |
| rotated-cropbox | 1 | [PNG](pdf-corpus-review/rotated-cropbox/page-0001.png) | 720 × 540 | 90 | 1 | 0.170874 | 258 | 720 | ---L | 119 | 25 | 0 | n/a (no expected text) | 1.147 |  |
| shading-axial | 1 | [PNG](pdf-corpus-review/shading-axial/page-0001.png) | 612 × 792 | 0 | 6 | 1.000000 | 1188 | 918 | TRBL | 0 | 0 | 0 | n/a (no expected text) | 11.085 |  |
| spreadsheet-csv | 1 | [PNG](pdf-corpus-review/spreadsheet-csv/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.005919 | 104 | 391 | ---- | 167 | 34 | 0 | n/a (no expected text) | 3.305 |  |
| spreadsheet-formulas | 1 | [PNG](pdf-corpus-review/spreadsheet-formulas/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.007222 | 116 | 338 | ---- | 199 | 31 | 0 | n/a (no expected text) | 3.364 |  |
| text-500-pages | 1 | [PNG](pdf-corpus-review/text-500-pages/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.004898 | 32 | 665 | ---- | 137 | 32 | 0 | n/a (no expected text) | 2.28 |  |
| text-500-pages | 2 | [PNG](pdf-corpus-review/text-500-pages/page-0002.png) | 595.304 × 841.89 | 0 | 6 | 0.005604 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 2.352 |  |
| text-500-pages | 3 | [PNG](pdf-corpus-review/text-500-pages/page-0003.png) | 595.304 × 841.89 | 0 | 6 | 0.005612 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 2.739 |  |
| text-500-pages | 4 | [PNG](pdf-corpus-review/text-500-pages/page-0004.png) | 595.304 × 841.89 | 0 | 6 | 0.005609 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 1.996 |  |
| text-500-pages | 5 | [PNG](pdf-corpus-review/text-500-pages/page-0005.png) | 595.304 × 841.89 | 0 | 6 | 0.005608 | 34 | 662 | ---- | 137 | 32 | 0 | n/a (no expected text) | 2.219 |  |
| text-500-pages | 6 | [PNG](pdf-corpus-review/text-500-pages/page-0006.png) | 595.304 × 841.89 | 0 | 6 | 0.005622 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 2.732 |  |
| text-500-pages | 7 | [PNG](pdf-corpus-review/text-500-pages/page-0007.png) | 595.304 × 841.89 | 0 | 6 | 0.005594 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 2.135 |  |
| text-500-pages | 8 | [PNG](pdf-corpus-review/text-500-pages/page-0008.png) | 595.304 × 841.89 | 0 | 6 | 0.005627 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 1.965 |  |
| text-500-pages | 9 | [PNG](pdf-corpus-review/text-500-pages/page-0009.png) | 595.304 × 841.89 | 0 | 6 | 0.005620 | 34 | 662 | ---- | 137 | 33 | 0 | n/a (no expected text) | 2.132 |  |
| text-500-pages | 10 | [PNG](pdf-corpus-review/text-500-pages/page-0010.png) | 595.304 × 841.89 | 0 | 6 | 0.005658 | 34 | 672 | ---- | 138 | 32 | 0 | n/a (no expected text) | 2.206 |  |
| text-500-pages | 11 | [PNG](pdf-corpus-review/text-500-pages/page-0011.png) | 595.304 × 841.89 | 0 | 6 | 0.005638 | 34 | 670 | ---- | 138 | 32 | 0 | n/a (no expected text) | 1.797 |  |
| text-500-pages | 12 | [PNG](pdf-corpus-review/text-500-pages/page-0012.png) | 595.304 × 841.89 | 0 | 6 | 0.005639 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.354 |  |
| text-500-pages | 13 | [PNG](pdf-corpus-review/text-500-pages/page-0013.png) | 595.304 × 841.89 | 0 | 6 | 0.005648 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.801 |  |
| text-500-pages | 14 | [PNG](pdf-corpus-review/text-500-pages/page-0014.png) | 595.304 × 841.89 | 0 | 6 | 0.005644 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.938 |  |
| text-500-pages | 15 | [PNG](pdf-corpus-review/text-500-pages/page-0015.png) | 595.304 × 841.89 | 0 | 6 | 0.005643 | 34 | 672 | ---- | 138 | 32 | 0 | n/a (no expected text) | 1.742 |  |
| text-500-pages | 16 | [PNG](pdf-corpus-review/text-500-pages/page-0016.png) | 595.304 × 841.89 | 0 | 6 | 0.005658 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.872 |  |
| text-500-pages | 17 | [PNG](pdf-corpus-review/text-500-pages/page-0017.png) | 595.304 × 841.89 | 0 | 6 | 0.005629 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.356 |  |
| text-500-pages | 18 | [PNG](pdf-corpus-review/text-500-pages/page-0018.png) | 595.304 × 841.89 | 0 | 6 | 0.005662 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.046 |  |
| text-500-pages | 19 | [PNG](pdf-corpus-review/text-500-pages/page-0019.png) | 595.304 × 841.89 | 0 | 6 | 0.005656 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.826 |  |
| text-500-pages | 20 | [PNG](pdf-corpus-review/text-500-pages/page-0020.png) | 595.304 × 841.89 | 0 | 6 | 0.005668 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.262 |  |
| text-500-pages | 21 | [PNG](pdf-corpus-review/text-500-pages/page-0021.png) | 595.304 × 841.89 | 0 | 6 | 0.005639 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.895 |  |
| text-500-pages | 22 | [PNG](pdf-corpus-review/text-500-pages/page-0022.png) | 595.304 × 841.89 | 0 | 6 | 0.005650 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.143 |  |
| text-500-pages | 23 | [PNG](pdf-corpus-review/text-500-pages/page-0023.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.49 |  |
| text-500-pages | 24 | [PNG](pdf-corpus-review/text-500-pages/page-0024.png) | 595.304 × 841.89 | 0 | 6 | 0.005655 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.825 |  |
| text-500-pages | 25 | [PNG](pdf-corpus-review/text-500-pages/page-0025.png) | 595.304 × 841.89 | 0 | 6 | 0.005654 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.758 |  |
| text-500-pages | 26 | [PNG](pdf-corpus-review/text-500-pages/page-0026.png) | 595.304 × 841.89 | 0 | 6 | 0.005668 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.941 |  |
| text-500-pages | 27 | [PNG](pdf-corpus-review/text-500-pages/page-0027.png) | 595.304 × 841.89 | 0 | 6 | 0.005640 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.831 |  |
| text-500-pages | 28 | [PNG](pdf-corpus-review/text-500-pages/page-0028.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.817 |  |
| text-500-pages | 29 | [PNG](pdf-corpus-review/text-500-pages/page-0029.png) | 595.304 × 841.89 | 0 | 6 | 0.005666 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.331 |  |
| text-500-pages | 30 | [PNG](pdf-corpus-review/text-500-pages/page-0030.png) | 595.304 × 841.89 | 0 | 6 | 0.005677 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.877 |  |
| text-500-pages | 31 | [PNG](pdf-corpus-review/text-500-pages/page-0031.png) | 595.304 × 841.89 | 0 | 6 | 0.005648 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.934 |  |
| text-500-pages | 32 | [PNG](pdf-corpus-review/text-500-pages/page-0032.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 3.329 |  |
| text-500-pages | 33 | [PNG](pdf-corpus-review/text-500-pages/page-0033.png) | 595.304 × 841.89 | 0 | 6 | 0.005667 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.756 |  |
| text-500-pages | 34 | [PNG](pdf-corpus-review/text-500-pages/page-0034.png) | 595.304 × 841.89 | 0 | 6 | 0.005664 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.877 |  |
| text-500-pages | 35 | [PNG](pdf-corpus-review/text-500-pages/page-0035.png) | 595.304 × 841.89 | 0 | 6 | 0.005663 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.479 |  |
| text-500-pages | 36 | [PNG](pdf-corpus-review/text-500-pages/page-0036.png) | 595.304 × 841.89 | 0 | 6 | 0.005677 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.888 |  |
| text-500-pages | 37 | [PNG](pdf-corpus-review/text-500-pages/page-0037.png) | 595.304 × 841.89 | 0 | 6 | 0.005649 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.764 |  |
| text-500-pages | 38 | [PNG](pdf-corpus-review/text-500-pages/page-0038.png) | 595.304 × 841.89 | 0 | 6 | 0.005682 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.257 |  |
| text-500-pages | 39 | [PNG](pdf-corpus-review/text-500-pages/page-0039.png) | 595.304 × 841.89 | 0 | 6 | 0.005675 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.801 |  |
| text-500-pages | 40 | [PNG](pdf-corpus-review/text-500-pages/page-0040.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.77 |  |
| text-500-pages | 41 | [PNG](pdf-corpus-review/text-500-pages/page-0041.png) | 595.304 × 841.89 | 0 | 6 | 0.005644 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.301 |  |
| text-500-pages | 42 | [PNG](pdf-corpus-review/text-500-pages/page-0042.png) | 595.304 × 841.89 | 0 | 6 | 0.005655 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.808 |  |
| text-500-pages | 43 | [PNG](pdf-corpus-review/text-500-pages/page-0043.png) | 595.304 × 841.89 | 0 | 6 | 0.005663 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.691 |  |
| text-500-pages | 44 | [PNG](pdf-corpus-review/text-500-pages/page-0044.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 3.158 |  |
| text-500-pages | 45 | [PNG](pdf-corpus-review/text-500-pages/page-0045.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.993 |  |
| text-500-pages | 46 | [PNG](pdf-corpus-review/text-500-pages/page-0046.png) | 595.304 × 841.89 | 0 | 6 | 0.005674 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.787 |  |
| text-500-pages | 47 | [PNG](pdf-corpus-review/text-500-pages/page-0047.png) | 595.304 × 841.89 | 0 | 6 | 0.005645 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.484 |  |
| text-500-pages | 48 | [PNG](pdf-corpus-review/text-500-pages/page-0048.png) | 595.304 × 841.89 | 0 | 6 | 0.005676 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.811 |  |
| text-500-pages | 49 | [PNG](pdf-corpus-review/text-500-pages/page-0049.png) | 595.304 × 841.89 | 0 | 6 | 0.005672 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.792 |  |
| text-500-pages | 50 | [PNG](pdf-corpus-review/text-500-pages/page-0050.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 32 | 0 | n/a (no expected text) | 2.149 |  |
| text-500-pages | 51 | [PNG](pdf-corpus-review/text-500-pages/page-0051.png) | 595.304 × 841.89 | 0 | 6 | 0.005643 | 34 | 672 | ---- | 138 | 32 | 0 | n/a (no expected text) | 1.896 |  |
| text-500-pages | 52 | [PNG](pdf-corpus-review/text-500-pages/page-0052.png) | 595.304 × 841.89 | 0 | 6 | 0.005654 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.072 |  |
| text-500-pages | 53 | [PNG](pdf-corpus-review/text-500-pages/page-0053.png) | 595.304 × 841.89 | 0 | 6 | 0.005663 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.961 |  |
| text-500-pages | 54 | [PNG](pdf-corpus-review/text-500-pages/page-0054.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.757 |  |
| text-500-pages | 55 | [PNG](pdf-corpus-review/text-500-pages/page-0055.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 32 | 0 | n/a (no expected text) | 2.251 |  |
| text-500-pages | 56 | [PNG](pdf-corpus-review/text-500-pages/page-0056.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.823 |  |
| text-500-pages | 57 | [PNG](pdf-corpus-review/text-500-pages/page-0057.png) | 595.304 × 841.89 | 0 | 6 | 0.005644 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.745 |  |
| text-500-pages | 58 | [PNG](pdf-corpus-review/text-500-pages/page-0058.png) | 595.304 × 841.89 | 0 | 6 | 0.005677 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.215 |  |
| text-500-pages | 59 | [PNG](pdf-corpus-review/text-500-pages/page-0059.png) | 595.304 × 841.89 | 0 | 6 | 0.005671 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.064 |  |
| text-500-pages | 60 | [PNG](pdf-corpus-review/text-500-pages/page-0060.png) | 595.304 × 841.89 | 0 | 6 | 0.005685 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.79 |  |
| text-500-pages | 61 | [PNG](pdf-corpus-review/text-500-pages/page-0061.png) | 595.304 × 841.89 | 0 | 6 | 0.005658 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.458 |  |
| text-500-pages | 62 | [PNG](pdf-corpus-review/text-500-pages/page-0062.png) | 595.304 × 841.89 | 0 | 6 | 0.005668 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.791 |  |
| text-500-pages | 63 | [PNG](pdf-corpus-review/text-500-pages/page-0063.png) | 595.304 × 841.89 | 0 | 6 | 0.005677 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.791 |  |
| text-500-pages | 64 | [PNG](pdf-corpus-review/text-500-pages/page-0064.png) | 595.304 × 841.89 | 0 | 6 | 0.005672 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.198 |  |
| text-500-pages | 65 | [PNG](pdf-corpus-review/text-500-pages/page-0065.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.789 |  |
| text-500-pages | 66 | [PNG](pdf-corpus-review/text-500-pages/page-0066.png) | 595.304 × 841.89 | 0 | 6 | 0.005686 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.775 |  |
| text-500-pages | 67 | [PNG](pdf-corpus-review/text-500-pages/page-0067.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.414 |  |
| text-500-pages | 68 | [PNG](pdf-corpus-review/text-500-pages/page-0068.png) | 595.304 × 841.89 | 0 | 6 | 0.005690 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.139 |  |
| text-500-pages | 69 | [PNG](pdf-corpus-review/text-500-pages/page-0069.png) | 595.304 × 841.89 | 0 | 6 | 0.005685 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.773 |  |
| text-500-pages | 70 | [PNG](pdf-corpus-review/text-500-pages/page-0070.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.519 |  |
| text-500-pages | 71 | [PNG](pdf-corpus-review/text-500-pages/page-0071.png) | 595.304 × 841.89 | 0 | 6 | 0.005629 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.755 |  |
| text-500-pages | 72 | [PNG](pdf-corpus-review/text-500-pages/page-0072.png) | 595.304 × 841.89 | 0 | 6 | 0.005640 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.01 |  |
| text-500-pages | 73 | [PNG](pdf-corpus-review/text-500-pages/page-0073.png) | 595.304 × 841.89 | 0 | 6 | 0.005649 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.317 |  |
| text-500-pages | 74 | [PNG](pdf-corpus-review/text-500-pages/page-0074.png) | 595.304 × 841.89 | 0 | 6 | 0.005645 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.881 |  |
| text-500-pages | 75 | [PNG](pdf-corpus-review/text-500-pages/page-0075.png) | 595.304 × 841.89 | 0 | 6 | 0.005644 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.758 |  |
| text-500-pages | 76 | [PNG](pdf-corpus-review/text-500-pages/page-0076.png) | 595.304 × 841.89 | 0 | 6 | 0.005659 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.24 |  |
| text-500-pages | 77 | [PNG](pdf-corpus-review/text-500-pages/page-0077.png) | 595.304 × 841.89 | 0 | 6 | 0.005630 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.053 |  |
| text-500-pages | 78 | [PNG](pdf-corpus-review/text-500-pages/page-0078.png) | 595.304 × 841.89 | 0 | 6 | 0.005663 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.75 |  |
| text-500-pages | 79 | [PNG](pdf-corpus-review/text-500-pages/page-0079.png) | 595.304 × 841.89 | 0 | 6 | 0.005657 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.767 |  |
| text-500-pages | 80 | [PNG](pdf-corpus-review/text-500-pages/page-0080.png) | 595.304 × 841.89 | 0 | 6 | 0.005691 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.116 |  |
| text-500-pages | 81 | [PNG](pdf-corpus-review/text-500-pages/page-0081.png) | 595.304 × 841.89 | 0 | 6 | 0.005662 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.711 |  |
| text-500-pages | 82 | [PNG](pdf-corpus-review/text-500-pages/page-0082.png) | 595.304 × 841.89 | 0 | 6 | 0.005673 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.341 |  |
| text-500-pages | 83 | [PNG](pdf-corpus-review/text-500-pages/page-0083.png) | 595.304 × 841.89 | 0 | 6 | 0.005682 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.771 |  |
| text-500-pages | 84 | [PNG](pdf-corpus-review/text-500-pages/page-0084.png) | 595.304 × 841.89 | 0 | 6 | 0.005678 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.692 |  |
| text-500-pages | 85 | [PNG](pdf-corpus-review/text-500-pages/page-0085.png) | 595.304 × 841.89 | 0 | 6 | 0.005677 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.137 |  |
| text-500-pages | 86 | [PNG](pdf-corpus-review/text-500-pages/page-0086.png) | 595.304 × 841.89 | 0 | 6 | 0.005691 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.778 |  |
| text-500-pages | 87 | [PNG](pdf-corpus-review/text-500-pages/page-0087.png) | 595.304 × 841.89 | 0 | 6 | 0.005663 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.716 |  |
| text-500-pages | 88 | [PNG](pdf-corpus-review/text-500-pages/page-0088.png) | 595.304 × 841.89 | 0 | 6 | 0.005696 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.83 |  |
| text-500-pages | 89 | [PNG](pdf-corpus-review/text-500-pages/page-0089.png) | 595.304 × 841.89 | 0 | 6 | 0.005690 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.832 |  |
| text-500-pages | 90 | [PNG](pdf-corpus-review/text-500-pages/page-0090.png) | 595.304 × 841.89 | 0 | 6 | 0.005685 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.888 |  |
| text-500-pages | 91 | [PNG](pdf-corpus-review/text-500-pages/page-0091.png) | 595.304 × 841.89 | 0 | 6 | 0.005656 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.281 |  |
| text-500-pages | 92 | [PNG](pdf-corpus-review/text-500-pages/page-0092.png) | 595.304 × 841.89 | 0 | 6 | 0.005666 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.056 |  |
| text-500-pages | 93 | [PNG](pdf-corpus-review/text-500-pages/page-0093.png) | 595.304 × 841.89 | 0 | 6 | 0.005675 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.737 |  |
| text-500-pages | 94 | [PNG](pdf-corpus-review/text-500-pages/page-0094.png) | 595.304 × 841.89 | 0 | 6 | 0.005672 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.19 |  |
| text-500-pages | 95 | [PNG](pdf-corpus-review/text-500-pages/page-0095.png) | 595.304 × 841.89 | 0 | 6 | 0.005671 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 1.842 |  |
| text-500-pages | 96 | [PNG](pdf-corpus-review/text-500-pages/page-0096.png) | 595.304 × 841.89 | 0 | 6 | 0.005685 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 2.163 |  |
| text-500-pages | 97 | [PNG](pdf-corpus-review/text-500-pages/page-0097.png) | 595.304 × 841.89 | 0 | 6 | 0.005657 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.898 |  |
| text-500-pages | 98 | [PNG](pdf-corpus-review/text-500-pages/page-0098.png) | 595.304 × 841.89 | 0 | 6 | 0.005690 | 34 | 672 | ---- | 138 | 34 | 0 | n/a (no expected text) | 1.899 |  |
| text-500-pages | 99 | [PNG](pdf-corpus-review/text-500-pages/page-0099.png) | 595.304 × 841.89 | 0 | 6 | 0.005683 | 34 | 672 | ---- | 138 | 33 | 0 | n/a (no expected text) | 2.376 |  |
| text-500-pages | 100 | [PNG](pdf-corpus-review/text-500-pages/page-0100.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 2.127 |  |
| text-500-pages | 101 | [PNG](pdf-corpus-review/text-500-pages/page-0101.png) | 595.304 × 841.89 | 0 | 6 | 0.005712 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 1.784 |  |
| text-500-pages | 102 | [PNG](pdf-corpus-review/text-500-pages/page-0102.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.648 |  |
| text-500-pages | 103 | [PNG](pdf-corpus-review/text-500-pages/page-0103.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.906 |  |
| text-500-pages | 104 | [PNG](pdf-corpus-review/text-500-pages/page-0104.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.69 |  |
| text-500-pages | 105 | [PNG](pdf-corpus-review/text-500-pages/page-0105.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 3.32 |  |
| text-500-pages | 106 | [PNG](pdf-corpus-review/text-500-pages/page-0106.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.953 |  |
| text-500-pages | 107 | [PNG](pdf-corpus-review/text-500-pages/page-0107.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.724 |  |
| text-500-pages | 108 | [PNG](pdf-corpus-review/text-500-pages/page-0108.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.775 |  |
| text-500-pages | 109 | [PNG](pdf-corpus-review/text-500-pages/page-0109.png) | 595.304 × 841.89 | 0 | 6 | 0.005739 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.759 |  |
| text-500-pages | 110 | [PNG](pdf-corpus-review/text-500-pages/page-0110.png) | 595.304 × 841.89 | 0 | 6 | 0.005708 | 34 | 658 | ---- | 139 | 32 | 0 | n/a (no expected text) | 2.336 |  |
| text-500-pages | 111 | [PNG](pdf-corpus-review/text-500-pages/page-0111.png) | 595.304 × 841.89 | 0 | 6 | 0.005648 | 34 | 657 | ---- | 139 | 32 | 0 | n/a (no expected text) | 2.203 |  |
| text-500-pages | 112 | [PNG](pdf-corpus-review/text-500-pages/page-0112.png) | 595.304 × 841.89 | 0 | 6 | 0.005693 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.761 |  |
| text-500-pages | 113 | [PNG](pdf-corpus-review/text-500-pages/page-0113.png) | 595.304 × 841.89 | 0 | 6 | 0.005699 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.421 |  |
| text-500-pages | 114 | [PNG](pdf-corpus-review/text-500-pages/page-0114.png) | 595.304 × 841.89 | 0 | 6 | 0.005706 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.892 |  |
| text-500-pages | 115 | [PNG](pdf-corpus-review/text-500-pages/page-0115.png) | 595.304 × 841.89 | 0 | 6 | 0.005701 | 34 | 658 | ---- | 139 | 32 | 0 | n/a (no expected text) | 1.766 |  |
| text-500-pages | 116 | [PNG](pdf-corpus-review/text-500-pages/page-0116.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.301 |  |
| text-500-pages | 117 | [PNG](pdf-corpus-review/text-500-pages/page-0117.png) | 595.304 × 841.89 | 0 | 6 | 0.005683 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.828 |  |
| text-500-pages | 118 | [PNG](pdf-corpus-review/text-500-pages/page-0118.png) | 595.304 × 841.89 | 0 | 6 | 0.005715 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.72 |  |
| text-500-pages | 119 | [PNG](pdf-corpus-review/text-500-pages/page-0119.png) | 595.304 × 841.89 | 0 | 6 | 0.005711 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.593 |  |
| text-500-pages | 120 | [PNG](pdf-corpus-review/text-500-pages/page-0120.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.813 |  |
| text-500-pages | 121 | [PNG](pdf-corpus-review/text-500-pages/page-0121.png) | 595.304 × 841.89 | 0 | 6 | 0.005693 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.775 |  |
| text-500-pages | 122 | [PNG](pdf-corpus-review/text-500-pages/page-0122.png) | 595.304 × 841.89 | 0 | 6 | 0.005704 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.529 |  |
| text-500-pages | 123 | [PNG](pdf-corpus-review/text-500-pages/page-0123.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.76 |  |
| text-500-pages | 124 | [PNG](pdf-corpus-review/text-500-pages/page-0124.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.831 |  |
| text-500-pages | 125 | [PNG](pdf-corpus-review/text-500-pages/page-0125.png) | 595.304 × 841.89 | 0 | 6 | 0.005708 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.282 |  |
| text-500-pages | 126 | [PNG](pdf-corpus-review/text-500-pages/page-0126.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.723 |  |
| text-500-pages | 127 | [PNG](pdf-corpus-review/text-500-pages/page-0127.png) | 595.304 × 841.89 | 0 | 6 | 0.005694 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.577 |  |
| text-500-pages | 128 | [PNG](pdf-corpus-review/text-500-pages/page-0128.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.066 |  |
| text-500-pages | 129 | [PNG](pdf-corpus-review/text-500-pages/page-0129.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.873 |  |
| text-500-pages | 130 | [PNG](pdf-corpus-review/text-500-pages/page-0130.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.522 |  |
| text-500-pages | 131 | [PNG](pdf-corpus-review/text-500-pages/page-0131.png) | 595.304 × 841.89 | 0 | 6 | 0.005702 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.094 |  |
| text-500-pages | 132 | [PNG](pdf-corpus-review/text-500-pages/page-0132.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.223 |  |
| text-500-pages | 133 | [PNG](pdf-corpus-review/text-500-pages/page-0133.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.706 |  |
| text-500-pages | 134 | [PNG](pdf-corpus-review/text-500-pages/page-0134.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.173 |  |
| text-500-pages | 135 | [PNG](pdf-corpus-review/text-500-pages/page-0135.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 4.249 |  |
| text-500-pages | 136 | [PNG](pdf-corpus-review/text-500-pages/page-0136.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.998 |  |
| text-500-pages | 137 | [PNG](pdf-corpus-review/text-500-pages/page-0137.png) | 595.304 × 841.89 | 0 | 6 | 0.005703 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.881 |  |
| text-500-pages | 138 | [PNG](pdf-corpus-review/text-500-pages/page-0138.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.954 |  |
| text-500-pages | 139 | [PNG](pdf-corpus-review/text-500-pages/page-0139.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.938 |  |
| text-500-pages | 140 | [PNG](pdf-corpus-review/text-500-pages/page-0140.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.572 |  |
| text-500-pages | 141 | [PNG](pdf-corpus-review/text-500-pages/page-0141.png) | 595.304 × 841.89 | 0 | 6 | 0.005698 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.774 |  |
| text-500-pages | 142 | [PNG](pdf-corpus-review/text-500-pages/page-0142.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.258 |  |
| text-500-pages | 143 | [PNG](pdf-corpus-review/text-500-pages/page-0143.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.064 |  |
| text-500-pages | 144 | [PNG](pdf-corpus-review/text-500-pages/page-0144.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.925 |  |
| text-500-pages | 145 | [PNG](pdf-corpus-review/text-500-pages/page-0145.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.454 |  |
| text-500-pages | 146 | [PNG](pdf-corpus-review/text-500-pages/page-0146.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.966 |  |
| text-500-pages | 147 | [PNG](pdf-corpus-review/text-500-pages/page-0147.png) | 595.304 × 841.89 | 0 | 6 | 0.005699 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.027 |  |
| text-500-pages | 148 | [PNG](pdf-corpus-review/text-500-pages/page-0148.png) | 595.304 × 841.89 | 0 | 6 | 0.005730 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.741 |  |
| text-500-pages | 149 | [PNG](pdf-corpus-review/text-500-pages/page-0149.png) | 595.304 × 841.89 | 0 | 6 | 0.005726 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.016 |  |
| text-500-pages | 150 | [PNG](pdf-corpus-review/text-500-pages/page-0150.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 1.934 |  |
| text-500-pages | 151 | [PNG](pdf-corpus-review/text-500-pages/page-0151.png) | 595.304 × 841.89 | 0 | 6 | 0.005698 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 2.655 |  |
| text-500-pages | 152 | [PNG](pdf-corpus-review/text-500-pages/page-0152.png) | 595.304 × 841.89 | 0 | 6 | 0.005708 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.962 |  |
| text-500-pages | 153 | [PNG](pdf-corpus-review/text-500-pages/page-0153.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.08 |  |
| text-500-pages | 154 | [PNG](pdf-corpus-review/text-500-pages/page-0154.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.461 |  |
| text-500-pages | 155 | [PNG](pdf-corpus-review/text-500-pages/page-0155.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 1.849 |  |
| text-500-pages | 156 | [PNG](pdf-corpus-review/text-500-pages/page-0156.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.684 |  |
| text-500-pages | 157 | [PNG](pdf-corpus-review/text-500-pages/page-0157.png) | 595.304 × 841.89 | 0 | 6 | 0.005698 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.206 |  |
| text-500-pages | 158 | [PNG](pdf-corpus-review/text-500-pages/page-0158.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.108 |  |
| text-500-pages | 159 | [PNG](pdf-corpus-review/text-500-pages/page-0159.png) | 595.304 × 841.89 | 0 | 6 | 0.005725 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.895 |  |
| text-500-pages | 160 | [PNG](pdf-corpus-review/text-500-pages/page-0160.png) | 595.304 × 841.89 | 0 | 6 | 0.005739 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.508 |  |
| text-500-pages | 161 | [PNG](pdf-corpus-review/text-500-pages/page-0161.png) | 595.304 × 841.89 | 0 | 6 | 0.005712 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.948 |  |
| text-500-pages | 162 | [PNG](pdf-corpus-review/text-500-pages/page-0162.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.791 |  |
| text-500-pages | 163 | [PNG](pdf-corpus-review/text-500-pages/page-0163.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.287 |  |
| text-500-pages | 164 | [PNG](pdf-corpus-review/text-500-pages/page-0164.png) | 595.304 × 841.89 | 0 | 6 | 0.005726 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.839 |  |
| text-500-pages | 165 | [PNG](pdf-corpus-review/text-500-pages/page-0165.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.907 |  |
| text-500-pages | 166 | [PNG](pdf-corpus-review/text-500-pages/page-0166.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.285 |  |
| text-500-pages | 167 | [PNG](pdf-corpus-review/text-500-pages/page-0167.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.806 |  |
| text-500-pages | 168 | [PNG](pdf-corpus-review/text-500-pages/page-0168.png) | 595.304 × 841.89 | 0 | 6 | 0.005744 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.374 |  |
| text-500-pages | 169 | [PNG](pdf-corpus-review/text-500-pages/page-0169.png) | 595.304 × 841.89 | 0 | 6 | 0.005739 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.257 |  |
| text-500-pages | 170 | [PNG](pdf-corpus-review/text-500-pages/page-0170.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.888 |  |
| text-500-pages | 171 | [PNG](pdf-corpus-review/text-500-pages/page-0171.png) | 595.304 × 841.89 | 0 | 6 | 0.005683 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.199 |  |
| text-500-pages | 172 | [PNG](pdf-corpus-review/text-500-pages/page-0172.png) | 595.304 × 841.89 | 0 | 6 | 0.005694 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.694 |  |
| text-500-pages | 173 | [PNG](pdf-corpus-review/text-500-pages/page-0173.png) | 595.304 × 841.89 | 0 | 6 | 0.005703 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.925 |  |
| text-500-pages | 174 | [PNG](pdf-corpus-review/text-500-pages/page-0174.png) | 595.304 × 841.89 | 0 | 6 | 0.005699 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.448 |  |
| text-500-pages | 175 | [PNG](pdf-corpus-review/text-500-pages/page-0175.png) | 595.304 × 841.89 | 0 | 6 | 0.005698 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.111 |  |
| text-500-pages | 176 | [PNG](pdf-corpus-review/text-500-pages/page-0176.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.39 |  |
| text-500-pages | 177 | [PNG](pdf-corpus-review/text-500-pages/page-0177.png) | 595.304 × 841.89 | 0 | 6 | 0.005684 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.034 |  |
| text-500-pages | 178 | [PNG](pdf-corpus-review/text-500-pages/page-0178.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.054 |  |
| text-500-pages | 179 | [PNG](pdf-corpus-review/text-500-pages/page-0179.png) | 595.304 × 841.89 | 0 | 6 | 0.005711 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.488 |  |
| text-500-pages | 180 | [PNG](pdf-corpus-review/text-500-pages/page-0180.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.052 |  |
| text-500-pages | 181 | [PNG](pdf-corpus-review/text-500-pages/page-0181.png) | 595.304 × 841.89 | 0 | 6 | 0.005716 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.641 |  |
| text-500-pages | 182 | [PNG](pdf-corpus-review/text-500-pages/page-0182.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.349 |  |
| text-500-pages | 183 | [PNG](pdf-corpus-review/text-500-pages/page-0183.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.181 |  |
| text-500-pages | 184 | [PNG](pdf-corpus-review/text-500-pages/page-0184.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.039 |  |
| text-500-pages | 185 | [PNG](pdf-corpus-review/text-500-pages/page-0185.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.554 |  |
| text-500-pages | 186 | [PNG](pdf-corpus-review/text-500-pages/page-0186.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.021 |  |
| text-500-pages | 187 | [PNG](pdf-corpus-review/text-500-pages/page-0187.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.703 |  |
| text-500-pages | 188 | [PNG](pdf-corpus-review/text-500-pages/page-0188.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.156 |  |
| text-500-pages | 189 | [PNG](pdf-corpus-review/text-500-pages/page-0189.png) | 595.304 × 841.89 | 0 | 6 | 0.005744 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.792 |  |
| text-500-pages | 190 | [PNG](pdf-corpus-review/text-500-pages/page-0190.png) | 595.304 × 841.89 | 0 | 6 | 0.005739 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.684 |  |
| text-500-pages | 191 | [PNG](pdf-corpus-review/text-500-pages/page-0191.png) | 595.304 × 841.89 | 0 | 6 | 0.005710 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 3.41 |  |
| text-500-pages | 192 | [PNG](pdf-corpus-review/text-500-pages/page-0192.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.778 |  |
| text-500-pages | 193 | [PNG](pdf-corpus-review/text-500-pages/page-0193.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.725 |  |
| text-500-pages | 194 | [PNG](pdf-corpus-review/text-500-pages/page-0194.png) | 595.304 × 841.89 | 0 | 6 | 0.005726 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.194 |  |
| text-500-pages | 195 | [PNG](pdf-corpus-review/text-500-pages/page-0195.png) | 595.304 × 841.89 | 0 | 6 | 0.005725 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.816 |  |
| text-500-pages | 196 | [PNG](pdf-corpus-review/text-500-pages/page-0196.png) | 595.304 × 841.89 | 0 | 6 | 0.005739 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.744 |  |
| text-500-pages | 197 | [PNG](pdf-corpus-review/text-500-pages/page-0197.png) | 595.304 × 841.89 | 0 | 6 | 0.005711 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.238 |  |
| text-500-pages | 198 | [PNG](pdf-corpus-review/text-500-pages/page-0198.png) | 595.304 × 841.89 | 0 | 6 | 0.005744 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.795 |  |
| text-500-pages | 199 | [PNG](pdf-corpus-review/text-500-pages/page-0199.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.084 |  |
| text-500-pages | 200 | [PNG](pdf-corpus-review/text-500-pages/page-0200.png) | 595.304 × 841.89 | 0 | 6 | 0.005752 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.916 |  |
| text-500-pages | 201 | [PNG](pdf-corpus-review/text-500-pages/page-0201.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.89 |  |
| text-500-pages | 202 | [PNG](pdf-corpus-review/text-500-pages/page-0202.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.458 |  |
| text-500-pages | 203 | [PNG](pdf-corpus-review/text-500-pages/page-0203.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.736 |  |
| text-500-pages | 204 | [PNG](pdf-corpus-review/text-500-pages/page-0204.png) | 595.304 × 841.89 | 0 | 6 | 0.005738 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.685 |  |
| text-500-pages | 205 | [PNG](pdf-corpus-review/text-500-pages/page-0205.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.471 |  |
| text-500-pages | 206 | [PNG](pdf-corpus-review/text-500-pages/page-0206.png) | 595.304 × 841.89 | 0 | 6 | 0.005752 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.666 |  |
| text-500-pages | 207 | [PNG](pdf-corpus-review/text-500-pages/page-0207.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.11 |  |
| text-500-pages | 208 | [PNG](pdf-corpus-review/text-500-pages/page-0208.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.101 |  |
| text-500-pages | 209 | [PNG](pdf-corpus-review/text-500-pages/page-0209.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.744 |  |
| text-500-pages | 210 | [PNG](pdf-corpus-review/text-500-pages/page-0210.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.591 |  |
| text-500-pages | 211 | [PNG](pdf-corpus-review/text-500-pages/page-0211.png) | 595.304 × 841.89 | 0 | 6 | 0.005695 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.789 |  |
| text-500-pages | 212 | [PNG](pdf-corpus-review/text-500-pages/page-0212.png) | 595.304 × 841.89 | 0 | 6 | 0.005704 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.705 |  |
| text-500-pages | 213 | [PNG](pdf-corpus-review/text-500-pages/page-0213.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.163 |  |
| text-500-pages | 214 | [PNG](pdf-corpus-review/text-500-pages/page-0214.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.865 |  |
| text-500-pages | 215 | [PNG](pdf-corpus-review/text-500-pages/page-0215.png) | 595.304 × 841.89 | 0 | 6 | 0.005708 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.81 |  |
| text-500-pages | 216 | [PNG](pdf-corpus-review/text-500-pages/page-0216.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.522 |  |
| text-500-pages | 217 | [PNG](pdf-corpus-review/text-500-pages/page-0217.png) | 595.304 × 841.89 | 0 | 6 | 0.005694 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.784 |  |
| text-500-pages | 218 | [PNG](pdf-corpus-review/text-500-pages/page-0218.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.726 |  |
| text-500-pages | 219 | [PNG](pdf-corpus-review/text-500-pages/page-0219.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.826 |  |
| text-500-pages | 220 | [PNG](pdf-corpus-review/text-500-pages/page-0220.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.842 |  |
| text-500-pages | 221 | [PNG](pdf-corpus-review/text-500-pages/page-0221.png) | 595.304 × 841.89 | 0 | 6 | 0.005704 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.553 |  |
| text-500-pages | 222 | [PNG](pdf-corpus-review/text-500-pages/page-0222.png) | 595.304 × 841.89 | 0 | 6 | 0.005714 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.763 |  |
| text-500-pages | 223 | [PNG](pdf-corpus-review/text-500-pages/page-0223.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.741 |  |
| text-500-pages | 224 | [PNG](pdf-corpus-review/text-500-pages/page-0224.png) | 595.304 × 841.89 | 0 | 6 | 0.005720 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.844 |  |
| text-500-pages | 225 | [PNG](pdf-corpus-review/text-500-pages/page-0225.png) | 595.304 × 841.89 | 0 | 6 | 0.005719 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.809 |  |
| text-500-pages | 226 | [PNG](pdf-corpus-review/text-500-pages/page-0226.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.694 |  |
| text-500-pages | 227 | [PNG](pdf-corpus-review/text-500-pages/page-0227.png) | 595.304 × 841.89 | 0 | 6 | 0.005705 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.181 |  |
| text-500-pages | 228 | [PNG](pdf-corpus-review/text-500-pages/page-0228.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.867 |  |
| text-500-pages | 229 | [PNG](pdf-corpus-review/text-500-pages/page-0229.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.727 |  |
| text-500-pages | 230 | [PNG](pdf-corpus-review/text-500-pages/page-0230.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.314 |  |
| text-500-pages | 231 | [PNG](pdf-corpus-review/text-500-pages/page-0231.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.786 |  |
| text-500-pages | 232 | [PNG](pdf-corpus-review/text-500-pages/page-0232.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.137 |  |
| text-500-pages | 233 | [PNG](pdf-corpus-review/text-500-pages/page-0233.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.016 |  |
| text-500-pages | 234 | [PNG](pdf-corpus-review/text-500-pages/page-0234.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.732 |  |
| text-500-pages | 235 | [PNG](pdf-corpus-review/text-500-pages/page-0235.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.196 |  |
| text-500-pages | 236 | [PNG](pdf-corpus-review/text-500-pages/page-0236.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.942 |  |
| text-500-pages | 237 | [PNG](pdf-corpus-review/text-500-pages/page-0237.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.892 |  |
| text-500-pages | 238 | [PNG](pdf-corpus-review/text-500-pages/page-0238.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.135 |  |
| text-500-pages | 239 | [PNG](pdf-corpus-review/text-500-pages/page-0239.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.743 |  |
| text-500-pages | 240 | [PNG](pdf-corpus-review/text-500-pages/page-0240.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 4.402 |  |
| text-500-pages | 241 | [PNG](pdf-corpus-review/text-500-pages/page-0241.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.954 |  |
| text-500-pages | 242 | [PNG](pdf-corpus-review/text-500-pages/page-0242.png) | 595.304 × 841.89 | 0 | 6 | 0.005720 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.53 |  |
| text-500-pages | 243 | [PNG](pdf-corpus-review/text-500-pages/page-0243.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.145 |  |
| text-500-pages | 244 | [PNG](pdf-corpus-review/text-500-pages/page-0244.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.026 |  |
| text-500-pages | 245 | [PNG](pdf-corpus-review/text-500-pages/page-0245.png) | 595.304 × 841.89 | 0 | 6 | 0.005724 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.265 |  |
| text-500-pages | 246 | [PNG](pdf-corpus-review/text-500-pages/page-0246.png) | 595.304 × 841.89 | 0 | 6 | 0.005738 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.693 |  |
| text-500-pages | 247 | [PNG](pdf-corpus-review/text-500-pages/page-0247.png) | 595.304 × 841.89 | 0 | 6 | 0.005710 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.763 |  |
| text-500-pages | 248 | [PNG](pdf-corpus-review/text-500-pages/page-0248.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.499 |  |
| text-500-pages | 249 | [PNG](pdf-corpus-review/text-500-pages/page-0249.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.889 |  |
| text-500-pages | 250 | [PNG](pdf-corpus-review/text-500-pages/page-0250.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.784 |  |
| text-500-pages | 251 | [PNG](pdf-corpus-review/text-500-pages/page-0251.png) | 595.304 × 841.89 | 0 | 6 | 0.005708 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.218 |  |
| text-500-pages | 252 | [PNG](pdf-corpus-review/text-500-pages/page-0252.png) | 595.304 × 841.89 | 0 | 6 | 0.005719 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.921 |  |
| text-500-pages | 253 | [PNG](pdf-corpus-review/text-500-pages/page-0253.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.834 |  |
| text-500-pages | 254 | [PNG](pdf-corpus-review/text-500-pages/page-0254.png) | 595.304 × 841.89 | 0 | 6 | 0.005724 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.163 |  |
| text-500-pages | 255 | [PNG](pdf-corpus-review/text-500-pages/page-0255.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.98 |  |
| text-500-pages | 256 | [PNG](pdf-corpus-review/text-500-pages/page-0256.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.944 |  |
| text-500-pages | 257 | [PNG](pdf-corpus-review/text-500-pages/page-0257.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.701 |  |
| text-500-pages | 258 | [PNG](pdf-corpus-review/text-500-pages/page-0258.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.936 |  |
| text-500-pages | 259 | [PNG](pdf-corpus-review/text-500-pages/page-0259.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.798 |  |
| text-500-pages | 260 | [PNG](pdf-corpus-review/text-500-pages/page-0260.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.016 |  |
| text-500-pages | 261 | [PNG](pdf-corpus-review/text-500-pages/page-0261.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.903 |  |
| text-500-pages | 262 | [PNG](pdf-corpus-review/text-500-pages/page-0262.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.369 |  |
| text-500-pages | 263 | [PNG](pdf-corpus-review/text-500-pages/page-0263.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.985 |  |
| text-500-pages | 264 | [PNG](pdf-corpus-review/text-500-pages/page-0264.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.945 |  |
| text-500-pages | 265 | [PNG](pdf-corpus-review/text-500-pages/page-0265.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.176 |  |
| text-500-pages | 266 | [PNG](pdf-corpus-review/text-500-pages/page-0266.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.727 |  |
| text-500-pages | 267 | [PNG](pdf-corpus-review/text-500-pages/page-0267.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.748 |  |
| text-500-pages | 268 | [PNG](pdf-corpus-review/text-500-pages/page-0268.png) | 595.304 × 841.89 | 0 | 6 | 0.005754 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.587 |  |
| text-500-pages | 269 | [PNG](pdf-corpus-review/text-500-pages/page-0269.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.793 |  |
| text-500-pages | 270 | [PNG](pdf-corpus-review/text-500-pages/page-0270.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.923 |  |
| text-500-pages | 271 | [PNG](pdf-corpus-review/text-500-pages/page-0271.png) | 595.304 × 841.89 | 0 | 6 | 0.005694 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.074 |  |
| text-500-pages | 272 | [PNG](pdf-corpus-review/text-500-pages/page-0272.png) | 595.304 × 841.89 | 0 | 6 | 0.005705 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.808 |  |
| text-500-pages | 273 | [PNG](pdf-corpus-review/text-500-pages/page-0273.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.664 |  |
| text-500-pages | 274 | [PNG](pdf-corpus-review/text-500-pages/page-0274.png) | 595.304 × 841.89 | 0 | 6 | 0.005710 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.034 |  |
| text-500-pages | 275 | [PNG](pdf-corpus-review/text-500-pages/page-0275.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.747 |  |
| text-500-pages | 276 | [PNG](pdf-corpus-review/text-500-pages/page-0276.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.586 |  |
| text-500-pages | 277 | [PNG](pdf-corpus-review/text-500-pages/page-0277.png) | 595.304 × 841.89 | 0 | 6 | 0.005695 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.277 |  |
| text-500-pages | 278 | [PNG](pdf-corpus-review/text-500-pages/page-0278.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.907 |  |
| text-500-pages | 279 | [PNG](pdf-corpus-review/text-500-pages/page-0279.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.733 |  |
| text-500-pages | 280 | [PNG](pdf-corpus-review/text-500-pages/page-0280.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.539 |  |
| text-500-pages | 281 | [PNG](pdf-corpus-review/text-500-pages/page-0281.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.693 |  |
| text-500-pages | 282 | [PNG](pdf-corpus-review/text-500-pages/page-0282.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.052 |  |
| text-500-pages | 283 | [PNG](pdf-corpus-review/text-500-pages/page-0283.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.937 |  |
| text-500-pages | 284 | [PNG](pdf-corpus-review/text-500-pages/page-0284.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.707 |  |
| text-500-pages | 285 | [PNG](pdf-corpus-review/text-500-pages/page-0285.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.288 |  |
| text-500-pages | 286 | [PNG](pdf-corpus-review/text-500-pages/page-0286.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.848 |  |
| text-500-pages | 287 | [PNG](pdf-corpus-review/text-500-pages/page-0287.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.735 |  |
| text-500-pages | 288 | [PNG](pdf-corpus-review/text-500-pages/page-0288.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.108 |  |
| text-500-pages | 289 | [PNG](pdf-corpus-review/text-500-pages/page-0289.png) | 595.304 × 841.89 | 0 | 6 | 0.005754 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.842 |  |
| text-500-pages | 290 | [PNG](pdf-corpus-review/text-500-pages/page-0290.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.754 |  |
| text-500-pages | 291 | [PNG](pdf-corpus-review/text-500-pages/page-0291.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.611 |  |
| text-500-pages | 292 | [PNG](pdf-corpus-review/text-500-pages/page-0292.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.647 |  |
| text-500-pages | 293 | [PNG](pdf-corpus-review/text-500-pages/page-0293.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.929 |  |
| text-500-pages | 294 | [PNG](pdf-corpus-review/text-500-pages/page-0294.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.485 |  |
| text-500-pages | 295 | [PNG](pdf-corpus-review/text-500-pages/page-0295.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.787 |  |
| text-500-pages | 296 | [PNG](pdf-corpus-review/text-500-pages/page-0296.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.702 |  |
| text-500-pages | 297 | [PNG](pdf-corpus-review/text-500-pages/page-0297.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.594 |  |
| text-500-pages | 298 | [PNG](pdf-corpus-review/text-500-pages/page-0298.png) | 595.304 × 841.89 | 0 | 6 | 0.005754 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.205 |  |
| text-500-pages | 299 | [PNG](pdf-corpus-review/text-500-pages/page-0299.png) | 595.304 × 841.89 | 0 | 6 | 0.005748 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.694 |  |
| text-500-pages | 300 | [PNG](pdf-corpus-review/text-500-pages/page-0300.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.693 |  |
| text-500-pages | 301 | [PNG](pdf-corpus-review/text-500-pages/page-0301.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.727 |  |
| text-500-pages | 302 | [PNG](pdf-corpus-review/text-500-pages/page-0302.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.686 |  |
| text-500-pages | 303 | [PNG](pdf-corpus-review/text-500-pages/page-0303.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.174 |  |
| text-500-pages | 304 | [PNG](pdf-corpus-review/text-500-pages/page-0304.png) | 595.304 × 841.89 | 0 | 6 | 0.005747 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.17 |  |
| text-500-pages | 305 | [PNG](pdf-corpus-review/text-500-pages/page-0305.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.75 |  |
| text-500-pages | 306 | [PNG](pdf-corpus-review/text-500-pages/page-0306.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 24.514 |  |
| text-500-pages | 307 | [PNG](pdf-corpus-review/text-500-pages/page-0307.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.845 |  |
| text-500-pages | 308 | [PNG](pdf-corpus-review/text-500-pages/page-0308.png) | 595.304 × 841.89 | 0 | 6 | 0.005765 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 26.904 |  |
| text-500-pages | 309 | [PNG](pdf-corpus-review/text-500-pages/page-0309.png) | 595.304 × 841.89 | 0 | 6 | 0.005759 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.81 |  |
| text-500-pages | 310 | [PNG](pdf-corpus-review/text-500-pages/page-0310.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.723 |  |
| text-500-pages | 311 | [PNG](pdf-corpus-review/text-500-pages/page-0311.png) | 595.304 × 841.89 | 0 | 6 | 0.005704 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.969 |  |
| text-500-pages | 312 | [PNG](pdf-corpus-review/text-500-pages/page-0312.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.804 |  |
| text-500-pages | 313 | [PNG](pdf-corpus-review/text-500-pages/page-0313.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 7.792 |  |
| text-500-pages | 314 | [PNG](pdf-corpus-review/text-500-pages/page-0314.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.389 |  |
| text-500-pages | 315 | [PNG](pdf-corpus-review/text-500-pages/page-0315.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 6.098 |  |
| text-500-pages | 316 | [PNG](pdf-corpus-review/text-500-pages/page-0316.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.753 |  |
| text-500-pages | 317 | [PNG](pdf-corpus-review/text-500-pages/page-0317.png) | 595.304 × 841.89 | 0 | 6 | 0.005703 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.923 |  |
| text-500-pages | 318 | [PNG](pdf-corpus-review/text-500-pages/page-0318.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 4.922 |  |
| text-500-pages | 319 | [PNG](pdf-corpus-review/text-500-pages/page-0319.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 5.679 |  |
| text-500-pages | 320 | [PNG](pdf-corpus-review/text-500-pages/page-0320.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.916 |  |
| text-500-pages | 321 | [PNG](pdf-corpus-review/text-500-pages/page-0321.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.829 |  |
| text-500-pages | 322 | [PNG](pdf-corpus-review/text-500-pages/page-0322.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.063 |  |
| text-500-pages | 323 | [PNG](pdf-corpus-review/text-500-pages/page-0323.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.83 |  |
| text-500-pages | 324 | [PNG](pdf-corpus-review/text-500-pages/page-0324.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 5.745 |  |
| text-500-pages | 325 | [PNG](pdf-corpus-review/text-500-pages/page-0325.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.14 |  |
| text-500-pages | 326 | [PNG](pdf-corpus-review/text-500-pages/page-0326.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.014 |  |
| text-500-pages | 327 | [PNG](pdf-corpus-review/text-500-pages/page-0327.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.517 |  |
| text-500-pages | 328 | [PNG](pdf-corpus-review/text-500-pages/page-0328.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.228 |  |
| text-500-pages | 329 | [PNG](pdf-corpus-review/text-500-pages/page-0329.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.793 |  |
| text-500-pages | 330 | [PNG](pdf-corpus-review/text-500-pages/page-0330.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 6.849 |  |
| text-500-pages | 331 | [PNG](pdf-corpus-review/text-500-pages/page-0331.png) | 595.304 × 841.89 | 0 | 6 | 0.005721 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.904 |  |
| text-500-pages | 332 | [PNG](pdf-corpus-review/text-500-pages/page-0332.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.842 |  |
| text-500-pages | 333 | [PNG](pdf-corpus-review/text-500-pages/page-0333.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 3.444 |  |
| text-500-pages | 334 | [PNG](pdf-corpus-review/text-500-pages/page-0334.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.995 |  |
| text-500-pages | 335 | [PNG](pdf-corpus-review/text-500-pages/page-0335.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.865 |  |
| text-500-pages | 336 | [PNG](pdf-corpus-review/text-500-pages/page-0336.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.242 |  |
| text-500-pages | 337 | [PNG](pdf-corpus-review/text-500-pages/page-0337.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.971 |  |
| text-500-pages | 338 | [PNG](pdf-corpus-review/text-500-pages/page-0338.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.344 |  |
| text-500-pages | 339 | [PNG](pdf-corpus-review/text-500-pages/page-0339.png) | 595.304 × 841.89 | 0 | 6 | 0.005749 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.053 |  |
| text-500-pages | 340 | [PNG](pdf-corpus-review/text-500-pages/page-0340.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 5.769 |  |
| text-500-pages | 341 | [PNG](pdf-corpus-review/text-500-pages/page-0341.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.438 |  |
| text-500-pages | 342 | [PNG](pdf-corpus-review/text-500-pages/page-0342.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.048 |  |
| text-500-pages | 343 | [PNG](pdf-corpus-review/text-500-pages/page-0343.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 6.885 |  |
| text-500-pages | 344 | [PNG](pdf-corpus-review/text-500-pages/page-0344.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.031 |  |
| text-500-pages | 345 | [PNG](pdf-corpus-review/text-500-pages/page-0345.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.59 |  |
| text-500-pages | 346 | [PNG](pdf-corpus-review/text-500-pages/page-0346.png) | 595.304 × 841.89 | 0 | 6 | 0.005747 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 7.605 |  |
| text-500-pages | 347 | [PNG](pdf-corpus-review/text-500-pages/page-0347.png) | 595.304 × 841.89 | 0 | 6 | 0.005719 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.26 |  |
| text-500-pages | 348 | [PNG](pdf-corpus-review/text-500-pages/page-0348.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.106 |  |
| text-500-pages | 349 | [PNG](pdf-corpus-review/text-500-pages/page-0349.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.4 |  |
| text-500-pages | 350 | [PNG](pdf-corpus-review/text-500-pages/page-0350.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.238 |  |
| text-500-pages | 351 | [PNG](pdf-corpus-review/text-500-pages/page-0351.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.98 |  |
| text-500-pages | 352 | [PNG](pdf-corpus-review/text-500-pages/page-0352.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 26.535 |  |
| text-500-pages | 353 | [PNG](pdf-corpus-review/text-500-pages/page-0353.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.988 |  |
| text-500-pages | 354 | [PNG](pdf-corpus-review/text-500-pages/page-0354.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2 |  |
| text-500-pages | 355 | [PNG](pdf-corpus-review/text-500-pages/page-0355.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 19.955 |  |
| text-500-pages | 356 | [PNG](pdf-corpus-review/text-500-pages/page-0356.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.072 |  |
| text-500-pages | 357 | [PNG](pdf-corpus-review/text-500-pages/page-0357.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.908 |  |
| text-500-pages | 358 | [PNG](pdf-corpus-review/text-500-pages/page-0358.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.124 |  |
| text-500-pages | 359 | [PNG](pdf-corpus-review/text-500-pages/page-0359.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.154 |  |
| text-500-pages | 360 | [PNG](pdf-corpus-review/text-500-pages/page-0360.png) | 595.304 × 841.89 | 0 | 6 | 0.005759 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.99 |  |
| text-500-pages | 361 | [PNG](pdf-corpus-review/text-500-pages/page-0361.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 16.913 |  |
| text-500-pages | 362 | [PNG](pdf-corpus-review/text-500-pages/page-0362.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.467 |  |
| text-500-pages | 363 | [PNG](pdf-corpus-review/text-500-pages/page-0363.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.973 |  |
| text-500-pages | 364 | [PNG](pdf-corpus-review/text-500-pages/page-0364.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 5.438 |  |
| text-500-pages | 365 | [PNG](pdf-corpus-review/text-500-pages/page-0365.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.111 |  |
| text-500-pages | 366 | [PNG](pdf-corpus-review/text-500-pages/page-0366.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.907 |  |
| text-500-pages | 367 | [PNG](pdf-corpus-review/text-500-pages/page-0367.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 4.21 |  |
| text-500-pages | 368 | [PNG](pdf-corpus-review/text-500-pages/page-0368.png) | 595.304 × 841.89 | 0 | 6 | 0.005763 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.017 |  |
| text-500-pages | 369 | [PNG](pdf-corpus-review/text-500-pages/page-0369.png) | 595.304 × 841.89 | 0 | 6 | 0.005759 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.021 |  |
| text-500-pages | 370 | [PNG](pdf-corpus-review/text-500-pages/page-0370.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.552 |  |
| text-500-pages | 371 | [PNG](pdf-corpus-review/text-500-pages/page-0371.png) | 595.304 × 841.89 | 0 | 6 | 0.005703 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.036 |  |
| text-500-pages | 372 | [PNG](pdf-corpus-review/text-500-pages/page-0372.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.471 |  |
| text-500-pages | 373 | [PNG](pdf-corpus-review/text-500-pages/page-0373.png) | 595.304 × 841.89 | 0 | 6 | 0.005722 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.069 |  |
| text-500-pages | 374 | [PNG](pdf-corpus-review/text-500-pages/page-0374.png) | 595.304 × 841.89 | 0 | 6 | 0.005719 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 1.93 |  |
| text-500-pages | 375 | [PNG](pdf-corpus-review/text-500-pages/page-0375.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 55.118 |  |
| text-500-pages | 376 | [PNG](pdf-corpus-review/text-500-pages/page-0376.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.935 |  |
| text-500-pages | 377 | [PNG](pdf-corpus-review/text-500-pages/page-0377.png) | 595.304 × 841.89 | 0 | 6 | 0.005704 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.207 |  |
| text-500-pages | 378 | [PNG](pdf-corpus-review/text-500-pages/page-0378.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 5.288 |  |
| text-500-pages | 379 | [PNG](pdf-corpus-review/text-500-pages/page-0379.png) | 595.304 × 841.89 | 0 | 6 | 0.005730 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.399 |  |
| text-500-pages | 380 | [PNG](pdf-corpus-review/text-500-pages/page-0380.png) | 595.304 × 841.89 | 0 | 6 | 0.005765 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.543 |  |
| text-500-pages | 381 | [PNG](pdf-corpus-review/text-500-pages/page-0381.png) | 595.304 × 841.89 | 0 | 6 | 0.005736 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 4.081 |  |
| text-500-pages | 382 | [PNG](pdf-corpus-review/text-500-pages/page-0382.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.122 |  |
| text-500-pages | 383 | [PNG](pdf-corpus-review/text-500-pages/page-0383.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 5.055 |  |
| text-500-pages | 384 | [PNG](pdf-corpus-review/text-500-pages/page-0384.png) | 595.304 × 841.89 | 0 | 6 | 0.005752 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.416 |  |
| text-500-pages | 385 | [PNG](pdf-corpus-review/text-500-pages/page-0385.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.945 |  |
| text-500-pages | 386 | [PNG](pdf-corpus-review/text-500-pages/page-0386.png) | 595.304 × 841.89 | 0 | 6 | 0.005765 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 11.474 |  |
| text-500-pages | 387 | [PNG](pdf-corpus-review/text-500-pages/page-0387.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.874 |  |
| text-500-pages | 388 | [PNG](pdf-corpus-review/text-500-pages/page-0388.png) | 595.304 × 841.89 | 0 | 6 | 0.005769 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 6.935 |  |
| text-500-pages | 389 | [PNG](pdf-corpus-review/text-500-pages/page-0389.png) | 595.304 × 841.89 | 0 | 6 | 0.005763 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.432 |  |
| text-500-pages | 390 | [PNG](pdf-corpus-review/text-500-pages/page-0390.png) | 595.304 × 841.89 | 0 | 6 | 0.005759 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.886 |  |
| text-500-pages | 391 | [PNG](pdf-corpus-review/text-500-pages/page-0391.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 15.495 |  |
| text-500-pages | 392 | [PNG](pdf-corpus-review/text-500-pages/page-0392.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.744 |  |
| text-500-pages | 393 | [PNG](pdf-corpus-review/text-500-pages/page-0393.png) | 595.304 × 841.89 | 0 | 6 | 0.005749 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.926 |  |
| text-500-pages | 394 | [PNG](pdf-corpus-review/text-500-pages/page-0394.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 4.83 |  |
| text-500-pages | 395 | [PNG](pdf-corpus-review/text-500-pages/page-0395.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.017 |  |
| text-500-pages | 396 | [PNG](pdf-corpus-review/text-500-pages/page-0396.png) | 595.304 × 841.89 | 0 | 6 | 0.005759 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2 |  |
| text-500-pages | 397 | [PNG](pdf-corpus-review/text-500-pages/page-0397.png) | 595.304 × 841.89 | 0 | 6 | 0.005730 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.585 |  |
| text-500-pages | 398 | [PNG](pdf-corpus-review/text-500-pages/page-0398.png) | 595.304 × 841.89 | 0 | 6 | 0.005763 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.697 |  |
| text-500-pages | 399 | [PNG](pdf-corpus-review/text-500-pages/page-0399.png) | 595.304 × 841.89 | 0 | 6 | 0.005757 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.025 |  |
| text-500-pages | 400 | [PNG](pdf-corpus-review/text-500-pages/page-0400.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 4.858 |  |
| text-500-pages | 401 | [PNG](pdf-corpus-review/text-500-pages/page-0401.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.303 |  |
| text-500-pages | 402 | [PNG](pdf-corpus-review/text-500-pages/page-0402.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.941 |  |
| text-500-pages | 403 | [PNG](pdf-corpus-review/text-500-pages/page-0403.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 77.39 |  |
| text-500-pages | 404 | [PNG](pdf-corpus-review/text-500-pages/page-0404.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 5.914 |  |
| text-500-pages | 405 | [PNG](pdf-corpus-review/text-500-pages/page-0405.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 6.522 |  |
| text-500-pages | 406 | [PNG](pdf-corpus-review/text-500-pages/page-0406.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.277 |  |
| text-500-pages | 407 | [PNG](pdf-corpus-review/text-500-pages/page-0407.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.158 |  |
| text-500-pages | 408 | [PNG](pdf-corpus-review/text-500-pages/page-0408.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 4.554 |  |
| text-500-pages | 409 | [PNG](pdf-corpus-review/text-500-pages/page-0409.png) | 595.304 × 841.89 | 0 | 6 | 0.005754 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.347 |  |
| text-500-pages | 410 | [PNG](pdf-corpus-review/text-500-pages/page-0410.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 15.429 |  |
| text-500-pages | 411 | [PNG](pdf-corpus-review/text-500-pages/page-0411.png) | 595.304 × 841.89 | 0 | 6 | 0.005700 | 34 | 658 | ---- | 139 | 33 | 0 | n/a (no expected text) | 25.313 |  |
| text-500-pages | 412 | [PNG](pdf-corpus-review/text-500-pages/page-0412.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.557 |  |
| text-500-pages | 413 | [PNG](pdf-corpus-review/text-500-pages/page-0413.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 19.04 |  |
| text-500-pages | 414 | [PNG](pdf-corpus-review/text-500-pages/page-0414.png) | 595.304 × 841.89 | 0 | 6 | 0.005714 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.112 |  |
| text-500-pages | 415 | [PNG](pdf-corpus-review/text-500-pages/page-0415.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.102 |  |
| text-500-pages | 416 | [PNG](pdf-corpus-review/text-500-pages/page-0416.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 14.469 |  |
| text-500-pages | 417 | [PNG](pdf-corpus-review/text-500-pages/page-0417.png) | 595.304 × 841.89 | 0 | 6 | 0.005699 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.201 |  |
| text-500-pages | 418 | [PNG](pdf-corpus-review/text-500-pages/page-0418.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.697 |  |
| text-500-pages | 419 | [PNG](pdf-corpus-review/text-500-pages/page-0419.png) | 595.304 × 841.89 | 0 | 6 | 0.005726 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.663 |  |
| text-500-pages | 420 | [PNG](pdf-corpus-review/text-500-pages/page-0420.png) | 595.304 × 841.89 | 0 | 6 | 0.005738 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.553 |  |
| text-500-pages | 421 | [PNG](pdf-corpus-review/text-500-pages/page-0421.png) | 595.304 × 841.89 | 0 | 6 | 0.005709 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.248 |  |
| text-500-pages | 422 | [PNG](pdf-corpus-review/text-500-pages/page-0422.png) | 595.304 × 841.89 | 0 | 6 | 0.005720 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 112.225 |  |
| text-500-pages | 423 | [PNG](pdf-corpus-review/text-500-pages/page-0423.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.355 |  |
| text-500-pages | 424 | [PNG](pdf-corpus-review/text-500-pages/page-0424.png) | 595.304 × 841.89 | 0 | 6 | 0.005725 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.163 |  |
| text-500-pages | 425 | [PNG](pdf-corpus-review/text-500-pages/page-0425.png) | 595.304 × 841.89 | 0 | 6 | 0.005724 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 54.116 |  |
| text-500-pages | 426 | [PNG](pdf-corpus-review/text-500-pages/page-0426.png) | 595.304 × 841.89 | 0 | 6 | 0.005738 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.282 |  |
| text-500-pages | 427 | [PNG](pdf-corpus-review/text-500-pages/page-0427.png) | 595.304 × 841.89 | 0 | 6 | 0.005710 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.085 |  |
| text-500-pages | 428 | [PNG](pdf-corpus-review/text-500-pages/page-0428.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 9.7 |  |
| text-500-pages | 429 | [PNG](pdf-corpus-review/text-500-pages/page-0429.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.097 |  |
| text-500-pages | 430 | [PNG](pdf-corpus-review/text-500-pages/page-0430.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.041 |  |
| text-500-pages | 431 | [PNG](pdf-corpus-review/text-500-pages/page-0431.png) | 595.304 × 841.89 | 0 | 6 | 0.005717 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 12.734 |  |
| text-500-pages | 432 | [PNG](pdf-corpus-review/text-500-pages/page-0432.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.036 |  |
| text-500-pages | 433 | [PNG](pdf-corpus-review/text-500-pages/page-0433.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.982 |  |
| text-500-pages | 434 | [PNG](pdf-corpus-review/text-500-pages/page-0434.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.192 |  |
| text-500-pages | 435 | [PNG](pdf-corpus-review/text-500-pages/page-0435.png) | 595.304 × 841.89 | 0 | 6 | 0.005732 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.517 |  |
| text-500-pages | 436 | [PNG](pdf-corpus-review/text-500-pages/page-0436.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 6.048 |  |
| text-500-pages | 437 | [PNG](pdf-corpus-review/text-500-pages/page-0437.png) | 595.304 × 841.89 | 0 | 6 | 0.005718 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.222 |  |
| text-500-pages | 438 | [PNG](pdf-corpus-review/text-500-pages/page-0438.png) | 595.304 × 841.89 | 0 | 6 | 0.005751 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.518 |  |
| text-500-pages | 439 | [PNG](pdf-corpus-review/text-500-pages/page-0439.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 9.707 |  |
| text-500-pages | 440 | [PNG](pdf-corpus-review/text-500-pages/page-0440.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.192 |  |
| text-500-pages | 441 | [PNG](pdf-corpus-review/text-500-pages/page-0441.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.21 |  |
| text-500-pages | 442 | [PNG](pdf-corpus-review/text-500-pages/page-0442.png) | 595.304 × 841.89 | 0 | 6 | 0.005723 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 15.255 |  |
| text-500-pages | 443 | [PNG](pdf-corpus-review/text-500-pages/page-0443.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.496 |  |
| text-500-pages | 444 | [PNG](pdf-corpus-review/text-500-pages/page-0444.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 1.989 |  |
| text-500-pages | 445 | [PNG](pdf-corpus-review/text-500-pages/page-0445.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 3.048 |  |
| text-500-pages | 446 | [PNG](pdf-corpus-review/text-500-pages/page-0446.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.622 |  |
| text-500-pages | 447 | [PNG](pdf-corpus-review/text-500-pages/page-0447.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.123 |  |
| text-500-pages | 448 | [PNG](pdf-corpus-review/text-500-pages/page-0448.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.506 |  |
| text-500-pages | 449 | [PNG](pdf-corpus-review/text-500-pages/page-0449.png) | 595.304 × 841.89 | 0 | 6 | 0.005740 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.354 |  |
| text-500-pages | 450 | [PNG](pdf-corpus-review/text-500-pages/page-0450.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.815 |  |
| text-500-pages | 451 | [PNG](pdf-corpus-review/text-500-pages/page-0451.png) | 595.304 × 841.89 | 0 | 6 | 0.005713 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.007 |  |
| text-500-pages | 452 | [PNG](pdf-corpus-review/text-500-pages/page-0452.png) | 595.304 × 841.89 | 0 | 6 | 0.005724 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.181 |  |
| text-500-pages | 453 | [PNG](pdf-corpus-review/text-500-pages/page-0453.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.918 |  |
| text-500-pages | 454 | [PNG](pdf-corpus-review/text-500-pages/page-0454.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.033 |  |
| text-500-pages | 455 | [PNG](pdf-corpus-review/text-500-pages/page-0455.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 33 | 0 | n/a (no expected text) | 2.366 |  |
| text-500-pages | 456 | [PNG](pdf-corpus-review/text-500-pages/page-0456.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 3.076 |  |
| text-500-pages | 457 | [PNG](pdf-corpus-review/text-500-pages/page-0457.png) | 595.304 × 841.89 | 0 | 6 | 0.005714 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 5.716 |  |
| text-500-pages | 458 | [PNG](pdf-corpus-review/text-500-pages/page-0458.png) | 595.304 × 841.89 | 0 | 6 | 0.005747 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 1.948 |  |
| text-500-pages | 459 | [PNG](pdf-corpus-review/text-500-pages/page-0459.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 54.408 |  |
| text-500-pages | 460 | [PNG](pdf-corpus-review/text-500-pages/page-0460.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.031 |  |
| text-500-pages | 461 | [PNG](pdf-corpus-review/text-500-pages/page-0461.png) | 595.304 × 841.89 | 0 | 6 | 0.005728 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 16.239 |  |
| text-500-pages | 462 | [PNG](pdf-corpus-review/text-500-pages/page-0462.png) | 595.304 × 841.89 | 0 | 6 | 0.005738 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 32.053 |  |
| text-500-pages | 463 | [PNG](pdf-corpus-review/text-500-pages/page-0463.png) | 595.304 × 841.89 | 0 | 6 | 0.005747 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.107 |  |
| text-500-pages | 464 | [PNG](pdf-corpus-review/text-500-pages/page-0464.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.288 |  |
| text-500-pages | 465 | [PNG](pdf-corpus-review/text-500-pages/page-0465.png) | 595.304 × 841.89 | 0 | 6 | 0.005743 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 10.07 |  |
| text-500-pages | 466 | [PNG](pdf-corpus-review/text-500-pages/page-0466.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.172 |  |
| text-500-pages | 467 | [PNG](pdf-corpus-review/text-500-pages/page-0467.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.224 |  |
| text-500-pages | 468 | [PNG](pdf-corpus-review/text-500-pages/page-0468.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 11.157 |  |
| text-500-pages | 469 | [PNG](pdf-corpus-review/text-500-pages/page-0469.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.193 |  |
| text-500-pages | 470 | [PNG](pdf-corpus-review/text-500-pages/page-0470.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.178 |  |
| text-500-pages | 471 | [PNG](pdf-corpus-review/text-500-pages/page-0471.png) | 595.304 × 841.89 | 0 | 6 | 0.005699 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.633 |  |
| text-500-pages | 472 | [PNG](pdf-corpus-review/text-500-pages/page-0472.png) | 595.304 × 841.89 | 0 | 6 | 0.005710 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 3.721 |  |
| text-500-pages | 473 | [PNG](pdf-corpus-review/text-500-pages/page-0473.png) | 595.304 × 841.89 | 0 | 6 | 0.005719 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 38.938 |  |
| text-500-pages | 474 | [PNG](pdf-corpus-review/text-500-pages/page-0474.png) | 595.304 × 841.89 | 0 | 6 | 0.005715 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.219 |  |
| text-500-pages | 475 | [PNG](pdf-corpus-review/text-500-pages/page-0475.png) | 595.304 × 841.89 | 0 | 6 | 0.005714 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.144 |  |
| text-500-pages | 476 | [PNG](pdf-corpus-review/text-500-pages/page-0476.png) | 595.304 × 841.89 | 0 | 6 | 0.005729 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 50.528 |  |
| text-500-pages | 477 | [PNG](pdf-corpus-review/text-500-pages/page-0477.png) | 595.304 × 841.89 | 0 | 6 | 0.005700 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.283 |  |
| text-500-pages | 478 | [PNG](pdf-corpus-review/text-500-pages/page-0478.png) | 595.304 × 841.89 | 0 | 6 | 0.005733 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.126 |  |
| text-500-pages | 479 | [PNG](pdf-corpus-review/text-500-pages/page-0479.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 24.538 |  |
| text-500-pages | 480 | [PNG](pdf-corpus-review/text-500-pages/page-0480.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.436 |  |
| text-500-pages | 481 | [PNG](pdf-corpus-review/text-500-pages/page-0481.png) | 595.304 × 841.89 | 0 | 6 | 0.005730 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 19.748 |  |
| text-500-pages | 482 | [PNG](pdf-corpus-review/text-500-pages/page-0482.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.575 |  |
| text-500-pages | 483 | [PNG](pdf-corpus-review/text-500-pages/page-0483.png) | 595.304 × 841.89 | 0 | 6 | 0.005750 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.197 |  |
| text-500-pages | 484 | [PNG](pdf-corpus-review/text-500-pages/page-0484.png) | 595.304 × 841.89 | 0 | 6 | 0.005746 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 31.165 |  |
| text-500-pages | 485 | [PNG](pdf-corpus-review/text-500-pages/page-0485.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.326 |  |
| text-500-pages | 486 | [PNG](pdf-corpus-review/text-500-pages/page-0486.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.274 |  |
| text-500-pages | 487 | [PNG](pdf-corpus-review/text-500-pages/page-0487.png) | 595.304 × 841.89 | 0 | 6 | 0.005731 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 53.088 |  |
| text-500-pages | 488 | [PNG](pdf-corpus-review/text-500-pages/page-0488.png) | 595.304 × 841.89 | 0 | 6 | 0.005764 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.482 |  |
| text-500-pages | 489 | [PNG](pdf-corpus-review/text-500-pages/page-0489.png) | 595.304 × 841.89 | 0 | 6 | 0.005758 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.376 |  |
| text-500-pages | 490 | [PNG](pdf-corpus-review/text-500-pages/page-0490.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 30.576 |  |
| text-500-pages | 491 | [PNG](pdf-corpus-review/text-500-pages/page-0491.png) | 595.304 × 841.89 | 0 | 6 | 0.005726 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.456 |  |
| text-500-pages | 492 | [PNG](pdf-corpus-review/text-500-pages/page-0492.png) | 595.304 × 841.89 | 0 | 6 | 0.005737 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.326 |  |
| text-500-pages | 493 | [PNG](pdf-corpus-review/text-500-pages/page-0493.png) | 595.304 × 841.89 | 0 | 6 | 0.005745 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 54.738 |  |
| text-500-pages | 494 | [PNG](pdf-corpus-review/text-500-pages/page-0494.png) | 595.304 × 841.89 | 0 | 6 | 0.005742 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 6.532 |  |
| text-500-pages | 495 | [PNG](pdf-corpus-review/text-500-pages/page-0495.png) | 595.304 × 841.89 | 0 | 6 | 0.005741 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 2.116 |  |
| text-500-pages | 496 | [PNG](pdf-corpus-review/text-500-pages/page-0496.png) | 595.304 × 841.89 | 0 | 6 | 0.005755 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 28.122 |  |
| text-500-pages | 497 | [PNG](pdf-corpus-review/text-500-pages/page-0497.png) | 595.304 × 841.89 | 0 | 6 | 0.005727 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.782 |  |
| text-500-pages | 498 | [PNG](pdf-corpus-review/text-500-pages/page-0498.png) | 595.304 × 841.89 | 0 | 6 | 0.005760 | 34 | 659 | ---- | 139 | 35 | 0 | n/a (no expected text) | 2.298 |  |
| text-500-pages | 499 | [PNG](pdf-corpus-review/text-500-pages/page-0499.png) | 595.304 × 841.89 | 0 | 6 | 0.005753 | 34 | 659 | ---- | 139 | 34 | 0 | n/a (no expected text) | 54.498 |  |
| text-500-pages | 500 | [PNG](pdf-corpus-review/text-500-pages/page-0500.png) | 595.304 × 841.89 | 0 | 6 | 0.005756 | 34 | 659 | ---- | 139 | 32 | 0 | n/a (no expected text) | 3.581 |  |
| text-arabic | 1 | [PNG](pdf-corpus-review/text-arabic/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.009855 | 96 | 725 | ---- | 225 | 33 | 0 | n/a (no expected text) | 4.776 |  |
| text-cjk | 1 | [PNG](pdf-corpus-review/text-cjk/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.000209 | 15 | 40 | ---- | 9 | 4 | 0 | n/a (no expected text) | 7.33 |  |
| text-emoji-symbols | 1 | [PNG](pdf-corpus-review/text-emoji-symbols/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.016782 | 104 | 600 | ---- | 317 | 64 | 0 | n/a (no expected text) | 47.824 |  |
| text-hebrew | 1 | [PNG](pdf-corpus-review/text-hebrew/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.007661 | 81 | 711 | ---- | 193 | 29 | 0 | n/a (no expected text) | 14.23 |  |
| text-hyperlinks | 1 | [PNG](pdf-corpus-review/text-hyperlinks/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.017002 | 101 | 764 | ---- | 333 | 33 | 0 | n/a (no expected text) | 5.794 |  |
| text-mixed-scripts | 1 | [PNG](pdf-corpus-review/text-mixed-scripts/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.008950 | 98 | 752 | ---- | 207 | 58 | 0 | n/a (no expected text) | 4.565 |  |
| text-pagebreaks | 1 | [PNG](pdf-corpus-review/text-pagebreaks/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.005041 | 44 | 403 | ---- | 83 | 25 | 0 | n/a (no expected text) | 2.649 |  |
| text-pagebreaks | 2 | [PNG](pdf-corpus-review/text-pagebreaks/page-0002.png) | 595.304 × 841.89 | 0 | 6 | 0.004944 | 43 | 628 | ---- | 114 | 23 | 0 | n/a (no expected text) | 11.172 |  |
| text-pagebreaks | 3 | [PNG](pdf-corpus-review/text-pagebreaks/page-0003.png) | 595.304 × 841.89 | 0 | 6 | 0.006556 | 60 | 648 | ---- | 160 | 24 | 0 | n/a (no expected text) | 2.454 |  |
| text-pagebreaks | 4 | [PNG](pdf-corpus-review/text-pagebreaks/page-0004.png) | 595.304 × 841.89 | 0 | 6 | 0.001629 | 45 | 124 | ---- | 23 | 14 | 0 | n/a (no expected text) | 1.761 |  |
| text-pagebreaks | 5 | [PNG](pdf-corpus-review/text-pagebreaks/page-0005.png) | 595.304 × 841.89 | 0 | 6 | 0.004728 | 45 | 600 | ---- | 110 | 22 | 0 | n/a (no expected text) | 67.021 |  |
| text-pagebreaks | 6 | [PNG](pdf-corpus-review/text-pagebreaks/page-0006.png) | 595.304 × 841.89 | 0 | 6 | 0.004165 | 44 | 526 | ---- | 96 | 24 | 0 | n/a (no expected text) | 2.329 |  |
| text-pagebreaks | 7 | [PNG](pdf-corpus-review/text-pagebreaks/page-0007.png) | 595.304 × 841.89 | 0 | 6 | 0.002959 | 43 | 277 | ---- | 57 | 21 | 0 | n/a (no expected text) | 10.669 |  |
| text-pagebreaks | 8 | [PNG](pdf-corpus-review/text-pagebreaks/page-0008.png) | 595.304 × 841.89 | 0 | 6 | 0.002874 | 44 | 255 | ---- | 52 | 20 | 0 | n/a (no expected text) | 14.166 |  |
| text-report-en | 1 | [PNG](pdf-corpus-review/text-report-en/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.056102 | 359 | 764 | ---- | 1276 | 50 | 0 | n/a (no expected text) | 10.242 |  |
| text-table | 1 | [PNG](pdf-corpus-review/text-table/page-0001.png) | 595.304 × 841.89 | 0 | 6 | 0.013143 | 155 | 430 | ---- | 258 | 41 | 0 | n/a (no expected text) | 4.991 |  |
| tiny-one-word | 1 | [PNG](pdf-corpus-review/tiny-one-word/page-0001.png) | 200 × 200 | 0 | 1 | 0.013289 | 33 | 71 | ---- | 4 | 4 | 0 | n/a (no expected text) | 0.292 |  |
| transparency-native | 1 | [PNG](pdf-corpus-review/transparency-native/page-0001.png) | 612 × 792 | 0 | 6 | 0.269365 | 634 | 644 | ---- | 25 | 13 | 0 | n/a (no expected text) | 43.942 |  |
| govinfo-cfr-title1 | 1 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0001.png) | 612 × 792 | 0 | 6 | 0.019988 | 251 | 322 | ---- | 306 | 37 | 0 | n/a (no expected text) | 27.311 |  |
| govinfo-cfr-title1 | 2 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0002.png) | 612 × 792 | 0 | 6 | 0.054027 | 354 | 517 | ---- | 1577 | 67 | 0 | n/a (no expected text) | 86.174 |  |
| govinfo-cfr-title1 | 3 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0003.png) | 612 × 792 | 0 | 6 | 0.018944 | 180 | 494 | ---- | 846 | 45 | 0 | n/a (no expected text) | 47.663 |  |
| govinfo-cfr-title1 | 4 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0004.png) | 612 × 792 | 0 | 6 | 0.007741 | 124 | 252 | ---- | 158 | 28 | 0 | n/a (no expected text) | 4.708 |  |
| govinfo-cfr-title1 | 5 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0005.png) | 612 × 792 | 0 | 6 | 0.080539 | 470 | 524 | ---- | 2908 | 66 | 0 | n/a (no expected text) | 13.634 |  |
| govinfo-cfr-title1 | 6 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0006.png) | 612 × 792 | 0 | 6 | 0.101713 | 555 | 524 | ---- | 3470 | 71 | 0 | n/a (no expected text) | 25.294 |  |
| govinfo-cfr-title1 | 7 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0007.png) | 612 × 792 | 0 | 6 | 0.070436 | 460 | 524 | ---- | 2385 | 66 | 0 | n/a (no expected text) | 45.971 |  |
| govinfo-cfr-title1 | 8 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0008.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 24.67 |  |
| govinfo-cfr-title1 | 9 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0009.png) | 612 × 792 | 0 | 6 | 0.024283 | 147 | 524 | ---- | 802 | 50 | 0 | n/a (no expected text) | 11.586 |  |
| govinfo-cfr-title1 | 10 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0010.png) | 612 × 792 | 0 | 6 | 0.021082 | 199 | 522 | ---- | 568 | 46 | 0 | n/a (no expected text) | 9.827 |  |
| govinfo-cfr-title1 | 11 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0011.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 7.456 |  |
| govinfo-cfr-title1 | 12 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0012.png) | 612 × 792 | 0 | 6 | 0.052415 | 428 | 523 | ---- | 1790 | 60 | 0 | n/a (no expected text) | 6.733 |  |
| govinfo-cfr-title1 | 13 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0013.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.152 |  |
| govinfo-cfr-title1 | 14 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0014.png) | 612 × 792 | 0 | 6 | 0.094652 | 709 | 523 | ---- | 3325 | 68 | 0 | n/a (no expected text) | 71.4 |  |
| govinfo-cfr-title1 | 15 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0015.png) | 612 × 792 | 0 | 6 | 0.111571 | 725 | 516 | ---- | 3951 | 72 | 0 | n/a (no expected text) | 14.183 |  |
| govinfo-cfr-title1 | 16 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0016.png) | 612 × 792 | 0 | 6 | 0.026208 | 198 | 517 | ---- | 921 | 54 | 0 | n/a (no expected text) | 4.051 |  |
| govinfo-cfr-title1 | 17 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0017.png) | 612 × 792 | 0 | 6 | 0.097429 | 705 | 519 | ---- | 3400 | 68 | 0 | n/a (no expected text) | 11.196 |  |
| govinfo-cfr-title1 | 18 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0018.png) | 612 × 792 | 0 | 6 | 0.108201 | 761 | 516 | ---- | 3773 | 70 | 0 | n/a (no expected text) | 12.967 |  |
| govinfo-cfr-title1 | 19 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0019.png) | 612 × 792 | 0 | 6 | 0.033754 | 250 | 522 | ---- | 1162 | 57 | 0 | n/a (no expected text) | 4.891 |  |
| govinfo-cfr-title1 | 20 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0020.png) | 612 × 792 | 0 | 6 | 0.101584 | 720 | 524 | ---- | 3507 | 70 | 0 | n/a (no expected text) | 10.556 |  |
| govinfo-cfr-title1 | 21 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0021.png) | 612 × 792 | 0 | 6 | 0.105223 | 782 | 522 | ---- | 3717 | 70 | 0 | n/a (no expected text) | 45.849 |  |
| govinfo-cfr-title1 | 22 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0022.png) | 612 × 792 | 0 | 6 | 0.062808 | 491 | 522 | ---- | 2137 | 71 | 0 | n/a (no expected text) | 14.555 |  |
| govinfo-cfr-title1 | 23 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0023.png) | 612 × 792 | 0 | 6 | 0.104215 | 708 | 524 | ---- | 3534 | 70 | 0 | n/a (no expected text) | 11.12 |  |
| govinfo-cfr-title1 | 24 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0024.png) | 612 × 792 | 0 | 6 | 0.106055 | 759 | 522 | ---- | 3708 | 68 | 0 | n/a (no expected text) | 11.951 |  |
| govinfo-cfr-title1 | 25 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0025.png) | 612 × 792 | 0 | 6 | 0.112211 | 727 | 522 | ---- | 3935 | 63 | 0 | n/a (no expected text) | 90.005 |  |
| govinfo-cfr-title1 | 26 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0026.png) | 612 × 792 | 0 | 6 | 0.091076 | 720 | 524 | ---- | 3048 | 66 | 0 | n/a (no expected text) | 10.2 |  |
| govinfo-cfr-title1 | 27 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0027.png) | 612 × 792 | 0 | 6 | 0.095332 | 721 | 522 | ---- | 3273 | 67 | 0 | n/a (no expected text) | 11.18 |  |
| govinfo-cfr-title1 | 28 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0028.png) | 612 × 792 | 0 | 6 | 0.111453 | 775 | 522 | ---- | 3991 | 63 | 0 | n/a (no expected text) | 12.995 |  |
| govinfo-cfr-title1 | 29 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0029.png) | 612 × 792 | 0 | 6 | 0.102055 | 765 | 523 | ---- | 3654 | 68 | 0 | n/a (no expected text) | 19.379 |  |
| govinfo-cfr-title1 | 30 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0030.png) | 612 × 792 | 0 | 6 | 0.097982 | 738 | 525 | ---- | 3603 | 65 | 0 | n/a (no expected text) | 11.927 |  |
| govinfo-cfr-title1 | 31 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0031.png) | 612 × 792 | 0 | 6 | 0.109968 | 773 | 523 | ---- | 3938 | 69 | 0 | n/a (no expected text) | 13.122 |  |
| govinfo-cfr-title1 | 32 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0032.png) | 612 × 792 | 0 | 6 | 0.112328 | 773 | 523 | ---- | 4012 | 76 | 0 | n/a (no expected text) | 13.857 |  |
| govinfo-cfr-title1 | 33 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0033.png) | 612 × 792 | 0 | 6 | 0.114912 | 783 | 523 | ---- | 3961 | 67 | 0 | n/a (no expected text) | 12.263 |  |
| govinfo-cfr-title1 | 34 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0034.png) | 612 × 792 | 0 | 6 | 0.104592 | 737 | 523 | ---- | 3655 | 68 | 0 | n/a (no expected text) | 12.249 |  |
| govinfo-cfr-title1 | 35 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0035.png) | 612 × 792 | 0 | 6 | 0.083193 | 732 | 523 | ---- | 3013 | 70 | 0 | n/a (no expected text) | 11.421 |  |
| govinfo-cfr-title1 | 36 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0036.png) | 612 × 792 | 0 | 6 | 0.099613 | 765 | 523 | ---- | 3528 | 66 | 0 | n/a (no expected text) | 10.592 |  |
| govinfo-cfr-title1 | 37 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0037.png) | 612 × 792 | 0 | 6 | 0.102476 | 757 | 524 | ---- | 3662 | 67 | 0 | n/a (no expected text) | 20.657 |  |
| govinfo-cfr-title1 | 38 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0038.png) | 612 × 792 | 0 | 6 | 0.102939 | 759 | 523 | ---- | 3602 | 67 | 0 | n/a (no expected text) | 12.687 |  |
| govinfo-cfr-title1 | 39 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0039.png) | 612 × 792 | 0 | 6 | 0.097583 | 741 | 523 | ---- | 3439 | 67 | 0 | n/a (no expected text) | 11.49 |  |
| govinfo-cfr-title1 | 40 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0040.png) | 612 × 792 | 0 | 6 | 0.012159 | 113 | 522 | ---- | 418 | 48 | 0 | n/a (no expected text) | 2.764 |  |
| govinfo-cfr-title1 | 41 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0041.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.162 |  |
| govinfo-cfr-title1 | 42 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0042.png) | 612 × 792 | 0 | 6 | 0.008558 | 107 | 523 | ---- | 164 | 41 | 0 | n/a (no expected text) | 2.372 |  |
| govinfo-cfr-title1 | 43 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0043.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.162 |  |
| govinfo-cfr-title1 | 44 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0044.png) | 612 × 792 | 0 | 6 | 0.107855 | 776 | 523 | ---- | 3786 | 68 | 0 | n/a (no expected text) | 72.429 |  |
| govinfo-cfr-title1 | 45 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0045.png) | 612 × 792 | 0 | 6 | 0.111002 | 796 | 524 | ---- | 3895 | 70 | 0 | n/a (no expected text) | 12.384 |  |
| govinfo-cfr-title1 | 46 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0046.png) | 612 × 792 | 0 | 6 | 0.036381 | 254 | 521 | ---- | 1258 | 66 | 0 | n/a (no expected text) | 10.324 |  |
| govinfo-cfr-title1 | 47 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0047.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 26.178 |  |
| govinfo-cfr-title1 | 48 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0048.png) | 612 × 792 | 0 | 6 | 0.013456 | 133 | 523 | ---- | 272 | 46 | 0 | n/a (no expected text) | 2.822 |  |
| govinfo-cfr-title1 | 49 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0049.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.367 |  |
| govinfo-cfr-title1 | 50 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0050.png) | 612 × 792 | 0 | 6 | 0.110954 | 733 | 522 | ---- | 3769 | 73 | 0 | n/a (no expected text) | 42.057 |  |
| govinfo-cfr-title1 | 51 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0051.png) | 612 × 792 | 0 | 6 | 0.127492 | 733 | 522 | ---- | 4348 | 57 | 0 | n/a (no expected text) | 13.06 |  |
| govinfo-cfr-title1 | 52 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0052.png) | 612 × 792 | 0 | 6 | 0.105517 | 762 | 523 | ---- | 3676 | 70 | 0 | n/a (no expected text) | 11.506 |  |
| govinfo-cfr-title1 | 53 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0053.png) | 612 × 792 | 0 | 6 | 0.121159 | 777 | 523 | ---- | 4237 | 70 | 0 | n/a (no expected text) | 15.6 |  |
| govinfo-cfr-title1 | 54 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0054.png) | 612 × 792 | 0 | 6 | 0.119331 | 777 | 523 | ---- | 4220 | 64 | 0 | n/a (no expected text) | 12.858 |  |
| govinfo-cfr-title1 | 55 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0055.png) | 612 × 792 | 0 | 6 | 0.123524 | 729 | 523 | ---- | 4317 | 65 | 0 | n/a (no expected text) | 23.599 |  |
| govinfo-cfr-title1 | 56 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0056.png) | 612 × 792 | 0 | 6 | 0.126355 | 816 | 523 | ---- | 4413 | 67 | 0 | n/a (no expected text) | 14.869 |  |
| govinfo-cfr-title1 | 57 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0057.png) | 612 × 792 | 0 | 6 | 0.125223 | 698 | 522 | ---- | 4377 | 57 | 0 | n/a (no expected text) | 12.974 |  |
| govinfo-cfr-title1 | 58 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0058.png) | 612 × 792 | 0 | 6 | 0.126295 | 750 | 523 | ---- | 4449 | 64 | 0 | n/a (no expected text) | 52.648 |  |
| govinfo-cfr-title1 | 59 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0059.png) | 612 × 792 | 0 | 6 | 0.128325 | 674 | 523 | ---- | 4509 | 60 | 0 | n/a (no expected text) | 12.899 |  |
| govinfo-cfr-title1 | 60 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0060.png) | 612 × 792 | 0 | 6 | 0.125983 | 675 | 522 | ---- | 4450 | 62 | 0 | n/a (no expected text) | 13.235 |  |
| govinfo-cfr-title1 | 61 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0061.png) | 612 × 792 | 0 | 6 | 0.127729 | 672 | 523 | ---- | 4473 | 61 | 0 | n/a (no expected text) | 39.155 |  |
| govinfo-cfr-title1 | 62 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0062.png) | 612 × 792 | 0 | 6 | 0.125681 | 790 | 523 | ---- | 4383 | 53 | 0 | n/a (no expected text) | 12.652 |  |
| govinfo-cfr-title1 | 63 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0063.png) | 612 × 792 | 0 | 6 | 0.114528 | 755 | 523 | ---- | 3996 | 71 | 0 | n/a (no expected text) | 12.258 |  |
| govinfo-cfr-title1 | 64 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0064.png) | 612 × 792 | 0 | 6 | 0.122904 | 783 | 523 | ---- | 4340 | 65 | 0 | n/a (no expected text) | 70.178 |  |
| govinfo-cfr-title1 | 65 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0065.png) | 612 × 792 | 0 | 6 | 0.126010 | 690 | 522 | ---- | 4413 | 61 | 0 | n/a (no expected text) | 18.396 |  |
| govinfo-cfr-title1 | 66 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0066.png) | 612 × 792 | 0 | 6 | 0.123642 | 680 | 524 | ---- | 4329 | 59 | 0 | n/a (no expected text) | 38.098 |  |
| govinfo-cfr-title1 | 67 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0067.png) | 612 × 792 | 0 | 6 | 0.114139 | 768 | 524 | ---- | 3976 | 62 | 0 | n/a (no expected text) | 12.153 |  |
| govinfo-cfr-title1 | 68 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0068.png) | 612 × 792 | 0 | 6 | 0.117984 | 772 | 522 | ---- | 4110 | 58 | 0 | n/a (no expected text) | 23.534 |  |
| govinfo-cfr-title1 | 69 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0069.png) | 612 × 792 | 0 | 6 | 0.009454 | 81 | 521 | ---- | 300 | 50 | 0 | n/a (no expected text) | 2.379 |  |
| govinfo-cfr-title1 | 70 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0070.png) | 612 × 792 | 0 | 6 | 0.046789 | 305 | 524 | ---- | 1588 | 64 | 0 | n/a (no expected text) | 5.857 |  |
| govinfo-cfr-title1 | 71 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0071.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.191 |  |
| govinfo-cfr-title1 | 72 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0072.png) | 612 × 792 | 0 | 6 | 0.115799 | 727 | 523 | ---- | 4031 | 71 | 0 | n/a (no expected text) | 25.75 |  |
| govinfo-cfr-title1 | 73 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0073.png) | 612 × 792 | 0 | 6 | 0.116187 | 781 | 523 | ---- | 4108 | 62 | 0 | n/a (no expected text) | 12.294 |  |
| govinfo-cfr-title1 | 74 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0074.png) | 612 × 792 | 0 | 6 | 0.103492 | 764 | 523 | ---- | 3655 | 67 | 0 | n/a (no expected text) | 11.677 |  |
| govinfo-cfr-title1 | 75 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0075.png) | 612 × 792 | 0 | 6 | 0.117057 | 768 | 523 | ---- | 4042 | 65 | 0 | n/a (no expected text) | 13.231 |  |
| govinfo-cfr-title1 | 76 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0076.png) | 612 × 792 | 0 | 6 | 0.114808 | 764 | 523 | ---- | 4019 | 57 | 0 | n/a (no expected text) | 57.031 |  |
| govinfo-cfr-title1 | 77 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0077.png) | 612 × 792 | 0 | 6 | 0.121101 | 771 | 523 | ---- | 4249 | 63 | 0 | n/a (no expected text) | 13.565 |  |
| govinfo-cfr-title1 | 78 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0078.png) | 612 × 792 | 0 | 6 | 0.121429 | 762 | 524 | ---- | 4117 | 66 | 0 | n/a (no expected text) | 12.203 |  |
| govinfo-cfr-title1 | 79 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0079.png) | 612 × 792 | 0 | 6 | 0.124491 | 680 | 523 | ---- | 4329 | 64 | 0 | n/a (no expected text) | 11.866 |  |
| govinfo-cfr-title1 | 80 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0080.png) | 612 × 792 | 0 | 6 | 0.121422 | 683 | 522 | ---- | 4225 | 58 | 0 | n/a (no expected text) | 12.795 |  |
| govinfo-cfr-title1 | 81 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0081.png) | 612 × 792 | 0 | 6 | 0.123378 | 721 | 523 | ---- | 4274 | 62 | 0 | n/a (no expected text) | 12.911 |  |
| govinfo-cfr-title1 | 82 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0082.png) | 612 × 792 | 0 | 6 | 0.120754 | 775 | 522 | ---- | 4166 | 59 | 0 | n/a (no expected text) | 17.958 |  |
| govinfo-cfr-title1 | 83 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0083.png) | 612 × 792 | 0 | 6 | 0.116936 | 723 | 523 | ---- | 4065 | 61 | 0 | n/a (no expected text) | 42.34 |  |
| govinfo-cfr-title1 | 84 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0084.png) | 612 × 792 | 0 | 6 | 0.120960 | 767 | 523 | ---- | 4204 | 66 | 0 | n/a (no expected text) | 12.466 |  |
| govinfo-cfr-title1 | 85 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0085.png) | 612 × 792 | 0 | 6 | 0.129230 | 794 | 523 | ---- | 4615 | 56 | 0 | n/a (no expected text) | 32.118 |  |
| govinfo-cfr-title1 | 86 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0086.png) | 612 × 792 | 0 | 6 | 0.126875 | 674 | 524 | ---- | 4449 | 58 | 0 | n/a (no expected text) | 11.787 |  |
| govinfo-cfr-title1 | 87 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0087.png) | 612 × 792 | 0 | 6 | 0.128323 | 787 | 523 | ---- | 4475 | 57 | 0 | n/a (no expected text) | 12.941 |  |
| govinfo-cfr-title1 | 88 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0088.png) | 612 × 792 | 0 | 6 | 0.129054 | 675 | 523 | ---- | 4487 | 53 | 0 | n/a (no expected text) | 12.868 |  |
| govinfo-cfr-title1 | 89 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0089.png) | 612 × 792 | 0 | 6 | 0.112321 | 764 | 523 | ---- | 3835 | 68 | 0 | n/a (no expected text) | 12.364 |  |
| govinfo-cfr-title1 | 90 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0090.png) | 612 × 792 | 0 | 6 | 0.120918 | 788 | 522 | ---- | 4184 | 58 | 0 | n/a (no expected text) | 12.47 |  |
| govinfo-cfr-title1 | 91 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0091.png) | 612 × 792 | 0 | 6 | 0.115403 | 753 | 522 | ---- | 3990 | 66 | 0 | n/a (no expected text) | 48.542 |  |
| govinfo-cfr-title1 | 92 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0092.png) | 612 × 792 | 0 | 6 | 0.117989 | 764 | 523 | ---- | 4025 | 65 | 0 | n/a (no expected text) | 12.2 |  |
| govinfo-cfr-title1 | 93 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0093.png) | 612 × 792 | 0 | 6 | 0.126071 | 783 | 523 | ---- | 4346 | 62 | 0 | n/a (no expected text) | 30.137 |  |
| govinfo-cfr-title1 | 94 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0094.png) | 612 × 792 | 0 | 6 | 0.122913 | 702 | 522 | ---- | 4202 | 64 | 0 | n/a (no expected text) | 43.352 |  |
| govinfo-cfr-title1 | 95 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0095.png) | 612 × 792 | 0 | 6 | 0.110825 | 767 | 523 | ---- | 3778 | 70 | 0 | n/a (no expected text) | 19.632 |  |
| govinfo-cfr-title1 | 96 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0096.png) | 612 × 792 | 0 | 6 | 0.124161 | 781 | 523 | ---- | 4290 | 61 | 0 | n/a (no expected text) | 13.731 |  |
| govinfo-cfr-title1 | 97 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0097.png) | 612 × 792 | 0 | 6 | 0.116760 | 721 | 522 | ---- | 4023 | 66 | 0 | n/a (no expected text) | 22.429 |  |
| govinfo-cfr-title1 | 98 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0098.png) | 612 × 792 | 0 | 6 | 0.119707 | 769 | 523 | ---- | 4072 | 64 | 0 | n/a (no expected text) | 17.625 |  |
| govinfo-cfr-title1 | 99 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0099.png) | 612 × 792 | 0 | 6 | 0.125895 | 759 | 523 | ---- | 4332 | 61 | 0 | n/a (no expected text) | 13.888 |  |
| govinfo-cfr-title1 | 100 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0100.png) | 612 × 792 | 0 | 6 | 0.121220 | 700 | 522 | ---- | 4176 | 62 | 0 | n/a (no expected text) | 14.118 |  |
| govinfo-cfr-title1 | 101 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0101.png) | 612 × 792 | 0 | 6 | 0.086966 | 574 | 524 | ---- | 2972 | 66 | 0 | n/a (no expected text) | 9.676 |  |
| govinfo-cfr-title1 | 102 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0102.png) | 612 × 792 | 0 | 6 | 0.015936 | 149 | 523 | ---- | 400 | 46 | 0 | n/a (no expected text) | 69.985 |  |
| govinfo-cfr-title1 | 103 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0103.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 1.182 |  |
| govinfo-cfr-title1 | 104 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0104.png) | 612 × 792 | 0 | 6 | 0.093925 | 730 | 523 | ---- | 3275 | 69 | 0 | n/a (no expected text) | 14.652 |  |
| govinfo-cfr-title1 | 105 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0105.png) | 612 × 792 | 0 | 6 | 0.124636 | 685 | 522 | ---- | 4224 | 67 | 0 | n/a (no expected text) | 18.671 |  |
| govinfo-cfr-title1 | 106 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0106.png) | 612 × 792 | 0 | 6 | 0.123427 | 743 | 523 | ---- | 4172 | 66 | 0 | n/a (no expected text) | 13.177 |  |
| govinfo-cfr-title1 | 107 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0107.png) | 612 × 792 | 0 | 6 | 0.123679 | 764 | 523 | ---- | 4184 | 67 | 0 | n/a (no expected text) | 40.248 |  |
| govinfo-cfr-title1 | 108 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0108.png) | 612 × 792 | 0 | 6 | 0.118833 | 704 | 523 | ---- | 4028 | 66 | 0 | n/a (no expected text) | 12.674 |  |
| govinfo-cfr-title1 | 109 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0109.png) | 612 × 792 | 0 | 6 | 0.118581 | 784 | 524 | ---- | 4012 | 64 | 0 | n/a (no expected text) | 12.041 |  |
| govinfo-cfr-title1 | 110 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0110.png) | 612 × 792 | 0 | 6 | 0.124539 | 786 | 523 | ---- | 4135 | 59 | 0 | n/a (no expected text) | 22.122 |  |
| govinfo-cfr-title1 | 111 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0111.png) | 612 × 792 | 0 | 6 | 0.127423 | 700 | 524 | ---- | 4287 | 62 | 0 | n/a (no expected text) | 11.731 |  |
| govinfo-cfr-title1 | 112 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0112.png) | 612 × 792 | 0 | 6 | 0.122261 | 741 | 524 | ---- | 4087 | 61 | 0 | n/a (no expected text) | 12.228 |  |
| govinfo-cfr-title1 | 113 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0113.png) | 612 × 792 | 0 | 6 | 0.117977 | 710 | 524 | ---- | 4082 | 63 | 0 | n/a (no expected text) | 15.146 |  |
| govinfo-cfr-title1 | 114 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0114.png) | 612 × 792 | 0 | 6 | 0.115633 | 763 | 524 | ---- | 3935 | 65 | 0 | n/a (no expected text) | 13.55 |  |
| govinfo-cfr-title1 | 115 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0115.png) | 612 × 792 | 0 | 6 | 0.119736 | 775 | 524 | ---- | 4066 | 64 | 0 | n/a (no expected text) | 14.611 |  |
| govinfo-cfr-title1 | 116 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0116.png) | 612 × 792 | 0 | 6 | 0.118789 | 740 | 524 | ---- | 3981 | 62 | 0 | n/a (no expected text) | 37.236 |  |
| govinfo-cfr-title1 | 117 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0117.png) | 612 × 792 | 0 | 6 | 0.120321 | 680 | 523 | ---- | 4140 | 66 | 0 | n/a (no expected text) | 16.152 |  |
| govinfo-cfr-title1 | 118 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0118.png) | 612 × 792 | 0 | 6 | 0.121351 | 763 | 524 | ---- | 4151 | 68 | 0 | n/a (no expected text) | 14.156 |  |
| govinfo-cfr-title1 | 119 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0119.png) | 612 × 792 | 0 | 6 | 0.119105 | 705 | 524 | ---- | 4062 | 62 | 0 | n/a (no expected text) | 30.535 |  |
| govinfo-cfr-title1 | 120 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0120.png) | 612 × 792 | 0 | 6 | 0.111302 | 754 | 524 | ---- | 3781 | 67 | 0 | n/a (no expected text) | 22.958 |  |
| govinfo-cfr-title1 | 121 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0121.png) | 612 × 792 | 0 | 6 | 0.126496 | 674 | 524 | ---- | 4330 | 59 | 0 | n/a (no expected text) | 29.335 |  |
| govinfo-cfr-title1 | 122 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0122.png) | 612 × 792 | 0 | 6 | 0.128151 | 675 | 524 | ---- | 4387 | 57 | 0 | n/a (no expected text) | 14.173 |  |
| govinfo-cfr-title1 | 123 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0123.png) | 612 × 792 | 0 | 6 | 0.114298 | 696 | 524 | ---- | 3870 | 65 | 0 | n/a (no expected text) | 12.062 |  |
| govinfo-cfr-title1 | 124 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0124.png) | 612 × 792 | 0 | 6 | 0.123915 | 756 | 524 | ---- | 4219 | 59 | 0 | n/a (no expected text) | 13.516 |  |
| govinfo-cfr-title1 | 125 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0125.png) | 612 × 792 | 0 | 6 | 0.123555 | 738 | 524 | ---- | 4226 | 61 | 0 | n/a (no expected text) | 122.345 |  |
| govinfo-cfr-title1 | 126 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0126.png) | 612 × 792 | 0 | 6 | 0.125619 | 784 | 524 | ---- | 4247 | 56 | 0 | n/a (no expected text) | 11.292 |  |
| govinfo-cfr-title1 | 127 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0127.png) | 612 × 792 | 0 | 6 | 0.116847 | 771 | 524 | ---- | 4027 | 61 | 0 | n/a (no expected text) | 12.401 |  |
| govinfo-cfr-title1 | 128 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0128.png) | 612 × 792 | 0 | 6 | 0.126928 | 691 | 524 | ---- | 4357 | 70 | 0 | n/a (no expected text) | 12.142 |  |
| govinfo-cfr-title1 | 129 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0129.png) | 612 × 792 | 0 | 6 | 0.125819 | 675 | 524 | ---- | 4377 | 64 | 0 | n/a (no expected text) | 11.65 |  |
| govinfo-cfr-title1 | 130 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0130.png) | 612 × 792 | 0 | 6 | 0.124187 | 724 | 524 | ---- | 4234 | 54 | 0 | n/a (no expected text) | 56.716 |  |
| govinfo-cfr-title1 | 131 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0131.png) | 612 × 792 | 0 | 6 | 0.120757 | 749 | 524 | ---- | 4117 | 69 | 0 | n/a (no expected text) | 14.637 |  |
| govinfo-cfr-title1 | 132 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0132.png) | 612 × 792 | 0 | 6 | 0.120901 | 765 | 524 | ---- | 4274 | 64 | 0 | n/a (no expected text) | 58.463 |  |
| govinfo-cfr-title1 | 133 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0133.png) | 612 × 792 | 0 | 6 | 0.121175 | 780 | 525 | ---- | 4151 | 64 | 0 | n/a (no expected text) | 11.741 |  |
| govinfo-cfr-title1 | 134 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0134.png) | 612 × 792 | 0 | 6 | 0.119861 | 788 | 524 | ---- | 4055 | 61 | 0 | n/a (no expected text) | 12.164 |  |
| govinfo-cfr-title1 | 135 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0135.png) | 612 × 792 | 0 | 6 | 0.113778 | 789 | 524 | ---- | 3911 | 64 | 0 | n/a (no expected text) | 11.2 |  |
| govinfo-cfr-title1 | 136 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0136.png) | 612 × 792 | 0 | 6 | 0.121125 | 785 | 524 | ---- | 4086 | 62 | 0 | n/a (no expected text) | 25.483 |  |
| govinfo-cfr-title1 | 137 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0137.png) | 612 × 792 | 0 | 6 | 0.120546 | 709 | 524 | ---- | 4166 | 65 | 0 | n/a (no expected text) | 41.002 |  |
| govinfo-cfr-title1 | 138 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0138.png) | 612 × 792 | 0 | 6 | 0.126333 | 783 | 524 | ---- | 4341 | 58 | 0 | n/a (no expected text) | 19.074 |  |
| govinfo-cfr-title1 | 139 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0139.png) | 612 × 792 | 0 | 6 | 0.122234 | 782 | 524 | ---- | 4243 | 59 | 0 | n/a (no expected text) | 12.643 |  |
| govinfo-cfr-title1 | 140 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0140.png) | 612 × 792 | 0 | 6 | 0.122808 | 773 | 524 | ---- | 4219 | 58 | 0 | n/a (no expected text) | 27.007 |  |
| govinfo-cfr-title1 | 141 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0141.png) | 612 × 792 | 0 | 6 | 0.069913 | 481 | 524 | ---- | 2435 | 63 | 0 | n/a (no expected text) | 16.353 |  |
| govinfo-cfr-title1 | 142 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0142.png) | 612 × 792 | 0 | 6 | 0.014104 | 110 | 523 | ---- | 403 | 38 | 0 | n/a (no expected text) | 3.273 |  |
| govinfo-cfr-title1 | 143 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0143.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 3.445 |  |
| govinfo-cfr-title1 | 144 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0144.png) | 612 × 792 | 0 | 6 | 0.057811 | 441 | 453 | ---- | 1771 | 57 | 0 | n/a (no expected text) | 7.921 |  |
| govinfo-cfr-title1 | 145 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0145.png) | 612 × 792 | 0 | 6 | 0.067593 | 481 | 476 | ---- | 2077 | 62 | 0 | n/a (no expected text) | 7.141 |  |
| govinfo-cfr-title1 | 146 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0146.png) | 612 × 792 | 0 | 6 | 0.077428 | 529 | 476 | ---- | 2385 | 60 | 0 | n/a (no expected text) | 8.649 |  |
| govinfo-cfr-title1 | 147 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0147.png) | 612 × 792 | 0 | 6 | 0.068612 | 537 | 482 | ---- | 2133 | 60 | 0 | n/a (no expected text) | 8.501 |  |
| govinfo-cfr-title1 | 148 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0148.png) | 612 × 792 | 0 | 6 | 0.068708 | 574 | 474 | ---- | 2184 | 64 | 0 | n/a (no expected text) | 73.065 |  |
| govinfo-cfr-title1 | 149 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0149.png) | 612 × 792 | 0 | 6 | 0.055582 | 459 | 453 | ---- | 1707 | 63 | 0 | n/a (no expected text) | 7.094 |  |
| govinfo-cfr-title1 | 150 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0150.png) | 612 × 792 | 0 | 6 | 0.063329 | 504 | 453 | ---- | 1951 | 62 | 0 | n/a (no expected text) | 38.641 |  |
| govinfo-cfr-title1 | 151 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0151.png) | 612 × 792 | 0 | 6 | 0.063729 | 479 | 470 | ---- | 1906 | 63 | 0 | n/a (no expected text) | 24.572 |  |
| govinfo-cfr-title1 | 152 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0152.png) | 612 × 792 | 0 | 6 | 0.065219 | 518 | 448 | ---- | 2067 | 63 | 0 | n/a (no expected text) | 7.686 |  |
| govinfo-cfr-title1 | 153 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0153.png) | 612 × 792 | 0 | 6 | 0.076949 | 563 | 445 | ---- | 2393 | 63 | 0 | n/a (no expected text) | 8.238 |  |
| govinfo-cfr-title1 | 154 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0154.png) | 612 × 792 | 0 | 6 | 0.059518 | 496 | 469 | ---- | 1854 | 60 | 0 | n/a (no expected text) | 6.66 |  |
| govinfo-cfr-title1 | 155 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0155.png) | 612 × 792 | 0 | 6 | 0.061481 | 502 | 465 | ---- | 1901 | 64 | 0 | n/a (no expected text) | 8.863 |  |
| govinfo-cfr-title1 | 156 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0156.png) | 612 × 792 | 0 | 6 | 0.065299 | 499 | 478 | ---- | 2053 | 61 | 0 | n/a (no expected text) | 18.181 |  |
| govinfo-cfr-title1 | 157 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0157.png) | 612 × 792 | 0 | 6 | 0.064974 | 505 | 457 | ---- | 2044 | 62 | 0 | n/a (no expected text) | 8.974 |  |
| govinfo-cfr-title1 | 158 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0158.png) | 612 × 792 | 0 | 6 | 0.063253 | 473 | 481 | ---- | 1922 | 68 | 0 | n/a (no expected text) | 23.421 |  |
| govinfo-cfr-title1 | 159 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0159.png) | 612 × 792 | 0 | 6 | 0.057270 | 482 | 502 | ---- | 1753 | 66 | 0 | n/a (no expected text) | 7.209 |  |
| govinfo-cfr-title1 | 160 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0160.png) | 612 × 792 | 0 | 6 | 0.063843 | 520 | 453 | ---- | 2030 | 60 | 0 | n/a (no expected text) | 9.921 |  |
| govinfo-cfr-title1 | 161 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0161.png) | 612 × 792 | 0 | 6 | 0.070160 | 534 | 459 | ---- | 2194 | 59 | 0 | n/a (no expected text) | 7.526 |  |
| govinfo-cfr-title1 | 162 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0162.png) | 612 × 792 | 0 | 6 | 0.066071 | 523 | 483 | ---- | 2053 | 63 | 0 | n/a (no expected text) | 27.794 |  |
| govinfo-cfr-title1 | 163 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0163.png) | 612 × 792 | 0 | 6 | 0.016326 | 133 | 442 | ---- | 493 | 49 | 0 | n/a (no expected text) | 38.297 |  |
| govinfo-cfr-title1 | 164 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0164.png) | 612 × 792 | 0 | 6 | 0.064074 | 590 | 518 | ---- | 2519 | 64 | 0 | n/a (no expected text) | 8.905 |  |
| govinfo-cfr-title1 | 165 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0165.png) | 612 × 792 | 0 | 6 | 0.072400 | 697 | 477 | ---- | 2970 | 64 | 0 | n/a (no expected text) | 25.962 |  |
| govinfo-cfr-title1 | 166 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0166.png) | 612 × 792 | 0 | 6 | 0.074007 | 698 | 471 | ---- | 3005 | 59 | 0 | n/a (no expected text) | 9.292 |  |
| govinfo-cfr-title1 | 167 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0167.png) | 612 × 792 | 0 | 6 | 0.075006 | 700 | 460 | ---- | 3009 | 60 | 0 | n/a (no expected text) | 9.16 |  |
| govinfo-cfr-title1 | 168 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0168.png) | 612 × 792 | 0 | 6 | 0.073581 | 698 | 469 | ---- | 2983 | 64 | 0 | n/a (no expected text) | 9.115 |  |
| govinfo-cfr-title1 | 169 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0169.png) | 612 × 792 | 0 | 6 | 0.075427 | 697 | 467 | ---- | 3016 | 63 | 0 | n/a (no expected text) | 11.706 |  |
| govinfo-cfr-title1 | 170 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0170.png) | 612 × 792 | 0 | 6 | 0.079053 | 705 | 464 | ---- | 3176 | 65 | 0 | n/a (no expected text) | 17.595 |  |
| govinfo-cfr-title1 | 171 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0171.png) | 612 × 792 | 0 | 6 | 0.077150 | 699 | 469 | ---- | 3076 | 61 | 0 | n/a (no expected text) | 9.584 |  |
| govinfo-cfr-title1 | 172 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0172.png) | 612 × 792 | 0 | 6 | 0.062548 | 590 | 475 | ---- | 2544 | 64 | 0 | n/a (no expected text) | 7.945 |  |
| govinfo-cfr-title1 | 173 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0173.png) | 612 × 792 | 0 | 6 | 0.000000 | 0 | 0 | ---- | 0 | 0 | 0 | n/a (no expected text) | 67.828 |  |
| govinfo-cfr-title1 | 174 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0174.png) | 612 × 792 | 0 | 6 | 0.073105 | 614 | 524 | ---- | 3069 | 59 | 0 | n/a (no expected text) | 10.134 |  |
| govinfo-cfr-title1 | 175 | [PNG](pdf-corpus-review/govinfo-cfr-title1/page-0175.png) | 612 × 792 | 0 | 6 | 0.009880 | 115 | 505 | ---- | 347 | 40 | 0 | n/a (no expected text) | 2.405 |  |
| sec-edgar-annual-report | 1 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0001.png) | 612 × 792 | 0 | 6 | 0.981556 | 1188 | 918 | TRBL | 152 | 26 | 0 | n/a (no expected text) | 168.638 |  |
| sec-edgar-annual-report | 2 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0002.png) | 792 × 612 | 90 | 1 | 0.264571 | 918 | 770 | T-B- | 5151 | 105 | 0 | n/a (no expected text) | 41.232 |  |
| sec-edgar-annual-report | 3 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0003.png) | 792 × 612 | 90 | 1 | 0.477108 | 918 | 770 | T-B- | 6061 | 120 | 0 | n/a (no expected text) | 67.523 |  |
| sec-edgar-annual-report | 4 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0004.png) | 792 × 612 | 90 | 1 | 0.288234 | 918 | 743 | T-B- | 3724 | 98 | 0 | n/a (no expected text) | 73.405 |  |
| sec-edgar-annual-report | 5 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0005.png) | 792 × 612 | 90 | 1 | 0.254051 | 918 | 706 | T-B- | 4976 | 120 | 0 | n/a (no expected text) | 40.404 |  |
| sec-edgar-annual-report | 6 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0006.png) | 792 × 612 | 90 | 1 | 0.457022 | 847 | 770 | T-B- | 4458 | 121 | 0 | n/a (no expected text) | 14.678 |  |
| sec-edgar-annual-report | 7 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0007.png) | 792 × 612 | 90 | 1 | 0.077623 | 780 | 543 | T-B- | 4674 | 78 | 0 | n/a (no expected text) | 9.072 |  |
| sec-edgar-annual-report | 8 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0008.png) | 792 × 612 | 90 | 1 | 0.086609 | 744 | 575 | T-B- | 6496 | 75 | 0 | n/a (no expected text) | 9.519 |  |
| sec-edgar-annual-report | 9 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0009.png) | 792 × 612 | 90 | 1 | 0.150728 | 780 | 612 | T-B- | 10965 | 70 | 0 | n/a (no expected text) | 16.97 |  |
| sec-edgar-annual-report | 10 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0010.png) | 792 × 612 | 90 | 1 | 0.145761 | 779 | 610 | T-B- | 10690 | 71 | 0 | n/a (no expected text) | 12.332 |  |
| sec-edgar-annual-report | 11 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0011.png) | 792 × 612 | 90 | 1 | 0.138727 | 777 | 587 | T-B- | 9373 | 67 | 0 | n/a (no expected text) | 11.585 |  |
| sec-edgar-annual-report | 12 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0012.png) | 792 × 612 | 90 | 1 | 0.094669 | 778 | 589 | T-B- | 5805 | 72 | 0 | n/a (no expected text) | 8.709 |  |
| sec-edgar-annual-report | 13 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0013.png) | 792 × 612 | 90 | 1 | 0.140347 | 778 | 621 | T-B- | 9646 | 70 | 0 | n/a (no expected text) | 23.806 |  |
| sec-edgar-annual-report | 14 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0014.png) | 792 × 612 | 90 | 1 | 0.128805 | 777 | 587 | T-B- | 9071 | 71 | 0 | n/a (no expected text) | 10.615 |  |
| sec-edgar-annual-report | 15 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0015.png) | 792 × 612 | 90 | 1 | 0.117907 | 778 | 521 | T-B- | 7891 | 71 | 0 | n/a (no expected text) | 9.411 |  |
| sec-edgar-annual-report | 16 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0016.png) | 792 × 612 | 90 | 1 | 0.116982 | 779 | 607 | T-B- | 7597 | 67 | 0 | n/a (no expected text) | 8.804 |  |
| sec-edgar-annual-report | 17 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0017.png) | 792 × 612 | 90 | 1 | 0.083404 | 777 | 488 | T-B- | 4285 | 69 | 0 | n/a (no expected text) | 44.076 |  |
| sec-edgar-annual-report | 18 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0018.png) | 792 × 612 | 90 | 1 | 0.129736 | 777 | 576 | T-B- | 8398 | 66 | 0 | n/a (no expected text) | 11.086 |  |
| sec-edgar-annual-report | 19 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0019.png) | 792 × 612 | 90 | 1 | 0.075372 | 776 | 516 | T-B- | 4537 | 71 | 0 | n/a (no expected text) | 7.477 |  |
| sec-edgar-annual-report | 20 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0020.png) | 792 × 612 | 90 | 1 | 0.077081 | 778 | 612 | T-B- | 4335 | 68 | 0 | n/a (no expected text) | 8.179 |  |
| sec-edgar-annual-report | 21 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0021.png) | 792 × 612 | 90 | 1 | 0.088740 | 779 | 574 | T-B- | 6443 | 74 | 0 | n/a (no expected text) | 9.266 |  |
| sec-edgar-annual-report | 22 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0022.png) | 792 × 612 | 90 | 1 | 0.158185 | 778 | 647 | T-B- | 11117 | 66 | 0 | n/a (no expected text) | 14.076 |  |
| sec-edgar-annual-report | 23 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0023.png) | 792 × 612 | 90 | 1 | 0.141414 | 777 | 608 | T-B- | 9526 | 73 | 0 | n/a (no expected text) | 51.294 |  |
| sec-edgar-annual-report | 24 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0024.png) | 792 × 612 | 90 | 1 | 0.090258 | 778 | 581 | T-B- | 5531 | 70 | 0 | n/a (no expected text) | 9.088 |  |
| sec-edgar-annual-report | 25 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0025.png) | 792 × 612 | 90 | 1 | 0.103773 | 779 | 659 | T-B- | 6809 | 73 | 0 | n/a (no expected text) | 9.807 |  |
| sec-edgar-annual-report | 26 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0026.png) | 792 × 612 | 90 | 1 | 0.083824 | 778 | 617 | T-B- | 5710 | 73 | 0 | n/a (no expected text) | 18.793 |  |
| sec-edgar-annual-report | 27 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0027.png) | 792 × 612 | 90 | 1 | 0.079731 | 776 | 571 | T-B- | 5059 | 69 | 0 | n/a (no expected text) | 9.487 |  |
| sec-edgar-annual-report | 28 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0028.png) | 792 × 612 | 90 | 1 | 0.145670 | 777 | 641 | T-B- | 10171 | 70 | 0 | n/a (no expected text) | 41.634 |  |
| sec-edgar-annual-report | 29 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0029.png) | 792 × 612 | 90 | 1 | 0.134353 | 778 | 643 | T-B- | 8281 | 74 | 0 | n/a (no expected text) | 12.643 |  |
| sec-edgar-annual-report | 30 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0030.png) | 792 × 612 | 90 | 1 | 0.073018 | 775 | 506 | T-B- | 4427 | 67 | 0 | n/a (no expected text) | 7.132 |  |
| sec-edgar-annual-report | 31 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0031.png) | 792 × 612 | 90 | 1 | 0.079390 | 773 | 504 | T-B- | 4572 | 69 | 0 | n/a (no expected text) | 14.57 |  |
| sec-edgar-annual-report | 32 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0032.png) | 792 × 612 | 90 | 1 | 0.093062 | 779 | 645 | T-B- | 5707 | 71 | 0 | n/a (no expected text) | 11.773 |  |
| sec-edgar-annual-report | 33 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0033.png) | 792 × 612 | 90 | 1 | 0.136952 | 777 | 642 | T-B- | 9417 | 70 | 0 | n/a (no expected text) | 27.226 |  |
| sec-edgar-annual-report | 34 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0034.png) | 792 × 612 | 90 | 1 | 0.072151 | 773 | 585 | T-B- | 3781 | 63 | 0 | n/a (no expected text) | 31.012 |  |
| sec-edgar-annual-report | 35 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0035.png) | 792 × 612 | 90 | 1 | 0.085883 | 776 | 565 | T-B- | 5059 | 69 | 0 | n/a (no expected text) | 10.164 |  |
| sec-edgar-annual-report | 36 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0036.png) | 792 × 612 | 90 | 1 | 0.078234 | 771 | 627 | T-B- | 4644 | 72 | 0 | n/a (no expected text) | 8.386 |  |
| sec-edgar-annual-report | 37 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0037.png) | 792 × 612 | 90 | 1 | 0.105093 | 771 | 641 | T-B- | 7179 | 72 | 0 | n/a (no expected text) | 11.203 |  |
| sec-edgar-annual-report | 38 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0038.png) | 792 × 612 | 90 | 1 | 0.113772 | 777 | 617 | T-B- | 7923 | 70 | 0 | n/a (no expected text) | 11.701 |  |
| sec-edgar-annual-report | 39 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0039.png) | 792 × 612 | 90 | 1 | 0.062775 | 773 | 394 | T-B- | 3223 | 69 | 0 | n/a (no expected text) | 6.98 |  |
| sec-edgar-annual-report | 40 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0040.png) | 792 × 612 | 90 | 1 | 0.103480 | 718 | 627 | T-B- | 6579 | 66 | 0 | n/a (no expected text) | 9.977 |  |
| sec-edgar-annual-report | 41 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0041.png) | 792 × 612 | 90 | 1 | 0.053547 | 718 | 319 | T-B- | 2529 | 60 | 0 | n/a (no expected text) | 5.033 |  |
| sec-edgar-annual-report | 42 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0042.png) | 792 × 612 | 90 | 1 | 0.080970 | 742 | 612 | T-B- | 5901 | 72 | 0 | n/a (no expected text) | 8.823 |  |
| sec-edgar-annual-report | 43 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0043.png) | 792 × 612 | 90 | 1 | 0.116551 | 777 | 565 | T-B- | 8072 | 64 | 0 | n/a (no expected text) | 11.709 |  |
| sec-edgar-annual-report | 44 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0044.png) | 792 × 612 | 90 | 1 | 0.079401 | 778 | 463 | T-B- | 4300 | 71 | 0 | n/a (no expected text) | 7.146 |  |
| sec-edgar-annual-report | 45 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0045.png) | 792 × 612 | 90 | 1 | 0.039046 | 748 | 387 | T-B- | 1864 | 65 | 0 | n/a (no expected text) | 3.7 |  |
| sec-edgar-annual-report | 46 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0046.png) | 792 × 612 | 90 | 1 | 0.099277 | 771 | 450 | T-B- | 6791 | 65 | 0 | n/a (no expected text) | 9.26 |  |
| sec-edgar-annual-report | 47 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0047.png) | 792 × 612 | 90 | 1 | 0.093141 | 756 | 604 | T-B- | 6446 | 71 | 0 | n/a (no expected text) | 8.984 |  |
| sec-edgar-annual-report | 48 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0048.png) | 792 × 612 | 90 | 1 | 0.123493 | 796 | 624 | T-B- | 6908 | 66 | 0 | n/a (no expected text) | 15.095 |  |
| sec-edgar-annual-report | 49 | [PNG](pdf-corpus-review/sec-edgar-annual-report/page-0049.png) | 612 × 792 | 0 | 6 | 0.986775 | 1188 | 918 | TRBL | 255 | 36 | 0 | n/a (no expected text) | 32.225 |  |
| irs-form-1040-2024 | 1 | [PNG](pdf-corpus-review/irs-form-1040-2024/page-0001.png) | 612 × 792 | 0 | 6 | 0.162255 | 1005 | 823 | ---- | 4953 | 73 | 0 | n/a (no expected text) | 71.206 |  |
| irs-form-1040-2024 | 2 | [PNG](pdf-corpus-review/irs-form-1040-2024/page-0002.png) | 612 × 792 | 0 | 6 | 0.119592 | 834 | 823 | ---- | 3588 | 64 | 0 | n/a (no expected text) | 44.878 |  |
| worldbank-gep-2025-ch3 | 1 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 2 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 3 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 4 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 5 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 6 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 7 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 8 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 9 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 10 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 11 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 12 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 13 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 14 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 15 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 16 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 17 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 18 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 19 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 20 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 21 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 22 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 23 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 24 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 25 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 26 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 27 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 28 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 29 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 30 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 31 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 32 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 33 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 34 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 35 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 36 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 37 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 38 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 39 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 40 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 41 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 42 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 43 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 44 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 45 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 46 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 47 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 48 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 49 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 50 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 51 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 52 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 53 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 54 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 55 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 56 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 57 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 58 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 59 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 60 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 61 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 62 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 63 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| worldbank-gep-2025-ch3 | 64 | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | OpenFailed: UnsupportedStreamSyntax: referenced indirect object 668 0 is missing |
| un-wpp-2024 | 1 | [PNG](pdf-corpus-review/un-wpp-2024/page-0001.png) | 612 × 792 | 0 | 6 | 0.923524 | 1188 | 918 | TRBL | 79 | 24 | 0 | n/a (no expected text) | 424.86 |  |
| un-wpp-2024 | 2 | [PNG](pdf-corpus-review/un-wpp-2024/page-0002.png) | 612 × 792 | 0 | 6 | 0.034504 | 619 | 616 | ---- | 84 | 24 | 0 | n/a (no expected text) | 6.666 |  |
| un-wpp-2024 | 3 | [PNG](pdf-corpus-review/un-wpp-2024/page-0003.png) | 612 × 792 | 0 | 6 | 0.125941 | 783 | 705 | ---- | 3179 | 68 | 0 | n/a (no expected text) | 21.748 |  |
| un-wpp-2024 | 4 | [PNG](pdf-corpus-review/un-wpp-2024/page-0004.png) | 612 × 792 | 0 | 6 | 0.028785 | 648 | 690 | ---- | 200 | 38 | 0 | n/a (no expected text) | 84.125 |  |
| un-wpp-2024 | 5 | [PNG](pdf-corpus-review/un-wpp-2024/page-0005.png) | 612 × 792 | 0 | 6 | 0.081662 | 639 | 701 | ---- | 1954 | 63 | 0 | n/a (no expected text) | 25.911 |  |
| un-wpp-2024 | 6 | [PNG](pdf-corpus-review/un-wpp-2024/page-0006.png) | 612 × 792 | 0 | 6 | 0.038013 | 613 | 701 | ---- | 763 | 47 | 0 | n/a (no expected text) | 32.481 |  |
| un-wpp-2024 | 7 | [PNG](pdf-corpus-review/un-wpp-2024/page-0007.png) | 612 × 792 | 0 | 6 | 0.107473 | 730 | 702 | ---- | 2838 | 64 | 0 | n/a (no expected text) | 34.567 |  |
| un-wpp-2024 | 8 | [PNG](pdf-corpus-review/un-wpp-2024/page-0008.png) | 612 × 792 | 0 | 6 | 0.049684 | 623 | 697 | ---- | 1115 | 52 | 0 | n/a (no expected text) | 12.741 |  |
| un-wpp-2024 | 9 | [PNG](pdf-corpus-review/un-wpp-2024/page-0009.png) | 612 × 792 | 0 | 6 | 0.008803 | 519 | 524 | ---- | 24 | 12 | 0 | n/a (no expected text) | 3.176 |  |
| un-wpp-2024 | 10 | [PNG](pdf-corpus-review/un-wpp-2024/page-0010.png) | 612 × 792 | 0 | 6 | 0.123803 | 823 | 701 | ---- | 3288 | 68 | 0 | n/a (no expected text) | 34.866 |  |
| un-wpp-2024 | 11 | [PNG](pdf-corpus-review/un-wpp-2024/page-0011.png) | 612 × 792 | 0 | 6 | 0.126856 | 813 | 702 | ---- | 3489 | 65 | 0 | n/a (no expected text) | 24.296 |  |
| un-wpp-2024 | 12 | [PNG](pdf-corpus-review/un-wpp-2024/page-0012.png) | 612 × 792 | 0 | 6 | 0.137701 | 865 | 706 | ---- | 3704 | 61 | 0 | n/a (no expected text) | 25.106 |  |
| un-wpp-2024 | 13 | [PNG](pdf-corpus-review/un-wpp-2024/page-0013.png) | 612 × 792 | 0 | 6 | 0.133274 | 838 | 702 | ---- | 3555 | 57 | 0 | n/a (no expected text) | 25.634 |  |
| un-wpp-2024 | 14 | [PNG](pdf-corpus-review/un-wpp-2024/page-0014.png) | 612 × 792 | 0 | 6 | 0.121716 | 758 | 706 | ---- | 3207 | 53 | 0 | n/a (no expected text) | 22.818 |  |
| un-wpp-2024 | 15 | [PNG](pdf-corpus-review/un-wpp-2024/page-0015.png) | 612 × 792 | 0 | 6 | 0.138077 | 802 | 703 | ---- | 3702 | 58 | 0 | n/a (no expected text) | 24.619 |  |
| un-wpp-2024 | 16 | [PNG](pdf-corpus-review/un-wpp-2024/page-0016.png) | 612 × 792 | 0 | 6 | 0.129999 | 767 | 703 | ---- | 3504 | 60 | 0 | n/a (no expected text) | 80.485 |  |
| un-wpp-2024 | 17 | [PNG](pdf-corpus-review/un-wpp-2024/page-0017.png) | 612 × 792 | 0 | 6 | 0.106335 | 809 | 703 | ---- | 2349 | 61 | 0 | n/a (no expected text) | 53.27 |  |
| un-wpp-2024 | 18 | [PNG](pdf-corpus-review/un-wpp-2024/page-0018.png) | 612 × 792 | 0 | 6 | 0.142603 | 814 | 709 | ---- | 4288 | 59 | 0 | n/a (no expected text) | 32.988 |  |
| un-wpp-2024 | 19 | [PNG](pdf-corpus-review/un-wpp-2024/page-0019.png) | 612 × 792 | 0 | 6 | 0.091764 | 825 | 711 | ---- | 2097 | 56 | 0 | n/a (no expected text) | 41.655 |  |
| un-wpp-2024 | 20 | [PNG](pdf-corpus-review/un-wpp-2024/page-0020.png) | 612 × 792 | 0 | 6 | 0.099994 | 815 | 697 | ---- | 1828 | 62 | 0 | n/a (no expected text) | 99.182 |  |
| un-wpp-2024 | 21 | [PNG](pdf-corpus-review/un-wpp-2024/page-0021.png) | 612 × 792 | 0 | 6 | 0.073583 | 843 | 703 | ---- | 1162 | 53 | 0 | n/a (no expected text) | 50.368 |  |
| un-wpp-2024 | 22 | [PNG](pdf-corpus-review/un-wpp-2024/page-0022.png) | 612 × 792 | 0 | 6 | 0.147155 | 828 | 703 | ---- | 2630 | 58 | 0 | n/a (no expected text) | 111.828 |  |
| un-wpp-2024 | 23 | [PNG](pdf-corpus-review/un-wpp-2024/page-0023.png) | 612 × 792 | 0 | 6 | 0.123203 | 818 | 703 | ---- | 3025 | 63 | 0 | n/a (no expected text) | 32.947 |  |
| un-wpp-2024 | 24 | [PNG](pdf-corpus-review/un-wpp-2024/page-0024.png) | 612 × 792 | 0 | 6 | 0.100426 | 836 | 703 | ---- | 2648 | 61 | 0 | n/a (no expected text) | 145.128 |  |
| un-wpp-2024 | 25 | [PNG](pdf-corpus-review/un-wpp-2024/page-0025.png) | 612 × 792 | 0 | 6 | 0.142905 | 802 | 703 | ---- | 4004 | 61 | 0 | n/a (no expected text) | 51.718 |  |
| un-wpp-2024 | 26 | [PNG](pdf-corpus-review/un-wpp-2024/page-0026.png) | 612 × 792 | 0 | 6 | 0.060226 | 740 | 691 | ---- | 392 | 51 | 0 | n/a (no expected text) | 58.893 |  |
| un-wpp-2024 | 27 | [PNG](pdf-corpus-review/un-wpp-2024/page-0027.png) | 612 × 792 | 0 | 6 | 0.129554 | 818 | 703 | ---- | 1701 | 60 | 0 | n/a (no expected text) | 84.498 |  |
| un-wpp-2024 | 28 | [PNG](pdf-corpus-review/un-wpp-2024/page-0028.png) | 612 × 792 | 0 | 6 | 0.148510 | 766 | 701 | ---- | 1786 | 62 | 0 | n/a (no expected text) | 51.469 |  |
| un-wpp-2024 | 29 | [PNG](pdf-corpus-review/un-wpp-2024/page-0029.png) | 612 × 792 | 0 | 6 | 0.145692 | 880 | 705 | ---- | 1974 | 58 | 0 | n/a (no expected text) | 60.397 |  |
| un-wpp-2024 | 30 | [PNG](pdf-corpus-review/un-wpp-2024/page-0030.png) | 612 × 792 | 0 | 6 | 0.162677 | 862 | 707 | ---- | 2160 | 59 | 0 | n/a (no expected text) | 64.887 |  |
| un-wpp-2024 | 31 | [PNG](pdf-corpus-review/un-wpp-2024/page-0031.png) | 612 × 792 | 0 | 6 | 0.102056 | 713 | 703 | ---- | 2806 | 62 | 0 | n/a (no expected text) | 23.049 |  |
| un-wpp-2024 | 32 | [PNG](pdf-corpus-review/un-wpp-2024/page-0032.png) | 612 × 792 | 0 | 6 | 0.134312 | 991 | 703 | ---- | 2707 | 59 | 0 | n/a (no expected text) | 52.062 |  |
| un-wpp-2024 | 33 | [PNG](pdf-corpus-review/un-wpp-2024/page-0033.png) | 612 × 792 | 0 | 6 | 0.068656 | 673 | 703 | ---- | 1754 | 55 | 0 | n/a (no expected text) | 13.956 |  |
| un-wpp-2024 | 34 | [PNG](pdf-corpus-review/un-wpp-2024/page-0034.png) | 612 × 792 | 0 | 6 | 0.150754 | 921 | 715 | ---- | 3965 | 65 | 0 | n/a (no expected text) | 25.956 |  |
| un-wpp-2024 | 35 | [PNG](pdf-corpus-review/un-wpp-2024/page-0035.png) | 612 × 792 | 0 | 6 | 0.143563 | 814 | 703 | ---- | 3937 | 60 | 0 | n/a (no expected text) | 28.757 |  |
| un-wpp-2024 | 36 | [PNG](pdf-corpus-review/un-wpp-2024/page-0036.png) | 612 × 792 | 0 | 6 | 0.141995 | 903 | 706 | ---- | 3765 | 59 | 0 | n/a (no expected text) | 69.794 |  |
| un-wpp-2024 | 37 | [PNG](pdf-corpus-review/un-wpp-2024/page-0037.png) | 612 × 792 | 0 | 6 | 0.114736 | 703 | 703 | ---- | 3117 | 61 | 0 | n/a (no expected text) | 25.2 |  |
| un-wpp-2024 | 38 | [PNG](pdf-corpus-review/un-wpp-2024/page-0038.png) | 612 × 792 | 0 | 6 | 0.077086 | 747 | 702 | ---- | 727 | 49 | 0 | n/a (no expected text) | 42.77 |  |
| un-wpp-2024 | 39 | [PNG](pdf-corpus-review/un-wpp-2024/page-0039.png) | 612 × 792 | 0 | 6 | 0.097875 | 693 | 703 | ---- | 2493 | 59 | 0 | n/a (no expected text) | 20.911 |  |
| un-wpp-2024 | 40 | [PNG](pdf-corpus-review/un-wpp-2024/page-0040.png) | 612 × 792 | 0 | 6 | 0.142691 | 893 | 699 | ---- | 2097 | 60 | 0 | n/a (no expected text) | 63.431 |  |
| un-wpp-2024 | 41 | [PNG](pdf-corpus-review/un-wpp-2024/page-0041.png) | 612 × 792 | 0 | 6 | 0.171703 | 858 | 703 | ---- | 2438 | 56 | 0 | n/a (no expected text) | 56.189 |  |
| un-wpp-2024 | 42 | [PNG](pdf-corpus-review/un-wpp-2024/page-0042.png) | 612 × 792 | 0 | 6 | 0.105752 | 745 | 698 | ---- | 1224 | 56 | 0 | n/a (no expected text) | 53.18 |  |
| un-wpp-2024 | 43 | [PNG](pdf-corpus-review/un-wpp-2024/page-0043.png) | 612 × 792 | 0 | 6 | 0.152179 | 841 | 703 | ---- | 2011 | 57 | 0 | n/a (no expected text) | 55.495 |  |
| un-wpp-2024 | 44 | [PNG](pdf-corpus-review/un-wpp-2024/page-0044.png) | 612 × 792 | 0 | 6 | 0.099185 | 830 | 707 | ---- | 2300 | 55 | 0 | n/a (no expected text) | 51.615 |  |
| un-wpp-2024 | 45 | [PNG](pdf-corpus-review/un-wpp-2024/page-0045.png) | 612 × 792 | 0 | 6 | 0.133506 | 822 | 720 | ---- | 3528 | 60 | 0 | n/a (no expected text) | 25.844 |  |
| un-wpp-2024 | 46 | [PNG](pdf-corpus-review/un-wpp-2024/page-0046.png) | 612 × 792 | 0 | 6 | 0.129584 | 803 | 707 | ---- | 2547 | 59 | 0 | n/a (no expected text) | 51.433 |  |
| un-wpp-2024 | 47 | [PNG](pdf-corpus-review/un-wpp-2024/page-0047.png) | 612 × 792 | 0 | 6 | 0.070047 | 704 | 707 | ---- | 1799 | 57 | 0 | n/a (no expected text) | 17.426 |  |
| un-wpp-2024 | 48 | [PNG](pdf-corpus-review/un-wpp-2024/page-0048.png) | 612 × 792 | 0 | 6 | 0.077731 | 714 | 701 | ---- | 1778 | 60 | 0 | n/a (no expected text) | 16.011 |  |
| un-wpp-2024 | 49 | [PNG](pdf-corpus-review/un-wpp-2024/page-0049.png) | 612 × 792 | 0 | 6 | 0.139043 | 832 | 707 | ---- | 1748 | 57 | 0 | n/a (no expected text) | 58.218 |  |
| un-wpp-2024 | 50 | [PNG](pdf-corpus-review/un-wpp-2024/page-0050.png) | 612 × 792 | 0 | 6 | 0.117916 | 987 | 703 | ---- | 2419 | 62 | 0 | n/a (no expected text) | 42.917 |  |
| un-wpp-2024 | 51 | [PNG](pdf-corpus-review/un-wpp-2024/page-0051.png) | 612 × 792 | 0 | 6 | 0.155419 | 864 | 711 | ---- | 1872 | 60 | 0 | n/a (no expected text) | 52.954 |  |
| un-wpp-2024 | 52 | [PNG](pdf-corpus-review/un-wpp-2024/page-0052.png) | 612 × 792 | 0 | 6 | 0.095306 | 825 | 703 | ---- | 2138 | 55 | 0 | n/a (no expected text) | 63.914 |  |
| un-wpp-2024 | 53 | [PNG](pdf-corpus-review/un-wpp-2024/page-0053.png) | 612 × 792 | 0 | 6 | 0.143377 | 832 | 703 | ---- | 3866 | 64 | 0 | n/a (no expected text) | 27.359 |  |
| un-wpp-2024 | 54 | [PNG](pdf-corpus-review/un-wpp-2024/page-0054.png) | 612 × 792 | 0 | 6 | 0.137464 | 819 | 703 | ---- | 2026 | 58 | 0 | n/a (no expected text) | 77.994 |  |
| un-wpp-2024 | 55 | [PNG](pdf-corpus-review/un-wpp-2024/page-0055.png) | 612 × 792 | 0 | 6 | 0.046134 | 704 | 703 | ---- | 1111 | 55 | 0 | n/a (no expected text) | 9.438 |  |
| un-wpp-2024 | 56 | [PNG](pdf-corpus-review/un-wpp-2024/page-0056.png) | 612 × 792 | 0 | 6 | 0.187371 | 867 | 700 | ---- | 591 | 51 | 0 | n/a (no expected text) | 98.548 |  |
| un-wpp-2024 | 57 | [PNG](pdf-corpus-review/un-wpp-2024/page-0057.png) | 612 × 792 | 0 | 6 | 0.119625 | 858 | 706 | ---- | 2822 | 59 | 0 | n/a (no expected text) | 35.797 |  |
| un-wpp-2024 | 58 | [PNG](pdf-corpus-review/un-wpp-2024/page-0058.png) | 612 × 792 | 0 | 6 | 0.073787 | 704 | 696 | ---- | 1915 | 57 | 0 | n/a (no expected text) | 14.106 |  |
| un-wpp-2024 | 59 | [PNG](pdf-corpus-review/un-wpp-2024/page-0059.png) | 612 × 792 | 0 | 6 | 0.161631 | 877 | 703 | ---- | 810 | 53 | 0 | n/a (no expected text) | 104.641 |  |
| un-wpp-2024 | 60 | [PNG](pdf-corpus-review/un-wpp-2024/page-0060.png) | 612 × 792 | 0 | 6 | 0.169152 | 851 | 701 | ---- | 2292 | 58 | 0 | n/a (no expected text) | 57.185 |  |
| un-wpp-2024 | 61 | [PNG](pdf-corpus-review/un-wpp-2024/page-0061.png) | 612 × 792 | 0 | 6 | 0.137700 | 837 | 711 | ---- | 3634 | 60 | 0 | n/a (no expected text) | 25.647 |  |
| un-wpp-2024 | 62 | [PNG](pdf-corpus-review/un-wpp-2024/page-0062.png) | 612 × 792 | 0 | 6 | 0.154874 | 829 | 703 | ---- | 2250 | 60 | 0 | n/a (no expected text) | 71.606 |  |
| un-wpp-2024 | 63 | [PNG](pdf-corpus-review/un-wpp-2024/page-0063.png) | 612 × 792 | 0 | 6 | 0.059168 | 729 | 703 | ---- | 1495 | 52 | 0 | n/a (no expected text) | 15.537 |  |
| un-wpp-2024 | 64 | [PNG](pdf-corpus-review/un-wpp-2024/page-0064.png) | 612 × 792 | 0 | 6 | 0.125039 | 808 | 707 | ---- | 3121 | 75 | 0 | n/a (no expected text) | 27.89 |  |
| un-wpp-2024 | 65 | [PNG](pdf-corpus-review/un-wpp-2024/page-0065.png) | 612 × 792 | 0 | 6 | 0.117533 | 813 | 703 | ---- | 2877 | 67 | 0 | n/a (no expected text) | 22.953 |  |
| un-wpp-2024 | 66 | [PNG](pdf-corpus-review/un-wpp-2024/page-0066.png) | 612 × 792 | 0 | 6 | 0.130788 | 817 | 702 | ---- | 3177 | 66 | 0 | n/a (no expected text) | 23.421 |  |
| un-wpp-2024 | 67 | [PNG](pdf-corpus-review/un-wpp-2024/page-0067.png) | 612 × 792 | 0 | 6 | 0.153456 | 837 | 698 | ---- | 4086 | 66 | 0 | n/a (no expected text) | 27.475 |  |
| un-wpp-2024 | 68 | [PNG](pdf-corpus-review/un-wpp-2024/page-0068.png) | 612 × 792 | 0 | 6 | 0.129928 | 827 | 716 | ---- | 3418 | 58 | 0 | n/a (no expected text) | 27.947 |  |
| un-wpp-2024 | 69 | [PNG](pdf-corpus-review/un-wpp-2024/page-0069.png) | 612 × 792 | 0 | 6 | 0.961971 | 1186 | 918 | TRBL | 1076 | 48 | 0 | n/a (no expected text) | 735.876 |  |

## Visual verdicts (lead)

All verdict fields are intentionally empty and remain **pending the lead’s page-by-page inspection**. Allowed findings should name legibility, blankness, clipping, ordering, encoding, or another concrete source/viewer limitation. Quantitative metrics alone are not a visual verdict. Rows whose page could not be opened are still listed so the missing evidence remains visible.

| file | page | verdict | notes |
|---|---:|---|---|
| cropbox-offset | 1 |  |  |
| deck-slides | 1 |  |  |
| deck-slides | 2 |  |  |
| deck-slides | 3 |  |  |
| deck-slides | 4 |  |  |
| deck-slides | 5 |  |  |
| deck-slides | 6 |  |  |
| fake-scan-color | 1 |  |  |
| fake-scan-grayscale | 1 |  |  |
| image-gradient | 1 |  |  |
| image-jpeg-landscape | 1 |  |  |
| image-jpeg-portrait | 1 |  |  |
| image-multi-page | 1 |  |  |
| image-multi-page | 2 |  |  |
| image-multi-page | 3 |  |  |
| image-png-alpha | 1 |  |  |
| image-png-large | 1 |  |  |
| image-tiled | 1 |  |  |
| malformed-broken-xref | 1 |  |  |
| malformed-broken-xref | 2 |  |  |
| malformed-broken-xref | 3 |  |  |
| malformed-broken-xref | 4 |  |  |
| malformed-broken-xref | 5 |  |  |
| malformed-broken-xref | 6 |  |  |
| malformed-broken-xref | 7 |  |  |
| malformed-broken-xref | 8 |  |  |
| mediabox-nonzero-origin | 1 |  |  |
| rotated-180 | 1 |  |  |
| rotated-270 | 1 |  |  |
| rotated-cropbox | 1 |  |  |
| shading-axial | 1 |  |  |
| spreadsheet-csv | 1 |  |  |
| spreadsheet-formulas | 1 |  |  |
| text-500-pages | 1 |  |  |
| text-500-pages | 2 |  |  |
| text-500-pages | 3 |  |  |
| text-500-pages | 4 |  |  |
| text-500-pages | 5 |  |  |
| text-500-pages | 6 |  |  |
| text-500-pages | 7 |  |  |
| text-500-pages | 8 |  |  |
| text-500-pages | 9 |  |  |
| text-500-pages | 10 |  |  |
| text-500-pages | 11 |  |  |
| text-500-pages | 12 |  |  |
| text-500-pages | 13 |  |  |
| text-500-pages | 14 |  |  |
| text-500-pages | 15 |  |  |
| text-500-pages | 16 |  |  |
| text-500-pages | 17 |  |  |
| text-500-pages | 18 |  |  |
| text-500-pages | 19 |  |  |
| text-500-pages | 20 |  |  |
| text-500-pages | 21 |  |  |
| text-500-pages | 22 |  |  |
| text-500-pages | 23 |  |  |
| text-500-pages | 24 |  |  |
| text-500-pages | 25 |  |  |
| text-500-pages | 26 |  |  |
| text-500-pages | 27 |  |  |
| text-500-pages | 28 |  |  |
| text-500-pages | 29 |  |  |
| text-500-pages | 30 |  |  |
| text-500-pages | 31 |  |  |
| text-500-pages | 32 |  |  |
| text-500-pages | 33 |  |  |
| text-500-pages | 34 |  |  |
| text-500-pages | 35 |  |  |
| text-500-pages | 36 |  |  |
| text-500-pages | 37 |  |  |
| text-500-pages | 38 |  |  |
| text-500-pages | 39 |  |  |
| text-500-pages | 40 |  |  |
| text-500-pages | 41 |  |  |
| text-500-pages | 42 |  |  |
| text-500-pages | 43 |  |  |
| text-500-pages | 44 |  |  |
| text-500-pages | 45 |  |  |
| text-500-pages | 46 |  |  |
| text-500-pages | 47 |  |  |
| text-500-pages | 48 |  |  |
| text-500-pages | 49 |  |  |
| text-500-pages | 50 |  |  |
| text-500-pages | 51 |  |  |
| text-500-pages | 52 |  |  |
| text-500-pages | 53 |  |  |
| text-500-pages | 54 |  |  |
| text-500-pages | 55 |  |  |
| text-500-pages | 56 |  |  |
| text-500-pages | 57 |  |  |
| text-500-pages | 58 |  |  |
| text-500-pages | 59 |  |  |
| text-500-pages | 60 |  |  |
| text-500-pages | 61 |  |  |
| text-500-pages | 62 |  |  |
| text-500-pages | 63 |  |  |
| text-500-pages | 64 |  |  |
| text-500-pages | 65 |  |  |
| text-500-pages | 66 |  |  |
| text-500-pages | 67 |  |  |
| text-500-pages | 68 |  |  |
| text-500-pages | 69 |  |  |
| text-500-pages | 70 |  |  |
| text-500-pages | 71 |  |  |
| text-500-pages | 72 |  |  |
| text-500-pages | 73 |  |  |
| text-500-pages | 74 |  |  |
| text-500-pages | 75 |  |  |
| text-500-pages | 76 |  |  |
| text-500-pages | 77 |  |  |
| text-500-pages | 78 |  |  |
| text-500-pages | 79 |  |  |
| text-500-pages | 80 |  |  |
| text-500-pages | 81 |  |  |
| text-500-pages | 82 |  |  |
| text-500-pages | 83 |  |  |
| text-500-pages | 84 |  |  |
| text-500-pages | 85 |  |  |
| text-500-pages | 86 |  |  |
| text-500-pages | 87 |  |  |
| text-500-pages | 88 |  |  |
| text-500-pages | 89 |  |  |
| text-500-pages | 90 |  |  |
| text-500-pages | 91 |  |  |
| text-500-pages | 92 |  |  |
| text-500-pages | 93 |  |  |
| text-500-pages | 94 |  |  |
| text-500-pages | 95 |  |  |
| text-500-pages | 96 |  |  |
| text-500-pages | 97 |  |  |
| text-500-pages | 98 |  |  |
| text-500-pages | 99 |  |  |
| text-500-pages | 100 |  |  |
| text-500-pages | 101 |  |  |
| text-500-pages | 102 |  |  |
| text-500-pages | 103 |  |  |
| text-500-pages | 104 |  |  |
| text-500-pages | 105 |  |  |
| text-500-pages | 106 |  |  |
| text-500-pages | 107 |  |  |
| text-500-pages | 108 |  |  |
| text-500-pages | 109 |  |  |
| text-500-pages | 110 |  |  |
| text-500-pages | 111 |  |  |
| text-500-pages | 112 |  |  |
| text-500-pages | 113 |  |  |
| text-500-pages | 114 |  |  |
| text-500-pages | 115 |  |  |
| text-500-pages | 116 |  |  |
| text-500-pages | 117 |  |  |
| text-500-pages | 118 |  |  |
| text-500-pages | 119 |  |  |
| text-500-pages | 120 |  |  |
| text-500-pages | 121 |  |  |
| text-500-pages | 122 |  |  |
| text-500-pages | 123 |  |  |
| text-500-pages | 124 |  |  |
| text-500-pages | 125 |  |  |
| text-500-pages | 126 |  |  |
| text-500-pages | 127 |  |  |
| text-500-pages | 128 |  |  |
| text-500-pages | 129 |  |  |
| text-500-pages | 130 |  |  |
| text-500-pages | 131 |  |  |
| text-500-pages | 132 |  |  |
| text-500-pages | 133 |  |  |
| text-500-pages | 134 |  |  |
| text-500-pages | 135 |  |  |
| text-500-pages | 136 |  |  |
| text-500-pages | 137 |  |  |
| text-500-pages | 138 |  |  |
| text-500-pages | 139 |  |  |
| text-500-pages | 140 |  |  |
| text-500-pages | 141 |  |  |
| text-500-pages | 142 |  |  |
| text-500-pages | 143 |  |  |
| text-500-pages | 144 |  |  |
| text-500-pages | 145 |  |  |
| text-500-pages | 146 |  |  |
| text-500-pages | 147 |  |  |
| text-500-pages | 148 |  |  |
| text-500-pages | 149 |  |  |
| text-500-pages | 150 |  |  |
| text-500-pages | 151 |  |  |
| text-500-pages | 152 |  |  |
| text-500-pages | 153 |  |  |
| text-500-pages | 154 |  |  |
| text-500-pages | 155 |  |  |
| text-500-pages | 156 |  |  |
| text-500-pages | 157 |  |  |
| text-500-pages | 158 |  |  |
| text-500-pages | 159 |  |  |
| text-500-pages | 160 |  |  |
| text-500-pages | 161 |  |  |
| text-500-pages | 162 |  |  |
| text-500-pages | 163 |  |  |
| text-500-pages | 164 |  |  |
| text-500-pages | 165 |  |  |
| text-500-pages | 166 |  |  |
| text-500-pages | 167 |  |  |
| text-500-pages | 168 |  |  |
| text-500-pages | 169 |  |  |
| text-500-pages | 170 |  |  |
| text-500-pages | 171 |  |  |
| text-500-pages | 172 |  |  |
| text-500-pages | 173 |  |  |
| text-500-pages | 174 |  |  |
| text-500-pages | 175 |  |  |
| text-500-pages | 176 |  |  |
| text-500-pages | 177 |  |  |
| text-500-pages | 178 |  |  |
| text-500-pages | 179 |  |  |
| text-500-pages | 180 |  |  |
| text-500-pages | 181 |  |  |
| text-500-pages | 182 |  |  |
| text-500-pages | 183 |  |  |
| text-500-pages | 184 |  |  |
| text-500-pages | 185 |  |  |
| text-500-pages | 186 |  |  |
| text-500-pages | 187 |  |  |
| text-500-pages | 188 |  |  |
| text-500-pages | 189 |  |  |
| text-500-pages | 190 |  |  |
| text-500-pages | 191 |  |  |
| text-500-pages | 192 |  |  |
| text-500-pages | 193 |  |  |
| text-500-pages | 194 |  |  |
| text-500-pages | 195 |  |  |
| text-500-pages | 196 |  |  |
| text-500-pages | 197 |  |  |
| text-500-pages | 198 |  |  |
| text-500-pages | 199 |  |  |
| text-500-pages | 200 |  |  |
| text-500-pages | 201 |  |  |
| text-500-pages | 202 |  |  |
| text-500-pages | 203 |  |  |
| text-500-pages | 204 |  |  |
| text-500-pages | 205 |  |  |
| text-500-pages | 206 |  |  |
| text-500-pages | 207 |  |  |
| text-500-pages | 208 |  |  |
| text-500-pages | 209 |  |  |
| text-500-pages | 210 |  |  |
| text-500-pages | 211 |  |  |
| text-500-pages | 212 |  |  |
| text-500-pages | 213 |  |  |
| text-500-pages | 214 |  |  |
| text-500-pages | 215 |  |  |
| text-500-pages | 216 |  |  |
| text-500-pages | 217 |  |  |
| text-500-pages | 218 |  |  |
| text-500-pages | 219 |  |  |
| text-500-pages | 220 |  |  |
| text-500-pages | 221 |  |  |
| text-500-pages | 222 |  |  |
| text-500-pages | 223 |  |  |
| text-500-pages | 224 |  |  |
| text-500-pages | 225 |  |  |
| text-500-pages | 226 |  |  |
| text-500-pages | 227 |  |  |
| text-500-pages | 228 |  |  |
| text-500-pages | 229 |  |  |
| text-500-pages | 230 |  |  |
| text-500-pages | 231 |  |  |
| text-500-pages | 232 |  |  |
| text-500-pages | 233 |  |  |
| text-500-pages | 234 |  |  |
| text-500-pages | 235 |  |  |
| text-500-pages | 236 |  |  |
| text-500-pages | 237 |  |  |
| text-500-pages | 238 |  |  |
| text-500-pages | 239 |  |  |
| text-500-pages | 240 |  |  |
| text-500-pages | 241 |  |  |
| text-500-pages | 242 |  |  |
| text-500-pages | 243 |  |  |
| text-500-pages | 244 |  |  |
| text-500-pages | 245 |  |  |
| text-500-pages | 246 |  |  |
| text-500-pages | 247 |  |  |
| text-500-pages | 248 |  |  |
| text-500-pages | 249 |  |  |
| text-500-pages | 250 |  |  |
| text-500-pages | 251 |  |  |
| text-500-pages | 252 |  |  |
| text-500-pages | 253 |  |  |
| text-500-pages | 254 |  |  |
| text-500-pages | 255 |  |  |
| text-500-pages | 256 |  |  |
| text-500-pages | 257 |  |  |
| text-500-pages | 258 |  |  |
| text-500-pages | 259 |  |  |
| text-500-pages | 260 |  |  |
| text-500-pages | 261 |  |  |
| text-500-pages | 262 |  |  |
| text-500-pages | 263 |  |  |
| text-500-pages | 264 |  |  |
| text-500-pages | 265 |  |  |
| text-500-pages | 266 |  |  |
| text-500-pages | 267 |  |  |
| text-500-pages | 268 |  |  |
| text-500-pages | 269 |  |  |
| text-500-pages | 270 |  |  |
| text-500-pages | 271 |  |  |
| text-500-pages | 272 |  |  |
| text-500-pages | 273 |  |  |
| text-500-pages | 274 |  |  |
| text-500-pages | 275 |  |  |
| text-500-pages | 276 |  |  |
| text-500-pages | 277 |  |  |
| text-500-pages | 278 |  |  |
| text-500-pages | 279 |  |  |
| text-500-pages | 280 |  |  |
| text-500-pages | 281 |  |  |
| text-500-pages | 282 |  |  |
| text-500-pages | 283 |  |  |
| text-500-pages | 284 |  |  |
| text-500-pages | 285 |  |  |
| text-500-pages | 286 |  |  |
| text-500-pages | 287 |  |  |
| text-500-pages | 288 |  |  |
| text-500-pages | 289 |  |  |
| text-500-pages | 290 |  |  |
| text-500-pages | 291 |  |  |
| text-500-pages | 292 |  |  |
| text-500-pages | 293 |  |  |
| text-500-pages | 294 |  |  |
| text-500-pages | 295 |  |  |
| text-500-pages | 296 |  |  |
| text-500-pages | 297 |  |  |
| text-500-pages | 298 |  |  |
| text-500-pages | 299 |  |  |
| text-500-pages | 300 |  |  |
| text-500-pages | 301 |  |  |
| text-500-pages | 302 |  |  |
| text-500-pages | 303 |  |  |
| text-500-pages | 304 |  |  |
| text-500-pages | 305 |  |  |
| text-500-pages | 306 |  |  |
| text-500-pages | 307 |  |  |
| text-500-pages | 308 |  |  |
| text-500-pages | 309 |  |  |
| text-500-pages | 310 |  |  |
| text-500-pages | 311 |  |  |
| text-500-pages | 312 |  |  |
| text-500-pages | 313 |  |  |
| text-500-pages | 314 |  |  |
| text-500-pages | 315 |  |  |
| text-500-pages | 316 |  |  |
| text-500-pages | 317 |  |  |
| text-500-pages | 318 |  |  |
| text-500-pages | 319 |  |  |
| text-500-pages | 320 |  |  |
| text-500-pages | 321 |  |  |
| text-500-pages | 322 |  |  |
| text-500-pages | 323 |  |  |
| text-500-pages | 324 |  |  |
| text-500-pages | 325 |  |  |
| text-500-pages | 326 |  |  |
| text-500-pages | 327 |  |  |
| text-500-pages | 328 |  |  |
| text-500-pages | 329 |  |  |
| text-500-pages | 330 |  |  |
| text-500-pages | 331 |  |  |
| text-500-pages | 332 |  |  |
| text-500-pages | 333 |  |  |
| text-500-pages | 334 |  |  |
| text-500-pages | 335 |  |  |
| text-500-pages | 336 |  |  |
| text-500-pages | 337 |  |  |
| text-500-pages | 338 |  |  |
| text-500-pages | 339 |  |  |
| text-500-pages | 340 |  |  |
| text-500-pages | 341 |  |  |
| text-500-pages | 342 |  |  |
| text-500-pages | 343 |  |  |
| text-500-pages | 344 |  |  |
| text-500-pages | 345 |  |  |
| text-500-pages | 346 |  |  |
| text-500-pages | 347 |  |  |
| text-500-pages | 348 |  |  |
| text-500-pages | 349 |  |  |
| text-500-pages | 350 |  |  |
| text-500-pages | 351 |  |  |
| text-500-pages | 352 |  |  |
| text-500-pages | 353 |  |  |
| text-500-pages | 354 |  |  |
| text-500-pages | 355 |  |  |
| text-500-pages | 356 |  |  |
| text-500-pages | 357 |  |  |
| text-500-pages | 358 |  |  |
| text-500-pages | 359 |  |  |
| text-500-pages | 360 |  |  |
| text-500-pages | 361 |  |  |
| text-500-pages | 362 |  |  |
| text-500-pages | 363 |  |  |
| text-500-pages | 364 |  |  |
| text-500-pages | 365 |  |  |
| text-500-pages | 366 |  |  |
| text-500-pages | 367 |  |  |
| text-500-pages | 368 |  |  |
| text-500-pages | 369 |  |  |
| text-500-pages | 370 |  |  |
| text-500-pages | 371 |  |  |
| text-500-pages | 372 |  |  |
| text-500-pages | 373 |  |  |
| text-500-pages | 374 |  |  |
| text-500-pages | 375 |  |  |
| text-500-pages | 376 |  |  |
| text-500-pages | 377 |  |  |
| text-500-pages | 378 |  |  |
| text-500-pages | 379 |  |  |
| text-500-pages | 380 |  |  |
| text-500-pages | 381 |  |  |
| text-500-pages | 382 |  |  |
| text-500-pages | 383 |  |  |
| text-500-pages | 384 |  |  |
| text-500-pages | 385 |  |  |
| text-500-pages | 386 |  |  |
| text-500-pages | 387 |  |  |
| text-500-pages | 388 |  |  |
| text-500-pages | 389 |  |  |
| text-500-pages | 390 |  |  |
| text-500-pages | 391 |  |  |
| text-500-pages | 392 |  |  |
| text-500-pages | 393 |  |  |
| text-500-pages | 394 |  |  |
| text-500-pages | 395 |  |  |
| text-500-pages | 396 |  |  |
| text-500-pages | 397 |  |  |
| text-500-pages | 398 |  |  |
| text-500-pages | 399 |  |  |
| text-500-pages | 400 |  |  |
| text-500-pages | 401 |  |  |
| text-500-pages | 402 |  |  |
| text-500-pages | 403 |  |  |
| text-500-pages | 404 |  |  |
| text-500-pages | 405 |  |  |
| text-500-pages | 406 |  |  |
| text-500-pages | 407 |  |  |
| text-500-pages | 408 |  |  |
| text-500-pages | 409 |  |  |
| text-500-pages | 410 |  |  |
| text-500-pages | 411 |  |  |
| text-500-pages | 412 |  |  |
| text-500-pages | 413 |  |  |
| text-500-pages | 414 |  |  |
| text-500-pages | 415 |  |  |
| text-500-pages | 416 |  |  |
| text-500-pages | 417 |  |  |
| text-500-pages | 418 |  |  |
| text-500-pages | 419 |  |  |
| text-500-pages | 420 |  |  |
| text-500-pages | 421 |  |  |
| text-500-pages | 422 |  |  |
| text-500-pages | 423 |  |  |
| text-500-pages | 424 |  |  |
| text-500-pages | 425 |  |  |
| text-500-pages | 426 |  |  |
| text-500-pages | 427 |  |  |
| text-500-pages | 428 |  |  |
| text-500-pages | 429 |  |  |
| text-500-pages | 430 |  |  |
| text-500-pages | 431 |  |  |
| text-500-pages | 432 |  |  |
| text-500-pages | 433 |  |  |
| text-500-pages | 434 |  |  |
| text-500-pages | 435 |  |  |
| text-500-pages | 436 |  |  |
| text-500-pages | 437 |  |  |
| text-500-pages | 438 |  |  |
| text-500-pages | 439 |  |  |
| text-500-pages | 440 |  |  |
| text-500-pages | 441 |  |  |
| text-500-pages | 442 |  |  |
| text-500-pages | 443 |  |  |
| text-500-pages | 444 |  |  |
| text-500-pages | 445 |  |  |
| text-500-pages | 446 |  |  |
| text-500-pages | 447 |  |  |
| text-500-pages | 448 |  |  |
| text-500-pages | 449 |  |  |
| text-500-pages | 450 |  |  |
| text-500-pages | 451 |  |  |
| text-500-pages | 452 |  |  |
| text-500-pages | 453 |  |  |
| text-500-pages | 454 |  |  |
| text-500-pages | 455 |  |  |
| text-500-pages | 456 |  |  |
| text-500-pages | 457 |  |  |
| text-500-pages | 458 |  |  |
| text-500-pages | 459 |  |  |
| text-500-pages | 460 |  |  |
| text-500-pages | 461 |  |  |
| text-500-pages | 462 |  |  |
| text-500-pages | 463 |  |  |
| text-500-pages | 464 |  |  |
| text-500-pages | 465 |  |  |
| text-500-pages | 466 |  |  |
| text-500-pages | 467 |  |  |
| text-500-pages | 468 |  |  |
| text-500-pages | 469 |  |  |
| text-500-pages | 470 |  |  |
| text-500-pages | 471 |  |  |
| text-500-pages | 472 |  |  |
| text-500-pages | 473 |  |  |
| text-500-pages | 474 |  |  |
| text-500-pages | 475 |  |  |
| text-500-pages | 476 |  |  |
| text-500-pages | 477 |  |  |
| text-500-pages | 478 |  |  |
| text-500-pages | 479 |  |  |
| text-500-pages | 480 |  |  |
| text-500-pages | 481 |  |  |
| text-500-pages | 482 |  |  |
| text-500-pages | 483 |  |  |
| text-500-pages | 484 |  |  |
| text-500-pages | 485 |  |  |
| text-500-pages | 486 |  |  |
| text-500-pages | 487 |  |  |
| text-500-pages | 488 |  |  |
| text-500-pages | 489 |  |  |
| text-500-pages | 490 |  |  |
| text-500-pages | 491 |  |  |
| text-500-pages | 492 |  |  |
| text-500-pages | 493 |  |  |
| text-500-pages | 494 |  |  |
| text-500-pages | 495 |  |  |
| text-500-pages | 496 |  |  |
| text-500-pages | 497 |  |  |
| text-500-pages | 498 |  |  |
| text-500-pages | 499 |  |  |
| text-500-pages | 500 |  |  |
| text-arabic | 1 |  |  |
| text-cjk | 1 |  |  |
| text-emoji-symbols | 1 |  |  |
| text-hebrew | 1 |  |  |
| text-hyperlinks | 1 |  |  |
| text-mixed-scripts | 1 |  |  |
| text-pagebreaks | 1 |  |  |
| text-pagebreaks | 2 |  |  |
| text-pagebreaks | 3 |  |  |
| text-pagebreaks | 4 |  |  |
| text-pagebreaks | 5 |  |  |
| text-pagebreaks | 6 |  |  |
| text-pagebreaks | 7 |  |  |
| text-pagebreaks | 8 |  |  |
| text-report-en | 1 |  |  |
| text-table | 1 |  |  |
| tiny-one-word | 1 |  |  |
| transparency-native | 1 |  |  |
| govinfo-cfr-title1 | 1 |  |  |
| govinfo-cfr-title1 | 2 |  |  |
| govinfo-cfr-title1 | 3 |  |  |
| govinfo-cfr-title1 | 4 |  |  |
| govinfo-cfr-title1 | 5 |  |  |
| govinfo-cfr-title1 | 6 |  |  |
| govinfo-cfr-title1 | 7 |  |  |
| govinfo-cfr-title1 | 8 |  |  |
| govinfo-cfr-title1 | 9 |  |  |
| govinfo-cfr-title1 | 10 |  |  |
| govinfo-cfr-title1 | 11 |  |  |
| govinfo-cfr-title1 | 12 |  |  |
| govinfo-cfr-title1 | 13 |  |  |
| govinfo-cfr-title1 | 14 |  |  |
| govinfo-cfr-title1 | 15 |  |  |
| govinfo-cfr-title1 | 16 |  |  |
| govinfo-cfr-title1 | 17 |  |  |
| govinfo-cfr-title1 | 18 |  |  |
| govinfo-cfr-title1 | 19 |  |  |
| govinfo-cfr-title1 | 20 |  |  |
| govinfo-cfr-title1 | 21 |  |  |
| govinfo-cfr-title1 | 22 |  |  |
| govinfo-cfr-title1 | 23 |  |  |
| govinfo-cfr-title1 | 24 |  |  |
| govinfo-cfr-title1 | 25 |  |  |
| govinfo-cfr-title1 | 26 |  |  |
| govinfo-cfr-title1 | 27 |  |  |
| govinfo-cfr-title1 | 28 |  |  |
| govinfo-cfr-title1 | 29 |  |  |
| govinfo-cfr-title1 | 30 |  |  |
| govinfo-cfr-title1 | 31 |  |  |
| govinfo-cfr-title1 | 32 |  |  |
| govinfo-cfr-title1 | 33 |  |  |
| govinfo-cfr-title1 | 34 |  |  |
| govinfo-cfr-title1 | 35 |  |  |
| govinfo-cfr-title1 | 36 |  |  |
| govinfo-cfr-title1 | 37 |  |  |
| govinfo-cfr-title1 | 38 |  |  |
| govinfo-cfr-title1 | 39 |  |  |
| govinfo-cfr-title1 | 40 |  |  |
| govinfo-cfr-title1 | 41 |  |  |
| govinfo-cfr-title1 | 42 |  |  |
| govinfo-cfr-title1 | 43 |  |  |
| govinfo-cfr-title1 | 44 |  |  |
| govinfo-cfr-title1 | 45 |  |  |
| govinfo-cfr-title1 | 46 |  |  |
| govinfo-cfr-title1 | 47 |  |  |
| govinfo-cfr-title1 | 48 |  |  |
| govinfo-cfr-title1 | 49 |  |  |
| govinfo-cfr-title1 | 50 |  |  |
| govinfo-cfr-title1 | 51 |  |  |
| govinfo-cfr-title1 | 52 |  |  |
| govinfo-cfr-title1 | 53 |  |  |
| govinfo-cfr-title1 | 54 |  |  |
| govinfo-cfr-title1 | 55 |  |  |
| govinfo-cfr-title1 | 56 |  |  |
| govinfo-cfr-title1 | 57 |  |  |
| govinfo-cfr-title1 | 58 |  |  |
| govinfo-cfr-title1 | 59 |  |  |
| govinfo-cfr-title1 | 60 |  |  |
| govinfo-cfr-title1 | 61 |  |  |
| govinfo-cfr-title1 | 62 |  |  |
| govinfo-cfr-title1 | 63 |  |  |
| govinfo-cfr-title1 | 64 |  |  |
| govinfo-cfr-title1 | 65 |  |  |
| govinfo-cfr-title1 | 66 |  |  |
| govinfo-cfr-title1 | 67 |  |  |
| govinfo-cfr-title1 | 68 |  |  |
| govinfo-cfr-title1 | 69 |  |  |
| govinfo-cfr-title1 | 70 |  |  |
| govinfo-cfr-title1 | 71 |  |  |
| govinfo-cfr-title1 | 72 |  |  |
| govinfo-cfr-title1 | 73 |  |  |
| govinfo-cfr-title1 | 74 |  |  |
| govinfo-cfr-title1 | 75 |  |  |
| govinfo-cfr-title1 | 76 |  |  |
| govinfo-cfr-title1 | 77 |  |  |
| govinfo-cfr-title1 | 78 |  |  |
| govinfo-cfr-title1 | 79 |  |  |
| govinfo-cfr-title1 | 80 |  |  |
| govinfo-cfr-title1 | 81 |  |  |
| govinfo-cfr-title1 | 82 |  |  |
| govinfo-cfr-title1 | 83 |  |  |
| govinfo-cfr-title1 | 84 |  |  |
| govinfo-cfr-title1 | 85 |  |  |
| govinfo-cfr-title1 | 86 |  |  |
| govinfo-cfr-title1 | 87 |  |  |
| govinfo-cfr-title1 | 88 |  |  |
| govinfo-cfr-title1 | 89 |  |  |
| govinfo-cfr-title1 | 90 |  |  |
| govinfo-cfr-title1 | 91 |  |  |
| govinfo-cfr-title1 | 92 |  |  |
| govinfo-cfr-title1 | 93 |  |  |
| govinfo-cfr-title1 | 94 |  |  |
| govinfo-cfr-title1 | 95 |  |  |
| govinfo-cfr-title1 | 96 |  |  |
| govinfo-cfr-title1 | 97 |  |  |
| govinfo-cfr-title1 | 98 |  |  |
| govinfo-cfr-title1 | 99 |  |  |
| govinfo-cfr-title1 | 100 |  |  |
| govinfo-cfr-title1 | 101 |  |  |
| govinfo-cfr-title1 | 102 |  |  |
| govinfo-cfr-title1 | 103 |  |  |
| govinfo-cfr-title1 | 104 |  |  |
| govinfo-cfr-title1 | 105 |  |  |
| govinfo-cfr-title1 | 106 |  |  |
| govinfo-cfr-title1 | 107 |  |  |
| govinfo-cfr-title1 | 108 |  |  |
| govinfo-cfr-title1 | 109 |  |  |
| govinfo-cfr-title1 | 110 |  |  |
| govinfo-cfr-title1 | 111 |  |  |
| govinfo-cfr-title1 | 112 |  |  |
| govinfo-cfr-title1 | 113 |  |  |
| govinfo-cfr-title1 | 114 |  |  |
| govinfo-cfr-title1 | 115 |  |  |
| govinfo-cfr-title1 | 116 |  |  |
| govinfo-cfr-title1 | 117 |  |  |
| govinfo-cfr-title1 | 118 |  |  |
| govinfo-cfr-title1 | 119 |  |  |
| govinfo-cfr-title1 | 120 |  |  |
| govinfo-cfr-title1 | 121 |  |  |
| govinfo-cfr-title1 | 122 |  |  |
| govinfo-cfr-title1 | 123 |  |  |
| govinfo-cfr-title1 | 124 |  |  |
| govinfo-cfr-title1 | 125 |  |  |
| govinfo-cfr-title1 | 126 |  |  |
| govinfo-cfr-title1 | 127 |  |  |
| govinfo-cfr-title1 | 128 |  |  |
| govinfo-cfr-title1 | 129 |  |  |
| govinfo-cfr-title1 | 130 |  |  |
| govinfo-cfr-title1 | 131 |  |  |
| govinfo-cfr-title1 | 132 |  |  |
| govinfo-cfr-title1 | 133 |  |  |
| govinfo-cfr-title1 | 134 |  |  |
| govinfo-cfr-title1 | 135 |  |  |
| govinfo-cfr-title1 | 136 |  |  |
| govinfo-cfr-title1 | 137 |  |  |
| govinfo-cfr-title1 | 138 |  |  |
| govinfo-cfr-title1 | 139 |  |  |
| govinfo-cfr-title1 | 140 |  |  |
| govinfo-cfr-title1 | 141 |  |  |
| govinfo-cfr-title1 | 142 |  |  |
| govinfo-cfr-title1 | 143 |  |  |
| govinfo-cfr-title1 | 144 |  |  |
| govinfo-cfr-title1 | 145 |  |  |
| govinfo-cfr-title1 | 146 |  |  |
| govinfo-cfr-title1 | 147 |  |  |
| govinfo-cfr-title1 | 148 |  |  |
| govinfo-cfr-title1 | 149 |  |  |
| govinfo-cfr-title1 | 150 |  |  |
| govinfo-cfr-title1 | 151 |  |  |
| govinfo-cfr-title1 | 152 |  |  |
| govinfo-cfr-title1 | 153 |  |  |
| govinfo-cfr-title1 | 154 |  |  |
| govinfo-cfr-title1 | 155 |  |  |
| govinfo-cfr-title1 | 156 |  |  |
| govinfo-cfr-title1 | 157 |  |  |
| govinfo-cfr-title1 | 158 |  |  |
| govinfo-cfr-title1 | 159 |  |  |
| govinfo-cfr-title1 | 160 |  |  |
| govinfo-cfr-title1 | 161 |  |  |
| govinfo-cfr-title1 | 162 |  |  |
| govinfo-cfr-title1 | 163 |  |  |
| govinfo-cfr-title1 | 164 |  |  |
| govinfo-cfr-title1 | 165 |  |  |
| govinfo-cfr-title1 | 166 |  |  |
| govinfo-cfr-title1 | 167 |  |  |
| govinfo-cfr-title1 | 168 |  |  |
| govinfo-cfr-title1 | 169 |  |  |
| govinfo-cfr-title1 | 170 |  |  |
| govinfo-cfr-title1 | 171 |  |  |
| govinfo-cfr-title1 | 172 |  |  |
| govinfo-cfr-title1 | 173 |  |  |
| govinfo-cfr-title1 | 174 |  |  |
| govinfo-cfr-title1 | 175 |  |  |
| sec-edgar-annual-report | 1 |  |  |
| sec-edgar-annual-report | 2 |  |  |
| sec-edgar-annual-report | 3 |  |  |
| sec-edgar-annual-report | 4 |  |  |
| sec-edgar-annual-report | 5 |  |  |
| sec-edgar-annual-report | 6 |  |  |
| sec-edgar-annual-report | 7 |  |  |
| sec-edgar-annual-report | 8 |  |  |
| sec-edgar-annual-report | 9 |  |  |
| sec-edgar-annual-report | 10 |  |  |
| sec-edgar-annual-report | 11 |  |  |
| sec-edgar-annual-report | 12 |  |  |
| sec-edgar-annual-report | 13 |  |  |
| sec-edgar-annual-report | 14 |  |  |
| sec-edgar-annual-report | 15 |  |  |
| sec-edgar-annual-report | 16 |  |  |
| sec-edgar-annual-report | 17 |  |  |
| sec-edgar-annual-report | 18 |  |  |
| sec-edgar-annual-report | 19 |  |  |
| sec-edgar-annual-report | 20 |  |  |
| sec-edgar-annual-report | 21 |  |  |
| sec-edgar-annual-report | 22 |  |  |
| sec-edgar-annual-report | 23 |  |  |
| sec-edgar-annual-report | 24 |  |  |
| sec-edgar-annual-report | 25 |  |  |
| sec-edgar-annual-report | 26 |  |  |
| sec-edgar-annual-report | 27 |  |  |
| sec-edgar-annual-report | 28 |  |  |
| sec-edgar-annual-report | 29 |  |  |
| sec-edgar-annual-report | 30 |  |  |
| sec-edgar-annual-report | 31 |  |  |
| sec-edgar-annual-report | 32 |  |  |
| sec-edgar-annual-report | 33 |  |  |
| sec-edgar-annual-report | 34 |  |  |
| sec-edgar-annual-report | 35 |  |  |
| sec-edgar-annual-report | 36 |  |  |
| sec-edgar-annual-report | 37 |  |  |
| sec-edgar-annual-report | 38 |  |  |
| sec-edgar-annual-report | 39 |  |  |
| sec-edgar-annual-report | 40 |  |  |
| sec-edgar-annual-report | 41 |  |  |
| sec-edgar-annual-report | 42 |  |  |
| sec-edgar-annual-report | 43 |  |  |
| sec-edgar-annual-report | 44 |  |  |
| sec-edgar-annual-report | 45 |  |  |
| sec-edgar-annual-report | 46 |  |  |
| sec-edgar-annual-report | 47 |  |  |
| sec-edgar-annual-report | 48 |  |  |
| sec-edgar-annual-report | 49 |  |  |
| irs-form-1040-2024 | 1 |  |  |
| irs-form-1040-2024 | 2 |  |  |
| worldbank-gep-2025-ch3 | 1 |  |  |
| worldbank-gep-2025-ch3 | 2 |  |  |
| worldbank-gep-2025-ch3 | 3 |  |  |
| worldbank-gep-2025-ch3 | 4 |  |  |
| worldbank-gep-2025-ch3 | 5 |  |  |
| worldbank-gep-2025-ch3 | 6 |  |  |
| worldbank-gep-2025-ch3 | 7 |  |  |
| worldbank-gep-2025-ch3 | 8 |  |  |
| worldbank-gep-2025-ch3 | 9 |  |  |
| worldbank-gep-2025-ch3 | 10 |  |  |
| worldbank-gep-2025-ch3 | 11 |  |  |
| worldbank-gep-2025-ch3 | 12 |  |  |
| worldbank-gep-2025-ch3 | 13 |  |  |
| worldbank-gep-2025-ch3 | 14 |  |  |
| worldbank-gep-2025-ch3 | 15 |  |  |
| worldbank-gep-2025-ch3 | 16 |  |  |
| worldbank-gep-2025-ch3 | 17 |  |  |
| worldbank-gep-2025-ch3 | 18 |  |  |
| worldbank-gep-2025-ch3 | 19 |  |  |
| worldbank-gep-2025-ch3 | 20 |  |  |
| worldbank-gep-2025-ch3 | 21 |  |  |
| worldbank-gep-2025-ch3 | 22 |  |  |
| worldbank-gep-2025-ch3 | 23 |  |  |
| worldbank-gep-2025-ch3 | 24 |  |  |
| worldbank-gep-2025-ch3 | 25 |  |  |
| worldbank-gep-2025-ch3 | 26 |  |  |
| worldbank-gep-2025-ch3 | 27 |  |  |
| worldbank-gep-2025-ch3 | 28 |  |  |
| worldbank-gep-2025-ch3 | 29 |  |  |
| worldbank-gep-2025-ch3 | 30 |  |  |
| worldbank-gep-2025-ch3 | 31 |  |  |
| worldbank-gep-2025-ch3 | 32 |  |  |
| worldbank-gep-2025-ch3 | 33 |  |  |
| worldbank-gep-2025-ch3 | 34 |  |  |
| worldbank-gep-2025-ch3 | 35 |  |  |
| worldbank-gep-2025-ch3 | 36 |  |  |
| worldbank-gep-2025-ch3 | 37 |  |  |
| worldbank-gep-2025-ch3 | 38 |  |  |
| worldbank-gep-2025-ch3 | 39 |  |  |
| worldbank-gep-2025-ch3 | 40 |  |  |
| worldbank-gep-2025-ch3 | 41 |  |  |
| worldbank-gep-2025-ch3 | 42 |  |  |
| worldbank-gep-2025-ch3 | 43 |  |  |
| worldbank-gep-2025-ch3 | 44 |  |  |
| worldbank-gep-2025-ch3 | 45 |  |  |
| worldbank-gep-2025-ch3 | 46 |  |  |
| worldbank-gep-2025-ch3 | 47 |  |  |
| worldbank-gep-2025-ch3 | 48 |  |  |
| worldbank-gep-2025-ch3 | 49 |  |  |
| worldbank-gep-2025-ch3 | 50 |  |  |
| worldbank-gep-2025-ch3 | 51 |  |  |
| worldbank-gep-2025-ch3 | 52 |  |  |
| worldbank-gep-2025-ch3 | 53 |  |  |
| worldbank-gep-2025-ch3 | 54 |  |  |
| worldbank-gep-2025-ch3 | 55 |  |  |
| worldbank-gep-2025-ch3 | 56 |  |  |
| worldbank-gep-2025-ch3 | 57 |  |  |
| worldbank-gep-2025-ch3 | 58 |  |  |
| worldbank-gep-2025-ch3 | 59 |  |  |
| worldbank-gep-2025-ch3 | 60 |  |  |
| worldbank-gep-2025-ch3 | 61 |  |  |
| worldbank-gep-2025-ch3 | 62 |  |  |
| worldbank-gep-2025-ch3 | 63 |  |  |
| worldbank-gep-2025-ch3 | 64 |  |  |
| un-wpp-2024 | 1 |  |  |
| un-wpp-2024 | 2 |  |  |
| un-wpp-2024 | 3 |  |  |
| un-wpp-2024 | 4 |  |  |
| un-wpp-2024 | 5 |  |  |
| un-wpp-2024 | 6 |  |  |
| un-wpp-2024 | 7 |  |  |
| un-wpp-2024 | 8 |  |  |
| un-wpp-2024 | 9 |  |  |
| un-wpp-2024 | 10 |  |  |
| un-wpp-2024 | 11 |  |  |
| un-wpp-2024 | 12 |  |  |
| un-wpp-2024 | 13 |  |  |
| un-wpp-2024 | 14 |  |  |
| un-wpp-2024 | 15 |  |  |
| un-wpp-2024 | 16 |  |  |
| un-wpp-2024 | 17 |  |  |
| un-wpp-2024 | 18 |  |  |
| un-wpp-2024 | 19 |  |  |
| un-wpp-2024 | 20 |  |  |
| un-wpp-2024 | 21 |  |  |
| un-wpp-2024 | 22 |  |  |
| un-wpp-2024 | 23 |  |  |
| un-wpp-2024 | 24 |  |  |
| un-wpp-2024 | 25 |  |  |
| un-wpp-2024 | 26 |  |  |
| un-wpp-2024 | 27 |  |  |
| un-wpp-2024 | 28 |  |  |
| un-wpp-2024 | 29 |  |  |
| un-wpp-2024 | 30 |  |  |
| un-wpp-2024 | 31 |  |  |
| un-wpp-2024 | 32 |  |  |
| un-wpp-2024 | 33 |  |  |
| un-wpp-2024 | 34 |  |  |
| un-wpp-2024 | 35 |  |  |
| un-wpp-2024 | 36 |  |  |
| un-wpp-2024 | 37 |  |  |
| un-wpp-2024 | 38 |  |  |
| un-wpp-2024 | 39 |  |  |
| un-wpp-2024 | 40 |  |  |
| un-wpp-2024 | 41 |  |  |
| un-wpp-2024 | 42 |  |  |
| un-wpp-2024 | 43 |  |  |
| un-wpp-2024 | 44 |  |  |
| un-wpp-2024 | 45 |  |  |
| un-wpp-2024 | 46 |  |  |
| un-wpp-2024 | 47 |  |  |
| un-wpp-2024 | 48 |  |  |
| un-wpp-2024 | 49 |  |  |
| un-wpp-2024 | 50 |  |  |
| un-wpp-2024 | 51 |  |  |
| un-wpp-2024 | 52 |  |  |
| un-wpp-2024 | 53 |  |  |
| un-wpp-2024 | 54 |  |  |
| un-wpp-2024 | 55 |  |  |
| un-wpp-2024 | 56 |  |  |
| un-wpp-2024 | 57 |  |  |
| un-wpp-2024 | 58 |  |  |
| un-wpp-2024 | 59 |  |  |
| un-wpp-2024 | 60 |  |  |
| un-wpp-2024 | 61 |  |  |
| un-wpp-2024 | 62 |  |  |
| un-wpp-2024 | 63 |  |  |
| un-wpp-2024 | 64 |  |  |
| un-wpp-2024 | 65 |  |  |
| un-wpp-2024 | 66 |  |  |
| un-wpp-2024 | 67 |  |  |
| un-wpp-2024 | 68 |  |  |
| un-wpp-2024 | 69 |  |  |
