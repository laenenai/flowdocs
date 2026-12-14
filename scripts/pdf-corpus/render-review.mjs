#!/usr/bin/env node
// Render the approved local PDF corpus for human visual inspection.
// This produces measurements only; visual verdicts belong to the reviewer.
import {existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {deflateSync} from 'node:zlib';
import {loadPdfium} from 'pdfium-wasm';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const SCALE = 1.5;
export const MAX_TILE_DEVICE_PX = 512;
export const INK_LUMINANCE = 245;
export const COMMAND = 'node scripts/pdf-corpus/render-review.mjs';
const OUTPUT_DIR = resolve(ROOT, 'reports/pdf-corpus-review');
const REPORT_PATH = resolve(ROOT, 'reports/pdf-corpus-visual-review.md');
const PROVENANCE_PATH = resolve(ROOT, 'scripts/pdf-corpus/provenance.json');
const GENERATED_DIR = resolve(ROOT, 'packages/pdfium-wasm/test-fixtures/generated');
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = makeCrcTable();
// This deliberately truncated negative fixture has no renderable-page contract.
const EXPECTED_OPEN_FAILURES = new Set(['truncated-stream']);

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

/** Encode non-interlaced, 8-bit RGBA as a PNG using only Node built-ins. */
export function rgbaToPng(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('PNG dimensions must be positive integers');
  }
  const pixels = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  if (pixels.length !== width * height * 4) {
    throw new RangeError(`expected ${width * height * 4} RGBA bytes, received ${pixels.length}`);
  }
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    pixels.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines, {level: 6})),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Pixel statistics are computed after compositing translucent samples on white. */
export function analyzePixels(rgba, width, height) {
  if (rgba.length !== width * height * 4) throw new RangeError('RGBA dimensions do not match the buffer');
  const rows = new Uint8Array(height);
  const columns = new Uint8Array(width);
  let inkPixels = 0;
  const edge = {top: false, right: false, bottom: false, left: false};
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      const alpha = rgba[index + 3] / 255;
      const red = rgba[index] * alpha + 255 * (1 - alpha);
      const green = rgba[index + 1] * alpha + 255 * (1 - alpha);
      const blue = rgba[index + 2] * alpha + 255 * (1 - alpha);
      const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      if (luminance >= INK_LUMINANCE) continue;
      inkPixels++;
      rows[y] = 1;
      columns[x] = 1;
      if (y === 0) edge.top = true;
      if (y === height - 1) edge.bottom = true;
      if (x === 0) edge.left = true;
      if (x === width - 1) edge.right = true;
    }
  }
  const nonWhiteRows = rows.reduce((sum, value) => sum + value, 0);
  const nonWhiteColumns = columns.reduce((sum, value) => sum + value, 0);
  return {
    width,
    height,
    inkPixels,
    inkFraction: inkPixels / (width * height),
    nonWhiteRows,
    nonWhiteColumns,
    edgeInk: edge,
  };
}

/** Convert facade Unicode records into transparent, quantitative text metrics. */
export function measureText(characters, fixture = {}, pageIndex = 0) {
  let text;
  let expectedSource = 'not provided';
  const pageExpected = fixture.expectedText?.pages?.[pageIndex];
  if (typeof pageExpected === 'string') {
    text = pageExpected;
    expectedSource = `scripts/pdf-corpus/expected-text/${fixture.id}/page-${String(pageIndex + 1).padStart(4, '0')}.txt`;
  } else if (typeof fixture.expectedText === 'string' && pageIndex === 0) {
    text = fixture.expectedText;
    expectedSource = `provenance.json fixtures[id=${fixture.id}].expectedText`;
  } else if (typeof fixture.expectedText?.text === 'string' && pageIndex === 0) {
    text = fixture.expectedText.text;
    expectedSource = `provenance.json fixtures[id=${fixture.id}].expectedText.text`;
  }
  const actual = Array.from(characters, (character) => String.fromCodePoint(character.unicode));
  const expected = text === undefined ? [] : Array.from(text);
  const nonWhitespace = actual.filter((character) => !/^\s$/u.test(character));
  const replacementCodePoints = actual.filter((character) => character === '\ufffd').length;
  const first = actual[0] ?? '';
  const last = actual.at(-1) ?? '';
  const expectedFirst = expected[0] ?? null;
  const expectedLast = expected.at(-1) ?? null;
  return {
    length: actual.length,
    codePoints: actual.length,
    characterCoverage: {
      printableCodePoints: nonWhitespace.length,
      nonWhitespaceCodePoints: nonWhitespace.length,
      uniqueNonWhitespaceCodePoints: new Set(nonWhitespace).size,
      replacementCodePoints,
      replacementShare: actual.length === 0 ? 0 : replacementCodePoints / actual.length,
    },
    first,
    last,
    expectedFirst,
    expectedLast,
    firstMatchesExpected: expectedFirst === null ? null : first === expectedFirst,
    lastMatchesExpected: expectedLast === null ? null : last === expectedLast,
    expectedSource,
  };
}

/** Cover the whole CropBox without exceeding the review tile dimension. */
export function tileRects(info, scale = SCALE, maxDevicePixels = MAX_TILE_DEVICE_PX) {
  const crop = info.crop_box;
  // A non-zero page rotation transforms the whole raster, including clip
  // placement. One full-page tile avoids mixing unrotated clip coordinates
  // with a rotated destination canvas.
  if (((info.rotation ?? 0) % 360 + 360) % 360 !== 0) return [{...crop}];
  const columns = Math.max(1, Math.ceil(crop.w * scale / maxDevicePixels));
  const rows = Math.max(1, Math.ceil(crop.h * scale / maxDevicePixels));
  const tileWidth = crop.w / columns;
  const tileHeight = crop.h / rows;
  const tiles = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      tiles.push({
        x: crop.x + column * tileWidth,
        y: crop.y + (rows - row - 1) * tileHeight,
        w: tileWidth,
        h: tileHeight,
      });
    }
  }
  return tiles;
}

function renderPage(document, pageIndex, info) {
  const crop = info.crop_box;
  const width = Math.round(info.width_pt * SCALE);
  const height = Math.round(info.height_pt * SCALE);
  const canvas = new Uint8Array(width * height * 4);
  canvas.fill(255);
  const clips = tileRects(info);
  const started = performance.now();
  for (const clip of clips) {
    const tile = document.render_tile(pageIndex, clip, SCALE, info.rotation);
    const rotated = ((info.rotation % 360) + 360) % 360 !== 0;
    const swapsAxes = ((info.rotation % 360) + 360) % 180 === 90;
    const left = rotated ? 0 : Math.round((clip.x - crop.x) * SCALE);
    const right = rotated ? Math.round((swapsAxes ? crop.h : crop.w) * SCALE) : Math.round((clip.x + clip.w - crop.x) * SCALE);
    const top = rotated ? 0 : Math.round((crop.y + crop.h - clip.y - clip.h) * SCALE);
    const bottom = rotated ? Math.round((swapsAxes ? crop.w : crop.h) * SCALE) : Math.round((crop.y + crop.h - clip.y) * SCALE);
    const tileWidth = right - left;
    const tileHeight = bottom - top;
    if (tile.length !== tileWidth * tileHeight * 4) {
      throw new Error(
        `RGBA size mismatch for tile ${left},${top} ${tileWidth}x${tileHeight}: ` +
        `expected ${tileWidth * tileHeight * 4}, received ${tile.length}`,
      );
    }
    for (let row = 0; row < tileHeight; row++) {
      const sourceStart = row * tileWidth * 4;
      const targetStart = ((top + row) * width + left) * 4;
      canvas.set(tile.subarray(sourceStart, sourceStart + tileWidth * 4), targetStart);
    }
  }
  return {
    rgba: canvas,
    width,
    height,
    tileCount: clips.length,
    renderMs: performance.now() - started,
  };
}

function enumerateCorpus() {
  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, 'utf8'));
  const generatedPdfPaths = readdirSync(GENERATED_DIR)
    .filter((name) => name.toLowerCase().endsWith('.pdf'))
    .sort()
    .map((name) => relative(ROOT, resolve(GENERATED_DIR, name)));
  const generatedOnDisk = new Set(generatedPdfPaths);
  const recordedGenerated = new Set(provenance.fixtures.map((fixture) => fixture.path));
  const unrecorded = generatedPdfPaths.filter((path) => !recordedGenerated.has(path));
  if (unrecorded.length > 0) throw new Error(`generated PDFs missing provenance: ${unrecorded.join(', ')}`);
  const pageCountHint = (fixture) => Number(
    fixture.notes?.match(/(?:^|;\s*)(\d+) pages?\b/u)?.[1] ?? 0,
  ) || null;
  const fixtures = provenance.fixtures.map((fixture) => ({
    ...fixture,
    tier: 'generated',
    expectedPageCount: pageCountHint(fixture),
    status: generatedOnDisk.has(fixture.path) && existsSync(resolve(ROOT, fixture.path)) ? 'present' : 'not fetched',
  }));
  for (const fixture of provenance.publicFixtures ?? []) {
    fixtures.push({
      ...fixture,
      tier: 'public',
      expectedPageCount: pageCountHint(fixture),
      status: existsSync(resolve(ROOT, fixture.path)) ? 'present' : 'not fetched',
    });
  }
  const diskOrder = new Map(generatedPdfPaths.map((path, index) => [path, index]));
  fixtures.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'generated' ? -1 : 1;
    if (a.tier === 'generated') return diskOrder.get(a.path) - diskOrder.get(b.path);
    return (provenance.publicFixtures ?? []).findIndex((item) => item.id === a.id) -
      (provenance.publicFixtures ?? []).findIndex((item) => item.id === b.id);
  });
  return fixtures;
}

function endpointLabel(text) {
  if (text.expectedFirst === null) return 'n/a (no expected text)';
  return `${text.firstMatchesExpected ? 'match' : 'MISMATCH'} / ${text.lastMatchesExpected ? 'match' : 'MISMATCH'}`;
}

function edgeLabel(edge) {
  if (!edge) return 'n/a';
  return `${edge.top ? 'T' : '-'}${edge.right ? 'R' : '-'}${edge.bottom ? 'B' : '-'}${edge.left ? 'L' : '-'}`;
}

function unrenderedPage(fixture, pageIndex, error) {
  return {
    pageIndex,
    missing: true,
    widthPt: null,
    heightPt: null,
    rotation: null,
    tileCount: null,
    width: null,
    height: null,
    inkFraction: null,
    nonWhiteRows: null,
    nonWhiteColumns: null,
    edgeInk: null,
    renderMs: null,
    text: measureText([], fixture, pageIndex),
    pngBytes: 0,
    error,
  };
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function markdown(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
}

function html(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function pageAssetPath(fixture, pageIndex) {
  return `${fixture.id}/page-${String(pageIndex + 1).padStart(4, '0')}.png`;
}

function buildIndex(results, summary) {
  const sections = results.map((file) => {
    const pages = file.pages.map((page) => {
      if (page.missing) {
        return `<tr id="${html(file.id)}-p${page.pageIndex + 1}"><td>${page.pageIndex + 1}</td>` +
          `<td>not rendered</td><td colspan="12">${html(page.error)}</td></tr>`;
      }
      const image = pageAssetPath(file, page.pageIndex);
      const text = page.text;
      return `<tr id="${html(file.id)}-p${page.pageIndex + 1}"><td>${page.pageIndex + 1}</td>` +
        `<td><a href="${html(image)}"><img src="${html(image)}" loading="lazy" alt="${html(file.id)} page ${page.pageIndex + 1}"></a></td>` +
        `<td>${page.width}×${page.height}</td><td>${round(page.widthPt)}×${round(page.heightPt)}</td>` +
        `<td>${page.rotation}</td><td>${page.tileCount}</td><td>${page.inkFraction.toFixed(6)}</td>` +
        `<td>${page.nonWhiteRows}/${page.nonWhiteColumns}</td><td>${edgeLabel(page.edgeInk)}</td>` +
        `<td>${text.length}</td><td>${text.characterCoverage.uniqueNonWhitespaceCodePoints}</td>` +
        `<td>${text.characterCoverage.replacementCodePoints}</td><td>${html(endpointLabel(text))}</td>` +
        `<td>${round(page.renderMs)}</td></tr>`;
    }).join('\n');
    return `<section><h2 id="${html(file.id)}">${html(file.id)}</h2>` +
      `<p><strong>Path:</strong> ${html(file.path)}<br><strong>License:</strong> ${html(file.license)}<br>` +
      `<strong>Source:</strong> ${html(file.source)}</p>` +
      (file.status === 'not fetched'
        ? '<p><strong>Not fetched; no network request was made.</strong></p>'
        : `<p>Status: ${html(file.status)}; pages: ${file.pageCount}; PNGs: ${file.pngCount}; error: ${html(file.error ?? 'none')}</p>` +
          `<table><thead><tr><th>Page</th><th>PNG</th><th>Raster px</th><th>Page pt</th><th>Rotation</th><th>Tiles</th>` +
          `<th>Ink fraction</th><th>Non-white rows/columns</th><th>Edge ink T/R/B/L</th><th>Text chars</th>` +
          `<th>Unique non-ws chars</th><th>U+FFFD</th><th>First/last expected</th><th>Render ms</th></tr></thead><tbody>${pages}</tbody></table>`) +
      '</section>';
  }).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PDF corpus visual review evidence</title>
<style>body{font:14px system-ui,sans-serif;max-width:1800px;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}th,td{border:1px solid #bbb;padding:.35rem;text-align:left;vertical-align:top}thead{position:sticky;top:0;background:white}img{display:block;width:180px;height:auto;border:1px solid #888}section{margin-top:3rem}nav li{margin:.25rem}</style></head>
<body><h1>PDF corpus visual review evidence</h1>
<p>Quantitative evidence only. Visual verdicts are pending the lead's inspection. No visual pass is claimed.</p>
<p>Scale: ${SCALE}× (108 DPI); maximum tile: ${MAX_TILE_DEVICE_PX} device px; local PDFs: ${results.filter((file) => file.status !== 'not fetched').length}; expected review pages: ${summary.reportedPages + summary.missingExpectedPages}; rendered pages/PNGs: ${summary.renderedPages}/${summary.pngCount}; unexpected failures: ${summary.pageFailures}.</p>
<nav><ol>${results.map((file) => `<li><a href="#${html(file.id)}">${html(file.id)}</a>${file.status === 'not fetched' ? ' — not fetched' : ''}</li>`).join('')}</ol></nav>
${sections}</body></html>\n`;
}

function buildMarkdown(results, summary, elapsedMs) {
  const present = results.filter((file) => file.status !== 'not fetched');
  const pages = present.flatMap((file) => file.pages.map((page) => ({file, page})));
  const lines = [
    '# PDF corpus visual review — quantitative evidence',
    '',
    '**Status: quantitative artifacts were generated for every page the facade opened. Any open/page failures are listed below and are not a render pass. Visual verdicts are pending the lead’s inspection. No visual pass is claimed.**',
    '',
    '## Method and exact command',
    '',
    `- Run from the repository root: \`${COMMAND}\`.`,
    `- Enumerated \`packages/pdfium-wasm/test-fixtures/generated/*.pdf\` and local public fixtures recorded in \`scripts/pdf-corpus/provenance.json\`; excluded \`test-fixtures/security\` and made no network requests. Generated files are ordered by filename, then public files in provenance order.`,
    `- Loaded the real built \`pdfium-wasm\` package facade with \`loadPdfium()\`; called \`open_document\`, then \`page_info\`, \`render_tile\`, and \`text_page\` for every page of each opened document. Open failures are preserved as quantitative failures, never counted as successful renders.`,
    `- Rendered each full CropBox at ${SCALE}× (108 DPI), with ${MAX_TILE_DEVICE_PX}-device-pixel tiles where required (nonzero rotations use one full-page raster), assembled the RGBA page, and wrote one non-empty RGBA PNG using Node \`zlib\` and PNG chunks (no new dependency). Render time includes \`render_tile\` calls and RGBA assembly, excluding PNG encoding and text extraction.`,
    `- Ink is a white-composited luminance below ${INK_LUMINANCE} using Rec. 709 weights. Non-white rows/columns count rows/columns containing at least one ink pixel. Edge ink flags (top/right/bottom/left) are clipping-review signals, not defect verdicts.`,
    '- Text length is the number of facade character records/Unicode code points. Character coverage reports unique non-whitespace code points and replacement-character count. First/last comparisons are `n/a` where provenance supplies no expected source text; no proxy comparison was substituted.',
    `- Review images and the script-free contact sheet are in [\`pdf-corpus-review/index.html\`](pdf-corpus-review/index.html). Runtime: ${round(elapsedMs)} ms.`,
    '',
    '## Counts',
    '',
    '| Metric | Count/value |',
    '|---|---:|',
    `| Approved generated PDFs enumerated | ${summary.generatedFiles} |`,
    `| Public PDFs present locally | ${summary.publicFiles} |`,
    `| Public PDFs not fetched | ${summary.notFetched.length} |`,
    `| Documents opened | ${summary.openedFiles} / ${present.length} |`,
    `| Expected typed-open rejections (no page render) | ${summary.expectedOpenFailures} |`,
    `| Pages reported by facade for opened documents | ${summary.reportedPages} |`,
    `| Pages recorded in public-source provenance but unreachable after a failed open | ${summary.missingExpectedPages} |`,
    `| Expected review pages (opened + public-source count for failed opens) | ${summary.reportedPages + summary.missingExpectedPages} |`,
    `| Pages rendered and measured | ${summary.renderedPages} |`,
    `| Non-empty PNGs verified | ${summary.pngCount} |`,
    `| Unexpected open/page render/measurement failures | ${summary.pageFailures} |`,
    `| Total extracted characters | ${summary.textCharacters} |`,
    `| Pages with any edge-ink signal | ${summary.edgeInkPages} |`,
    `| PNG bytes | ${summary.pngBytes} |`,
    '',
    '## Provenance and file totals',
    '',
    'License/source lines are copied from `scripts/pdf-corpus/provenance.json`.',
    '',
    '| File | Tier | Path | License | Source | Pages | PNGs | Status/error |',
    '|---|---|---|---|---|---:|---:|---|',
    ...results.map((file) => `| ${markdown(file.id)} | ${file.tier} | \`${markdown(file.path)}\` | ${markdown(file.license)} | ${markdown(file.source)} | ${file.pageCount}${file.missing ? ` (${file.expectedPageCount} expected from provenance)` : ''} | ${file.pngCount} | ${markdown(file.status)}${file.error ? `: ${markdown(file.error)}` : ''} |`),
    '',
    '## Public fixtures not fetched',
    '',
    summary.notFetched.length === 0 ? 'None; every public fixture recorded in provenance was already present locally.' : summary.notFetched.map((id) => `- ${id}: not fetched`).join('\n'),
    '',
    '## Per-file/page metrics',
    '',
    'Dimensions are PDF points. Ink fractions are rounded to six decimal places; render times to 0.001 ms. PNG links are relative to this report.',
    '',
    '| File | Page | PNG | Width × height (pt) | Rotation | Tiles | Ink fraction | Non-white rows | Non-white columns | Edge ink T/R/B/L | Text chars | Unique non-ws chars | U+FFFD chars | First/last expected | Render ms | Error |',
    '|---|---:|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|---:|---|',
    ...pages.map(({file, page}) => {
      const text = page.text;
      if (page.missing) {
        return `| ${markdown(file.id)} | ${page.pageIndex + 1} | not rendered | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a (no extraction) | n/a | ${markdown(page.error)} |`;
      }
      return `| ${markdown(file.id)} | ${page.pageIndex + 1} | [PNG](pdf-corpus-review/${pageAssetPath(file, page.pageIndex)}) | ${round(page.widthPt)} × ${round(page.heightPt)} | ${page.rotation} | ${page.tileCount} | ${page.inkFraction.toFixed(6)} | ${page.nonWhiteRows} | ${page.nonWhiteColumns} | ${edgeLabel(page.edgeInk)} | ${text.length} | ${text.characterCoverage.uniqueNonWhitespaceCodePoints} | ${text.characterCoverage.replacementCodePoints} | ${endpointLabel(text)} | ${round(page.renderMs)} | ${markdown(page.error ?? '')} |`;
    }),
    '',
    '## Visual verdicts (lead)',
    '',
    'All verdict fields are intentionally empty and remain **pending the lead’s page-by-page inspection**. Allowed findings should name legibility, blankness, clipping, ordering, encoding, or another concrete source/viewer limitation. Quantitative metrics alone are not a visual verdict. Rows whose page could not be opened are still listed so the missing evidence remains visible.',
    '',
    '| file | page | verdict | notes |',
    '|---|---:|---|---|',
    ...pages.map(({file, page}) => `| ${markdown(file.id)} | ${page.pageIndex + 1} |  |  |`),
    '',
  ];
  return lines.join('\n');
}

async function main() {
  const started = performance.now();
  const fixtures = enumerateCorpus();
  const present = fixtures.filter((fixture) => fixture.status === 'present');
  if (present.length === 0) throw new Error('no local corpus PDFs to render');
  const facade = await loadPdfium();
  rmSync(OUTPUT_DIR, {recursive: true, force: true});
  mkdirSync(OUTPUT_DIR, {recursive: true});
  const results = fixtures.map((fixture) => ({...fixture, pageCount: 0, pngCount: 0, pages: [], error: null, missing: false}));
  const summary = {
    generatedFiles: fixtures.filter((file) => file.tier === 'generated').length,
    publicFiles: fixtures.filter((file) => file.tier === 'public' && file.status === 'present').length,
    notFetched: fixtures.filter((file) => file.status === 'not fetched').map((file) => file.id),
    openedFiles: 0,
    expectedOpenFailures: 0,
    reportedPages: 0,
    missingExpectedPages: 0,
    renderedPages: 0,
    pngCount: 0,
    pageFailures: 0,
    textCharacters: 0,
    edgeInkPages: 0,
    pngBytes: 0,
  };

  for (const result of results) {
    if (result.status === 'not fetched') continue;
    let document;
    try {
      document = facade.open_document(readFileSync(resolve(ROOT, result.path)));
      summary.openedFiles++;
      result.pageCount = document.page_count();
      summary.reportedPages += result.pageCount;
      mkdirSync(resolve(OUTPUT_DIR, result.id), {recursive: true});
      for (let pageIndex = 0; pageIndex < result.pageCount; pageIndex++) {
        try {
          const info = document.page_info(pageIndex);
          let text;
          try {
            text = measureText(document.text_page(pageIndex), result, pageIndex);
          } catch (error) {
            text = measureText([], result, pageIndex);
            text.error = error?.message ?? String(error);
          }
          const rendered = renderPage(document, pageIndex, info);
          const pixels = analyzePixels(rendered.rgba, rendered.width, rendered.height);
          const assetPath = pageAssetPath(result, pageIndex);
          const pngPath = resolve(OUTPUT_DIR, assetPath);
          writeFileSync(pngPath, rgbaToPng(rendered.rgba, rendered.width, rendered.height));
          const pngBytes = statSync(pngPath).size;
          if (pngBytes <= PNG_SIGNATURE.length) throw new Error(`empty PNG: ${relative(ROOT, pngPath)}`);
          result.pages.push({
            pageIndex,
            widthPt: info.width_pt,
            heightPt: info.height_pt,
            rotation: info.rotation,
            ...rendered,
            ...pixels,
            renderMs: rendered.renderMs,
            text,
            pngBytes,
            error: text.error ?? null,
            rgba: undefined,
          });
          result.pngCount++;
          summary.pngCount++;
          summary.pngBytes += pngBytes;
          summary.renderedPages++;
          summary.textCharacters += text.length;
          if (Object.values(pixels.edgeInk).some(Boolean)) summary.edgeInkPages++;
          if (text.error) summary.pageFailures++;
        } catch (error) {
          summary.pageFailures++;
          result.error = error?.message ?? String(error);
          result.pages.push(unrenderedPage(result, pageIndex, result.error));
          console.error(`FAIL ${result.id} page ${pageIndex + 1}: ${result.error}`);
        }
      }
    } catch (error) {
      result.error = error?.message ?? String(error);
      if (EXPECTED_OPEN_FAILURES.has(result.id)) {
        result.status = 'expected typed rejection (no page render)';
        summary.expectedOpenFailures++;
      } else {
        result.status = 'failed';
        summary.pageFailures++;
        if (result.expectedPageCount) {
          result.missing = true;
          summary.missingExpectedPages += result.expectedPageCount;
          for (let pageIndex = 0; pageIndex < result.expectedPageCount; pageIndex++) {
            result.pages.push(unrenderedPage(result, pageIndex, result.error));
          }
        }
      }
      console.error(`FAIL ${result.id}: ${result.error}`);
    } finally {
      document?.free();
    }
    console.log(`${result.id}: ${result.pngCount}/${result.pageCount} pages rendered`);
  }

  const elapsedMs = performance.now() - started;
  writeFileSync(resolve(OUTPUT_DIR, 'index.html'), buildIndex(results, summary));
  writeFileSync(REPORT_PATH, buildMarkdown(results, summary, elapsedMs));
  console.log(JSON.stringify({...summary, elapsedMs: round(elapsedMs), output: relative(ROOT, OUTPUT_DIR)}, null, 2));
  if (summary.pageFailures > 0 || summary.renderedPages !== summary.reportedPages || summary.pngCount !== summary.reportedPages) {
    throw new Error(
      `incomplete corpus review: ${summary.renderedPages}/${summary.reportedPages + summary.missingExpectedPages} ` +
      `expected pages rendered; unexpected failures=${summary.pageFailures}`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
