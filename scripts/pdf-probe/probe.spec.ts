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

test('renders one 512 device-px tile in a dedicated worker', async ({page}) => {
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

  // Capability flags are reported by the worker, not inferred on the page.
  expect(result.supports.webAssembly, JSON.stringify(result)).toBe(true);
  expect(result.supports.offscreenCanvas, JSON.stringify(result)).toBe(true);
  expect(result.supports.transferToImageBitmap, JSON.stringify(result)).toBe(true);
  expect(result.supports.imageBitmap, JSON.stringify(result)).toBe(true);
  expect(result.supports.secureContext, JSON.stringify(result)).toBe(true);

  // The transferred ImageBitmap crossed the worker -> page boundary, drew
  // into the page canvas, and was read back successfully.
  expect(result.bitmapDrawn, JSON.stringify(result)).toBe(true);

  // One 512 device-px RGBA tile, with actual (non-blank) rendered content.
  expect(result.tile.width, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.tile.height, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.tile.bytes, JSON.stringify(result)).toBe(TILE_DEVICE_PX * TILE_DEVICE_PX * 4);
  expect(result.tile.nonWhitePixels, JSON.stringify(result)).toBeGreaterThan(0);

  // The page-side readback proves the transferred bitmap really reached the
  // page, not just that the worker produced bytes before the transfer.
  expect(result.pageReadback.width, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.pageReadback.height, JSON.stringify(result)).toBe(TILE_DEVICE_PX);
  expect(result.pageReadback.bytes, JSON.stringify(result)).toBe(TILE_DEVICE_PX * TILE_DEVICE_PX * 4);
  expect(result.pageReadback.nonWhitePixels, JSON.stringify(result)).toBeGreaterThan(0);
  expect(result.pageReadback.inkFraction, JSON.stringify(result)).toBeGreaterThanOrEqual(0.01);
  expect(result.pageReadback.inkFraction, JSON.stringify(result)).toBeLessThanOrEqual(0.5);
});

test('real cap errors cross the worker boundary and recover exactly once', async ({page}) => {
  const response = await page.goto('/scripts/pdf-probe/worker-cap-probe.html');
  expect(response?.ok(), `cap probe page returned HTTP ${response?.status()}`).toBe(true);
  await page.waitForFunction(
    () => (window as any).__workerCapProbeResult !== undefined,
    undefined,
    {timeout: PROBE_RESULT_TIMEOUT},
  );
  const result = await page.evaluate(() => (window as any).__workerCapProbeResult);
  test.info().attach('worker-cap-probe-result', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
  console.log(`${test.info().project.name} worker cap result:`, JSON.stringify(result));
  expect(result.ok, JSON.stringify(result)).toBe(true);

  for (const scenario of result.scenarios) {
    expect(scenario.exactTerminationAfterFatal, JSON.stringify(scenario)).toBe(1);
    expect(scenario.workersConstructed, JSON.stringify(scenario)).toBe(2);
    expect(scenario.distinctReplacementWorker, JSON.stringify(scenario)).toBe(true);
    expect(scenario.replacement.opened, JSON.stringify(scenario)).toBe(true);
    expect(scenario.replacement.pageCount, JSON.stringify(scenario)).toBeGreaterThan(0);
    expect(scenario.replacement.widthPt, JSON.stringify(scenario)).toBeGreaterThan(0);
    expect(scenario.rejections.length, JSON.stringify(scenario)).toBe(scenario.kind === 'hugePage' ? 2 : 1);
    for (const rejection of scenario.rejections) {
      expect(rejection.status, JSON.stringify(scenario)).toBe('rejected');
      expect(rejection.name, JSON.stringify(scenario)).toBe('ResourceLimitError');
      expect(rejection.code, JSON.stringify(scenario)).toBe('ResourceLimitExceeded');
      expect(rejection.message, JSON.stringify(scenario)).toMatch(/^ResourceLimitExceeded: /);
    }
  }
});
