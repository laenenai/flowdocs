#!/usr/bin/env node
// Measures the real PDFium facade rendering a 4000x3000 image fixture. This is
// a memory-smoke probe for the R1 bitmap charge, not a benchmark gate: the
// preflight charge is already asserted in the unit tests.
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {loadFacade} from '../../packages/pdfium-wasm/test-helpers/load-facade.mjs';

const fixture = fileURLToPath(
  new URL(
    '../../packages/pdfium-wasm/test-fixtures/generated/image-png-large.pdf',
    import.meta.url,
  ),
);
const facade = await loadFacade();
const bytes = readFileSync(fixture);
const before = process.memoryUsage();
const started = performance.now();
const doc = facade.open_document(bytes);
try {
  const info = doc.page_info(0);
  const rgba = doc.render_tile(
    0,
    {x: 0, y: 0, w: info.width_pt, h: info.height_pt},
    1,
    0,
  );
  const after = process.memoryUsage();
  const result = {
    fixture: 'image-png-large.pdf',
    page: {widthPt: info.width_pt, heightPt: info.height_pt},
    renderedBytes: rgba.length,
    elapsedMs: Math.round(performance.now() - started),
    rssDeltaBytes: after.rss - before.rss,
    externalDeltaBytes: after.external - before.external,
    arrayBuffersDeltaBytes: after.arrayBuffers - before.arrayBuffers,
  };
  console.log(JSON.stringify(result, null, 2));
  if (result.rssDeltaBytes > 400 * 1024 * 1024) {
    throw new Error(`RSS delta ${result.rssDeltaBytes} exceeds the 400 MiB worker ceiling`);
  }
} finally {
  doc.free();
}
