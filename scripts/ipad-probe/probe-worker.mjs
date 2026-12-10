// Physical iPad/iOS PDF probe worker. All binary assets are fetched by the
// main thread and injected here; this worker contains no fetch calls.
import {loadPdfium} from '/packages/pdfium-wasm/js/index.mjs';

let busy = false;
postMessage({type: 'ready'});

addEventListener('message', async (event) => {
  if (event.data?.type !== 'render' || busy) return;
  busy = true;
  const started = performance.now();
  const timings = {};
  let documentHandle;
  try {
    const loadStarted = performance.now();
    const facade = await loadPdfium({
      wasmBinary: new Uint8Array(event.data.engineWasm),
      facadeWasmBinary: new Uint8Array(event.data.facadeWasm),
    });
    timings.loadEngineMs = elapsed(loadStarted);

    const openStarted = performance.now();
    documentHandle = facade.open_document(new Uint8Array(event.data.pdf));
    const pageCount = documentHandle.page_count();
    if (pageCount < 1) throw new Error('the sample PDF has no pages');
    const info = documentHandle.page_info(0);
    timings.openMs = elapsed(openStarted);

    const textStarted = performance.now();
    const chars = documentHandle.text_page(0);
    const text = chars.map((char) => String.fromCodePoint(char.unicode)).join('');
    timings.textMs = elapsed(textStarted);

    const renderStarted = performance.now();
    const width = Math.round(info.width_pt);
    const height = Math.round(info.height_pt);
    if (width < 1 || height < 1 || width > 4096 || height > 4096) {
      throw new Error(`unexpected page dimensions: ${width}x${height}`);
    }
    const rgba = documentHandle.render_tile(
      0,
      {x: 0, y: 0, w: info.width_pt, h: info.height_pt},
      1,
      0,
    );
    if (rgba.length !== width * height * 4) {
      throw new Error(`render returned ${rgba.length} bytes; expected ${width * height * 4}`);
    }
    timings.renderMs = elapsed(renderStarted);

    const bitmapStarted = performance.now();
    if (typeof OffscreenCanvas !== 'function') throw new Error('OffscreenCanvas is unavailable in the worker');
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('OffscreenCanvas 2D context creation failed');
    const image = context.createImageData(width, height);
    image.data.set(rgba);
    context.putImageData(image, 0, 0);
    if (typeof canvas.transferToImageBitmap !== 'function') {
      throw new Error('OffscreenCanvas.transferToImageBitmap is unavailable');
    }
    const bitmap = canvas.transferToImageBitmap();
    if (typeof ImageBitmap !== 'function' || !(bitmap instanceof ImageBitmap)) {
      throw new Error('the transferred value is not an ImageBitmap');
    }
    timings.bitmapMs = elapsed(bitmapStarted);

    let workerNonBlankPixels = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3] > 0 && (rgba[i] < 250 || rgba[i + 1] < 250 || rgba[i + 2] < 250)) {
        workerNonBlankPixels++;
      }
    }

    documentHandle.free();
    documentHandle = undefined;
    timings.totalMs = elapsed(started);
    postMessage({
      type: 'result',
      ok: true,
      bitmap,
      documentClosed: true,
      pageCount,
      width,
      height,
      text,
      textCharCount: chars.length,
      workerNonBlankPixels,
      timings,
    }, [bitmap]);
  } catch (error) {
    try {
      documentHandle?.free();
    } catch {
      // Keep the original failure as the probe result.
    }
    postMessage({
      type: 'result',
      ok: false,
      documentClosed: documentHandle === undefined,
      error: `${error?.name ?? 'Error'}: ${error?.message ?? String(error)}`,
      timings: {...timings, totalMs: elapsed(started)},
    });
  }
});

function elapsed(started) {
  return Math.round((performance.now() - started) * 100) / 100;
}
