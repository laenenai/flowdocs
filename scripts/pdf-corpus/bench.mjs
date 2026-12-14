#!/usr/bin/env node
// Measures the real PDFium + Rust facade against the Tier 1 corpus and any
// fetched Tier 2 fixtures. Prerequisite:
//   node scripts/pdfium/fetch-pdfium.mjs
// The report is deliberately written even when individual fixtures fail or a
// gate misses its budget; perf.test.mjs owns the fixed pass/fail thresholds.
// PDF_TILE_PX overrides the tile size for experiments; the default remains 512.
import {mkdirSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {
  createReport,
  errorFirstLine,
  observeMemory,
  ROOT,
  runBenchmark,
  tileSizeFromEnv,
} from './bench-lib.mjs';

const REPORT_PATH = resolve(ROOT, 'reports/pdfium-wasm-gate.json');
let report = createReport();

try {
  const tileDevicePixels = tileSizeFromEnv();
  report = createReport(tileDevicePixels);
  report = await runBenchmark({
    tileDevicePixels,
    onFixture(result) {
      console.log(
        `${result.status === 'ok' ? '✓' : '✗'} ${result.id}: ` +
        `first=${result.firstPageMs ?? 'n/a'}ms p95=${result.tileP95Ms ?? 'n/a'}ms ` +
        `heap=${(result.wasmHeapBytes / 1024 / 1024).toFixed(1)}MiB` +
        (result.error ? ` (${errorFirstLine(result.error)})` : ''),
      );
    },
  });
} catch (error) {
  // Initialization/corpus failures belong in the gate artifact too; the
  // threshold test will fail loudly on the null measurements above.
  report.error = error?.stack ?? String(error);
  report.wasmHeapBytes = observeMemory() || null;
  console.error(`benchmark setup failed: ${errorFirstLine(report.error)}`);
} finally {
  mkdirSync(dirname(REPORT_PATH), {recursive: true});
  writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  const failures = report.fixtures.filter((fixture) => fixture.status === 'failed').length;
  console.log(
    `report: ${REPORT_PATH}\n` +
    `cold=${report.coldStartMs ?? 'n/a'}ms first=${report.firstPageMs ?? 'n/a'}ms ` +
    `tile p50=${report.tileP50Ms ?? 'n/a'}ms p95=${report.tileP95Ms ?? 'n/a'}ms ` +
    `heap=${report.wasmHeapBytes === null ? 'n/a' : `${(report.wasmHeapBytes / 1024 / 1024).toFixed(1)}MiB`} ` +
    `fixtures=${report.fixtures.length} failures=${failures}`,
  );
}
