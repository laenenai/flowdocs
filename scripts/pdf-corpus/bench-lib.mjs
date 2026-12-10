import {readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const PROVENANCE_PATH = resolve(ROOT, 'scripts/pdf-corpus/provenance.json');
export const SCALE = 2; // 144 DPI: 72 PDF points per inch * 2.
export const DEFAULT_TILE_SIZE_DEVICE_PX = 512;
export const TILES_PER_FIXTURE = 20;

let engineModule;
let facadeMemory;
let peakWasmHeapBytes = 0;

export function tileSizeFromEnv(env = process.env) {
  const value = env.PDF_TILE_PX;
  if (value === undefined || value === '') return DEFAULT_TILE_SIZE_DEVICE_PX;
  const tileDevicePixels = Number(value);
  if (!Number.isInteger(tileDevicePixels) || tileDevicePixels <= 0) {
    throw new Error(`PDF_TILE_PX must be a positive integer; received ${JSON.stringify(value)}`);
  }
  return tileDevicePixels;
}

export function createReport(tileDevicePixels = DEFAULT_TILE_SIZE_DEVICE_PX) {
  return {
    coldStartMs: null,
    firstPageMs: null,
    tileP50Ms: null,
    tileP95Ms: null,
    wasmHeapBytes: null,
    fixtures: [],
    configuration: {
      dpi: 144,
      tileDevicePixels,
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
}

export function observeMemory() {
  const engineBytes = engineModule?.HEAPU8?.buffer.byteLength ?? 0;
  const facadeBytes = facadeMemory?.buffer.byteLength ?? 0;
  peakWasmHeapBytes = Math.max(peakWasmHeapBytes, engineBytes + facadeBytes);
  return engineBytes + facadeBytes;
}

export async function loadColdFacade() {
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

export function percentile(samples, quantile) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(samples.length * quantile) - 1)];
}

export function roundMs(value) {
  return value === null ? null : Math.round(value * 1000) / 1000;
}

export function clipFor(info, index, tileDevicePixels = DEFAULT_TILE_SIZE_DEVICE_PX) {
  const tileSizePt = tileDevicePixels / SCALE;
  const w = Math.min(tileSizePt, info.width_pt);
  const h = Math.min(tileSizePt, info.height_pt);
  const column = index % 4;
  const row = Math.floor(index / 4) % 5;
  return {
    x: Math.min(column * tileSizePt, Math.max(0, info.width_pt - w)),
    y: Math.min(row * tileSizePt, Math.max(0, info.height_pt - h)),
    w,
    h,
  };
}

export function loadFixtures() {
  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, 'utf8'));
  return [...provenance.fixtures, ...(provenance.publicFixtures ?? [])];
}

export async function measureFixture(
  fixture,
  facade,
  tileDevicePixels = DEFAULT_TILE_SIZE_DEVICE_PX,
) {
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
      doc.render_tile(0, clipFor(info, index, tileDevicePixels), SCALE, 0);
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

export async function runBenchmark({
  tileDevicePixels = DEFAULT_TILE_SIZE_DEVICE_PX,
  fixtures = loadFixtures(),
  onFixture,
} = {}) {
  engineModule = undefined;
  facadeMemory = undefined;
  peakWasmHeapBytes = 0;
  const report = createReport(tileDevicePixels);
  const started = performance.now();
  const facade = await loadColdFacade();
  report.coldStartMs = roundMs(performance.now() - started);
  observeMemory();

  const allTileSamples = [];
  for (const fixture of fixtures) {
    const {result, tileSamples} = await measureFixture(fixture, facade, tileDevicePixels);
    report.fixtures.push(result);
    allTileSamples.push(...tileSamples);
    if (report.firstPageMs === null && result.firstPageMs !== null) {
      report.firstPageMs = result.firstPageMs;
    }
    onFixture?.(result);
  }
  report.tileP50Ms = roundMs(percentile(allTileSamples, 0.5));
  report.tileP95Ms = roundMs(percentile(allTileSamples, 0.95));
  observeMemory();
  report.wasmHeapBytes = peakWasmHeapBytes;
  return report;
}

export function sliceFullPageTiles(rgba, pageWidthDevicePx, pageHeightPt, clips, scale = SCALE) {
  return clips.map((clip) => {
    const left = Math.round(clip.x * scale);
    const top = Math.round((pageHeightPt - clip.y - clip.h) * scale);
    const width = Math.round((clip.x + clip.w) * scale) - left;
    const height = Math.round((pageHeightPt - clip.y) * scale) - top;
    const tile = new Uint8Array(width * height * 4);
    for (let row = 0; row < height; row++) {
      const sourceStart = ((top + row) * pageWidthDevicePx + left) * 4;
      tile.set(rgba.subarray(sourceStart, sourceStart + width * 4), row * width * 4);
    }
    return tile;
  });
}

export function measureRenderTopology(
  fixture,
  facade,
  tileDevicePixels = DEFAULT_TILE_SIZE_DEVICE_PX,
) {
  let doc;
  try {
    doc = facade.open_document(readFileSync(resolve(ROOT, fixture.path)));
    const info = doc.page_info(0);
    const fullPage = {x: 0, y: 0, w: info.width_pt, h: info.height_pt};
    const fullPageStarted = performance.now();
    const rgba = doc.render_tile(0, fullPage, SCALE, 0);
    const fullPageRenderMs = performance.now() - fullPageStarted;
    const pageWidthDevicePx = Math.round(info.width_pt * SCALE);
    const pageHeightDevicePx = Math.round(info.height_pt * SCALE);
    if (rgba.length !== pageWidthDevicePx * pageHeightDevicePx * 4) {
      throw new Error(`unexpected full-page RGBA length for ${fixture.id}: ${rgba.length}`);
    }

    const clips = Array.from({length: TILES_PER_FIXTURE}, (_, index) => (
      clipFor(info, index, tileDevicePixels)
    ));
    const sliceStarted = performance.now();
    const slices = sliceFullPageTiles(rgba, pageWidthDevicePx, info.height_pt, clips, SCALE);
    const clientSideSliceMs = performance.now() - sliceStarted;
    const slicedBytes = slices.reduce((total, slice) => total + slice.byteLength, 0);

    const tileSamples = [];
    for (const clip of clips) {
      const started = performance.now();
      doc.render_tile(0, clip, SCALE, 0);
      tileSamples.push(performance.now() - started);
    }
    const perTileRerenderMs = tileSamples.reduce((total, sample) => total + sample, 0);
    const estimatedFullPagePlusSliceMs = fullPageRenderMs + clientSideSliceMs;
    return {
      id: fixture.id,
      path: fixture.path,
      dpi: 144,
      pageDevicePixels: {width: pageWidthDevicePx, height: pageHeightDevicePx},
      fullPageRenderMs: roundMs(fullPageRenderMs),
      clientSideSliceMs: roundMs(clientSideSliceMs),
      estimatedFullPagePlusSliceMs: roundMs(estimatedFullPagePlusSliceMs),
      tileGrid: {
        tileDevicePixels,
        tileCount: tileSamples.length,
        perTileRerenderMs: roundMs(perTileRerenderMs),
        tileP50Ms: roundMs(percentile(tileSamples, 0.5)),
        tileP95Ms: roundMs(percentile(tileSamples, 0.95)),
      },
      perTileRerenderToFullPagePlusSliceRatio: roundMs(
        perTileRerenderMs / estimatedFullPagePlusSliceMs,
      ),
      slicedBytes,
      measurement: 'one document open; one full-page render, one client-side copy of the same 20 requested tiles, then 20 per-tile renders',
    };
  } finally {
    doc?.free();
  }
}

export function errorFirstLine(error) {
  return String(error).split('\n', 1)[0];
}
