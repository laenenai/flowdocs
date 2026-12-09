#!/usr/bin/env node
// Measures the real PDFium + Rust facade against the Tier 1 corpus and any
// fetched Tier 2 fixtures. Prerequisite:
//   node scripts/pdfium/fetch-pdfium.mjs
// The report is deliberately written even when individual fixtures fail or a
// gate misses its budget; perf.test.mjs owns the fixed pass/fail thresholds.
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPORT_PATH = resolve(ROOT, 'reports/pdfium-wasm-gate.json');
const PROVENANCE_PATH = resolve(ROOT, 'scripts/pdf-corpus/provenance.json');
const SCALE = 2; // 144 DPI: 72 PDF points per inch * 2.
const TILE_SIZE_DEVICE_PX = 512;
const TILE_SIZE_PT = TILE_SIZE_DEVICE_PX / SCALE;
const TILES_PER_FIXTURE = 20;

const report = {
  coldStartMs: null,
  firstPageMs: null,
  tileP50Ms: null,
  tileP95Ms: null,
  wasmHeapBytes: null,
  fixtures: [],
  configuration: {
    dpi: 144,
    tileDevicePixels: TILE_SIZE_DEVICE_PX,
    tileRendersPerFixture: TILES_PER_FIXTURE,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  },
  metricDefinitions: {
    coldStartMs: 'artifact reads plus PDFium and facade instantiation, before any document is opened',
    firstPageMs: 'first successful fixture full-page render; every fixture also has its own firstPageMs',
    tileP50Ms: 'nearest-rank p50 across all successful 144-DPI tile renders',
    tileP95Ms: 'nearest-rank p95 across all successful 144-DPI tile renders',
    wasmHeapBytes: 'maximum combined PDFium engine and Rust facade WebAssembly memory observed during the run',
  },
};

let engineModule;
let facadeMemory;
let peakWasmHeapBytes = 0;

function observeMemory() {
  const engineBytes = engineModule?.HEAPU8?.buffer.byteLength ?? 0;
  const facadeBytes = facadeMemory?.buffer.byteLength ?? 0;
  peakWasmHeapBytes = Math.max(peakWasmHeapBytes, engineBytes + facadeBytes);
  return engineBytes + facadeBytes;
}

async function loadColdFacade() {
  const {loadPdfium} = await import('pdfium-wasm');
  const facadeUrl = new URL('../../packages/pdfium-wasm/pkg/pdfium_wasm.js', import.meta.url);
  const engineUrl = new URL('../../packages/pdfium-wasm/vendor/pdfium/pdfium.mjs', import.meta.url);
  return loadPdfium({
    // Capture the underlying memories without adding benchmark-only surface
    // to the public facade. Both wrappers preserve the production loaders.
    facadeModuleLoader: async () => {
      const module = await import(facadeUrl.href);
      return {
        ...module,
        async default(options) {
          const exports = await module.default(options);
          facadeMemory = exports.memory;
          observeMemory();
          return exports;
        },
      };
    },
    moduleLoader: async () => {
      const {PDFiumLibrary} = await import(engineUrl.href);
      return {
        PDFiumLibrary: {
          async init(options) {
            const library = await PDFiumLibrary.init(options);
            engineModule = library.module;
            observeMemory();
            return library;
          },
        },
      };
    },
  });
}

function percentile(samples, quantile) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(samples.length * quantile) - 1)];
}

function roundMs(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

function clipFor(info, index) {
  const w = Math.min(TILE_SIZE_PT, info.width_pt);
  const h = Math.min(TILE_SIZE_PT, info.height_pt);
  const column = index % 4;
  const row = Math.floor(index / 4) % 5;
  return {
    x: Math.min(column * TILE_SIZE_PT, Math.max(0, info.width_pt - w)),
    y: Math.min(row * TILE_SIZE_PT, Math.max(0, info.height_pt - h)),
    w,
    h,
  };
}

async function measureFixture(fixture, facade) {
  const result = {
    id: fixture.id,
    path: fixture.path,
    status: 'ok',
    pageCount: null,
    firstPageMs: null,
    tileP50Ms: null,
    tileP95Ms: null,
    tileCount: 0,
    wasmHeapBytes: observeMemory(),
    error: null,
  };
  let doc;
  const tileSamples = [];
  try {
    doc = facade.open_document(readFileSync(resolve(ROOT, fixture.path)));
    result.pageCount = doc.page_count();
    if (result.pageCount < 1) throw new Error('document has no pages to render');
    const info = doc.page_info(0);
    const fullPage = {x: 0, y: 0, w: info.width_pt, h: info.height_pt};

    const firstStarted = performance.now();
    doc.render_tile(0, fullPage, SCALE, 0);
    result.firstPageMs = roundMs(performance.now() - firstStarted);
    result.wasmHeapBytes = observeMemory();

    for (let index = 0; index < TILES_PER_FIXTURE; index++) {
      const started = performance.now();
      doc.render_tile(0, clipFor(info, index), SCALE, 0);
      tileSamples.push(performance.now() - started);
      result.wasmHeapBytes = observeMemory();
    }
    result.tileCount = tileSamples.length;
    result.tileP50Ms = roundMs(percentile(tileSamples, 0.5));
    result.tileP95Ms = roundMs(percentile(tileSamples, 0.95));
  } catch (error) {
    result.status = 'failed';
    result.error = error?.message ?? String(error);
    // Keep partial timings for a fixture that fails after opening/rendering.
    result.tileCount = tileSamples.length;
    result.tileP50Ms = roundMs(percentile(tileSamples, 0.5));
    result.tileP95Ms = roundMs(percentile(tileSamples, 0.95));
    result.wasmHeapBytes = observeMemory();
  } finally {
    doc?.free();
    result.wasmHeapBytes = observeMemory();
  }
  return {result, tileSamples};
}

async function main() {
  const started = performance.now();
  const facade = await loadColdFacade();
  report.coldStartMs = roundMs(performance.now() - started);
  observeMemory();

  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, 'utf8'));
  const fixtures = [...provenance.fixtures, ...(provenance.publicFixtures ?? [])];
  const allTileSamples = [];
  for (const fixture of fixtures) {
    const {result, tileSamples} = await measureFixture(fixture, facade);
    report.fixtures.push(result);
    allTileSamples.push(...tileSamples);
    if (report.firstPageMs === null && result.firstPageMs !== null) {
      report.firstPageMs = result.firstPageMs;
    }
    console.log(
      `${result.status === 'ok' ? '✓' : '✗'} ${fixture.id}: ` +
      `first=${result.firstPageMs ?? 'n/a'}ms p95=${result.tileP95Ms ?? 'n/a'}ms ` +
      `heap=${(result.wasmHeapBytes / 1024 / 1024).toFixed(1)}MiB` +
      (result.error ? ` (${errorFirstLine(result.error)})` : ''),
    );
  }
  report.tileP50Ms = roundMs(percentile(allTileSamples, 0.5));
  report.tileP95Ms = roundMs(percentile(allTileSamples, 0.95));
  observeMemory();
  report.wasmHeapBytes = peakWasmHeapBytes;
}

function errorFirstLine(error) {
  return String(error).split('\n', 1)[0];
}

try {
  await main();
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
