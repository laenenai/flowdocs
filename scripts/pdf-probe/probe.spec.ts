// Task 9 gate probe: proves the pdfium-wasm facade opens a real PDF and
// renders a 512x512 device-pixel tile inside a DEDICATED WORKER, painting
// into an OffscreenCanvas and calling transferToImageBitmap — the exact path
// the iPad client will use. WebKit is the gate engine (Safari/iPadOS);
// Chromium runs the same spec as a cross-engine control.
//
// The probe lives in scripts/pdf-probe with its own config because the repo
// has no root Playwright config. Run from the repo root:
//
//   npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=webkit
//   npx playwright test --config=scripts/pdf-probe/playwright.config.ts --project=chromium
import {expect, test} from 'playwright/test';

// The worker must fetch and compile the PDFium engine WASM plus the facade
// WASM before it can render, so the probe result needs a generous window.
const PROBE_RESULT_TIMEOUT = 60_000;

const TILE_DEVICE_PX = 512;

test('renders in a worker on WebKit', async ({page}) => {
  const response = await page.goto('/scripts/pdf-probe/index.html');
  expect(response?.ok(), `probe page returned HTTP ${response?.status()}`).toBe(true);

  // index.html sets window.__probeResult exactly once, after the worker
  // posts its result. The WASM pipeline (fetch, verify, compile, open,
  // render, transfer) is asynchronous, so wait for it instead of sampling.
  await page.waitForFunction(
    () => (window as any).__probeResult !== undefined,
    undefined,
    {timeout: PROBE_RESULT_TIMEOUT},
  );

  const result = await page.evaluate(() => (window as any).__probeResult);
  test
    .info()
    .attach('probe-result', {body: JSON.stringify(result, null, 2), contentType: 'application/json'});
  console.log(`${test.info().project.name} probe result:`, JSON.stringify(result));

  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.error).toBeUndefined();

  // Capability flags must be reported explicitly by the probe, not inferred.
  expect(result.offscreenCanvas, JSON.stringify(result)).toBe(true);
  expect(result.imageBitmap, JSON.stringify(result)).toBe(true);

  // The transferred ImageBitmap crossed the worker -> page boundary and
  // drew into the page's canvas.
  expect(result.bitmapDrawn, JSON.stringify(result)).toBe(true);

  // One 512 device-px RGBA tile, with actual (non-blank) rendered content.
  expect(result.tile.width, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.tile.height, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.tile.bytes, JSON.stringify(result)).toBe(TILE_DEVICE_PX * TILE_DEVICE_PX * 4);
  expect(result.tile.nonWhitePixels, JSON.stringify(result)).toBeGreaterThan(0);
});
