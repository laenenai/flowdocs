// Dedicated module worker for the Safari/iPad rendering probe (Task 9).
//
// It exercises the exact production path the iPad client will use: load the
// pdfium-wasm package entry (which fetches the vendored PDFium engine WASM
// with its pinned SHA-256 and the facade WASM), open a real fixture PDF,
// render one 512x512 device-pixel tile into an OffscreenCanvas, and call
// transferToImageBitmap. The transferred ImageBitmap and a
// {ok, ms, offscreenCanvas, imageBitmap, error} record are posted back to
// scripts/pdf-probe/index.html.
//
// Prerequisites on disk: packages/pdfium-wasm/vendor/pdfium (fetch with
// `node scripts/pdfium/fetch-pdfium.mjs`), the built facade in
// packages/pdfium-wasm/pkg, and the generated fixture (rebuild with
// `node scripts/pdf-corpus/generate.mjs`).

// Served from the repository root by scripts/pdf-probe/server.mjs; keep
// these absolute so they resolve regardless of where the worker is hosted.
const PACKAGE_URL = '/packages/pdfium-wasm/js/index.mjs';
const FIXTURE_URL = '/packages/pdfium-wasm/test-fixtures/generated/text-report-en.pdf';
const TILE_DEVICE_PX = 512;

const started = performance.now();

// Capability snapshot taken before anything can fail, so the failure report
// still says explicitly which APIs this engine lacks.
const supports = {
  webAssembly: typeof WebAssembly !== 'undefined',
  offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
  transferToImageBitmap:
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function',
  imageBitmap: typeof ImageBitmap !== 'undefined',
  secureContext: isSecureContext,
};

const timings = {};
const elapsed = (label, from) => {
  timings[label] = Math.round(performance.now() - from);
};

main();

async function main() {
  let doc;
  try {
    if (!supports.webAssembly) throw new Error('WebAssembly is not supported in this worker');

    const tFetch = performance.now();
    const response = await fetch(FIXTURE_URL);
    if (!response.ok) throw new Error(`unable to fetch fixture ${FIXTURE_URL}: HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    elapsed('fetchMs', tFetch);

    // In a worker the package entry fetches the vendored engine at its
    // pinned URL, verifies the SHA-256 via Web Crypto, and instantiates the
    // facade WASM — all inside loadPdfium().
    const tInit = performance.now();
    const {loadPdfium} = await import(PACKAGE_URL);
    const facade = await loadPdfium();
    elapsed('initMs', tInit);

    const tOpen = performance.now();
    doc = facade.open_document(bytes);
    const info = doc.page_info(0);
    if (info.width_pt < TILE_DEVICE_PX || info.height_pt < TILE_DEVICE_PX) {
      throw new Error(`fixture page ${info.width_pt}x${info.height_pt}pt is smaller than a ${TILE_DEVICE_PX}pt tile`);
    }
    elapsed('openMs', tOpen);

    // The top 512x512pt square at scale 1 renders exactly 512x512 device px.
    const tRender = performance.now();
    const clip = {x: 0, y: info.height_pt - TILE_DEVICE_PX, w: TILE_DEVICE_PX, h: TILE_DEVICE_PX};
    const rgba = doc.render_tile(0, clip, 1, 0);
    const tileBytes = TILE_DEVICE_PX * TILE_DEVICE_PX * 4;
    if (rgba.length !== tileBytes) {
      throw new Error(`render_tile returned ${rgba.length} bytes, expected ${tileBytes}`);
    }
    elapsed('renderMs', tRender);

    if (!supports.offscreenCanvas) throw new Error('OffscreenCanvas is not supported in this worker');
    const tPaint = performance.now();
    const canvas = new OffscreenCanvas(TILE_DEVICE_PX, TILE_DEVICE_PX);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('unable to acquire a 2d context from the OffscreenCanvas');
    const imageData = ctx.createImageData(TILE_DEVICE_PX, TILE_DEVICE_PX);
    imageData.data.set(rgba);
    ctx.putImageData(imageData, 0, 0);
    elapsed('paintMs', tPaint);

    if (!supports.transferToImageBitmap) {
      throw new Error('OffscreenCanvas.transferToImageBitmap is not supported in this worker');
    }
    const tTransfer = performance.now();
    const bitmap = canvas.transferToImageBitmap();
    elapsed('transferMs', tTransfer);
    if (!(bitmap instanceof ImageBitmap)) {
      throw new Error('transferToImageBitmap did not return an ImageBitmap');
    }
    if (bitmap.width !== TILE_DEVICE_PX || bitmap.height !== TILE_DEVICE_PX) {
      throw new Error(`transferred ImageBitmap is ${bitmap.width}x${bitmap.height}, expected ${TILE_DEVICE_PX}x${TILE_DEVICE_PX}`);
    }

    // The page fill is opaque white; ink proves the tile is not blank.
    let nonWhitePixels = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i] < 250 || rgba[i + 1] < 250 || rgba[i + 2] < 250) nonWhitePixels++;
    }

    doc.free();
    doc = undefined;

    postMessage(
      {
        ok: true,
        ms: Math.round(performance.now() - started),
        offscreenCanvas: supports.offscreenCanvas,
        imageBitmap: true,
        error: undefined,
        tile: {width: bitmap.width, height: bitmap.height, bytes: rgba.length, nonWhitePixels},
        timings,
        supports,
        userAgent: navigator.userAgent,
        bitmap,
      },
      [bitmap],
    );
  } catch (error) {
    try {
      doc?.free();
    } catch (cleanupError) {
      // The primary failure is the one worth reporting.
      void cleanupError;
    }
    fail(error);
  }
}

// Reports a probe failure with the exact error, keeping the capability
// flags explicit so the gap (WASM, worker, OffscreenCanvas, or
// ImageBitmap) is visible in the result itself.
function fail(error) {
  postMessage({
    ok: false,
    ms: Math.round(performance.now() - started),
    offscreenCanvas: supports.offscreenCanvas,
    imageBitmap: supports.imageBitmap,
    error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    tile: null,
    timings,
    supports,
    userAgent: navigator.userAgent,
  });
}

self.addEventListener('unhandledrejection', (event) => {
  fail(event.reason instanceof Error ? event.reason : new Error(String(event.reason)));
});
