# R4 manual visual corpus review

**Status:** open — awaiting the human page-by-page visual pass.
**Corpus index:** [`index.html`](pdf-corpus-review/index.html) (911 rendered pages, grouped by
fixture, with raster size, page size, rotation, tile count, ink coverage, text
count, U+FFFD count, and render time).
**Release context:** desktop-first release at commit `3ab06f3`; R5 (iPad) is
deferred separately.

This is a quality review, not a security sign-off. Record defects rather than
editing the images. The automated generator is
`scripts/pdf-corpus/bench.mjs` / the existing corpus review pipeline.

## How to review

1. Open `reports/pdf-corpus-review/index.html` in a browser.
2. For each group below, open the section and click a thumbnail to inspect the
   full-resolution page.
3. For interactive behavior, use the showcase at `/pdf` and open the same
   fixture; check selection, find, highlight, pin, and comments where relevant.
4. Mark each group `PASS`, `PASS WITH NOTES`, or `FAIL`.
5. For failures, add a row to the defect log with fixture, page, screenshot,
   expected/actual, and severity.

## Review criteria

- Page is not blank when it should contain content; no unexpected clipping,
  overlapping text, or missing margins.
- Rotation, CropBox, MediaBox origin, and mixed page sizes are centered and
  correctly oriented.
- Text is extractable in reading order; selection and copy do not drop letters
  or expose `U+FFFD` unexpectedly.
- Arabic/Hebrew/CJK/emoji render and select in the expected direction/order.
- Images, alpha, gradients, tiled images, and transparency render without
  banding, missing tiles, or edge seams.
- Tables, hyperlinks, slides, spreadsheets, and forms preserve layout.
- Text-heavy and 500-page documents remain responsive; no blank tile gaps.
- Malformed fixtures fail closed with a clear viewer state, not a hung tab.

## Review groups

| Group | Fixtures / pages | Result |
| --- | --- | --- |
| Public-record prose and tables | `sec-edgar-annual-report` (49), `govinfo-cfr-title1` (175), `un-wpp-2024` (69), `worldbank-gep-2025-ch3` (64), `irs-form-1040-2024` (2) | ☐ |
| Core text and pagination | `text-report-en` (1), `text-pagebreaks` (8), `text-500-pages` (sample first/middle/last), `tiny-one-word` (1) | ☐ |
| Scripts and bidi | `text-arabic` (1), `text-hebrew` (1), `text-cjk` (1), `text-mixed-scripts` (1), `text-emoji-symbols` (1) | ☐ |
| Tables and links | `text-table` (1), `text-hyperlinks` (1), `spreadsheet-csv` (1), `spreadsheet-formulas` (1) | ☐ |
| Geometry and rotation | `cropbox-offset`, `mediabox-nonzero-origin`, `rotated-180`, `rotated-270`, `rotated-cropbox`, `deck-slides` (6) | ☐ |
| Images and transparency | `image-gradient`, `image-jpeg-landscape`, `image-jpeg-portrait`, `image-multi-page` (3), `image-png-alpha`, `image-png-large`, `image-tiled`, `shading-axial`, `transparency-native` | ☐ |
| Scans and malformed input | `fake-scan-color`, `fake-scan-grayscale`, `malformed-broken-xref` (8) | ☐ |

Suggested anchors:

- [`#sec-edgar-annual-report`](pdf-corpus-review/index.html#sec-edgar-annual-report)
- [`#govinfo-cfr-title1`](pdf-corpus-review/index.html#govinfo-cfr-title1)
- [`#un-wpp-2024`](pdf-corpus-review/index.html#un-wpp-2024)
- [`#worldbank-gep-2025-ch3`](pdf-corpus-review/index.html#worldbank-gep-2025-ch3)
- [`#text-arabic`](pdf-corpus-review/index.html#text-arabic)
- [`#text-hebrew`](pdf-corpus-review/index.html#text-hebrew)
- [`#text-mixed-scripts`](pdf-corpus-review/index.html#text-mixed-scripts)
- [`#rotated-cropbox`](pdf-corpus-review/index.html#rotated-cropbox)
- [`#image-tiled`](pdf-corpus-review/index.html#image-tiled)
- [`#malformed-broken-xref`](pdf-corpus-review/index.html#malformed-broken-xref)

## Defect log

| Fixture | Page | Severity | Expected | Actual | Screenshot |
| --- | --- | --- | --- | --- | --- |
|  |  |  |  |  |  |

## Sign-off

**Reviewer name:** ______________________________________________

**Role:** _______________________________________________________

**Date (UTC):** _________________________________________________

**Release / commit reviewed:** `3ab06f3`

**Result:** ☐ PASS  ☐ PASS WITH NOTES  ☐ FAIL

**Notes / exceptions:**

________________________________________________________________

________________________________________________________________

**Signed-record location:** reports/pdf-r4-review.md
