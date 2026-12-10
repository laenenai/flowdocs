// Real-browser active-content boundary proof. The viewer worker loads the real
// pinned PDFium engine and facade; only engine entry points and browser side
// effects are observed. No PDFium action or script behavior is mocked.
import {expect, test} from 'playwright/test';

const PROBE_RESULT_TIMEOUT = 60_000;
const VIEWER_PATH = '/scripts/pdf-probe/active-content-probe.html';
const ACTIVE_FIXTURES = [
  'javascript.pdf',
  'launch.pdf',
  'uri.pdf',
  'embedded-file.pdf',
  'xfa.pdf',
  'submit-form.pdf',
  'uri-openaction.pdf',
  'xfa-only.pdf',
] as const;

const COMMON_STATIC_PATHS = new Set([
  '/favicon.ico',
  VIEWER_PATH,
  '/scripts/pdf-probe/active-content-probe.mjs',
  '/packages/pdfium-wasm/js/index.mjs',
  '/packages/pdfium-wasm/js/pdfium-glue.mjs',
  '/packages/pdfium-wasm/js/resource-limits.mjs',
  '/packages/pdfium-wasm/js/decoders.mjs',
  '/packages/pdfium-wasm/pkg/pdfium_wasm.js',
  '/packages/pdfium-wasm/pkg/pdfium_wasm_bg.wasm',
  '/packages/pdfium-wasm/vendor/pdfium/pdfium.mjs',
  '/packages/pdfium-wasm/vendor/pdfium/pdfium.wasm',
  '/node_modules/pako/dist/pako_inflate.js',
]);

type ObservedRequest = {
  phase: 'document' | 'positive-control';
  method: string;
  resourceType: string;
  url: string;
};

for (const fixture of ACTIVE_FIXTURES) {
  test(`active content is inert at the browser boundary: ${fixture}`, async ({page}) => {
    await page.addInitScript(() => {
      (window as any).__pdfActiveSentinel = 0;
    });

    const requests: ObservedRequest[] = [];
    const popups: string[] = [];
    const downloads: string[] = [];
    const dialogs: Array<{type: string; message: string}> = [];
    const navigations: string[] = [];
    let phase: ObservedRequest['phase'] = 'document';

    page.on('request', (request) => {
      requests.push({
        phase,
        method: request.method(),
        resourceType: request.resourceType(),
        url: request.url(),
      });
    });
    page.on('popup', (popup) => {
      popups.push(popup.url());
      void popup.close();
    });
    page.on('download', (download) => {
      downloads.push(download.suggestedFilename());
    });
    page.on('dialog', (dialog) => {
      dialogs.push({type: dialog.type(), message: dialog.message()});
      void dialog.dismiss();
    });
    page.on('framenavigated', (frame) => {
      navigations.push(frame.url());
    });

    const viewerUrl = `${VIEWER_PATH}?fixture=${encodeURIComponent(fixture)}`;
    const response = await page.goto(viewerUrl);
    expect(response?.ok(), `probe page returned HTTP ${response?.status()}`).toBe(true);
    await page.waitForFunction(
      () => (window as any).__pdfActiveProbeResult !== undefined,
      undefined,
      {timeout: PROBE_RESULT_TIMEOUT},
    );
    // Flush posted browser events and zero-delay work after the worker's stable
    // result before requiring the side-effect collections to remain empty.
    await page.evaluate(() => new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    }));
    const result = await page.evaluate(() => (window as any).__pdfActiveProbeResult);
    const sentinel = await page.evaluate(() => (window as any).__pdfActiveSentinel);

    const fixturePath = `/packages/pdfium-wasm/test-fixtures/security/${fixture}`;
    const viewerOrigin = new URL(response?.url() ?? viewerUrl, 'http://127.0.0.1:4719').origin;
    const isUnexpectedRequest = (request: ObservedRequest) => {
      const url = new URL(request.url);
      return url.origin !== viewerOrigin ||
        (!COMMON_STATIC_PATHS.has(url.pathname) && url.pathname !== fixturePath);
    };
    const documentRequests = requests.filter((request) => request.phase === 'document');
    const unexpectedRequests = documentRequests.filter(isUnexpectedRequest);

    const observation = {
      fixture,
      project: test.info().project.name,
      result,
      sentinel,
      documentRequests,
      unexpectedRequests,
      popups,
      downloads,
      dialogs,
      navigations,
    };
    test.info().attach(`active-content-${fixture}`, {
      body: JSON.stringify(observation, null, 2),
      contentType: 'application/json',
    });
    console.log(`${test.info().project.name} active-content ${fixture}:`, JSON.stringify(observation));

    expect(result.error, JSON.stringify(observation)).toBeUndefined();
    expect(result.ok, JSON.stringify(observation)).toBe(true);
    expect(result.pageCount, JSON.stringify(observation)).toBe(1);
    expect(result.xfaEntryPointCalls, JSON.stringify(observation)).toEqual([]);
    expect(result.workerSentinels, JSON.stringify(observation)).toEqual({
      active: 0,
      activeContent: 0,
      xfaScript: 0,
    });
    if (fixture === 'xfa-only.pdf') {
      expect(result.outcome, JSON.stringify(observation)).toBe('blank-static-page');
      expect(result.nonWhitePixels, JSON.stringify(observation)).toBe(0);
    } else {
      expect(result.outcome, JSON.stringify(observation)).toBe('rendered-static-page');
      expect(result.nonWhitePixels, JSON.stringify(observation)).toBeGreaterThan(0);
    }
    expect(sentinel, JSON.stringify(observation)).toBe(0);
    expect(unexpectedRequests, JSON.stringify(observation)).toEqual([]);
    expect(popups, JSON.stringify(observation)).toEqual([]);
    expect(downloads, JSON.stringify(observation)).toEqual([]);
    expect(dialogs, JSON.stringify(observation)).toEqual([]);
    expect(navigations, JSON.stringify(observation)).toEqual([response?.url()]);

    // Positive control: this test-initiated request must be observed by the
    // exact recorder used above. It is not a committed malicious PDF fixture.
    phase = 'positive-control';
    const controlPath = `/scripts/pdf-probe/positive-control?fixture=${encodeURIComponent(fixture)}`;
    const observedControl = page.waitForEvent('request', (request) => {
      return new URL(request.url()).pathname === '/scripts/pdf-probe/positive-control';
    });
    await page.evaluate(async (url) => {
      await fetch(url);
    }, controlPath);
    expect((await observedControl).url()).toContain(controlPath);
    const controlRequests = requests.filter((request) => request.phase === 'positive-control');
    expect(controlRequests).toHaveLength(1);
    expect(controlRequests.filter(isUnexpectedRequest)).toEqual(controlRequests);
    expect(await page.evaluate(() => (window as any).__pdfActiveSentinel)).toBe(0);
  });
}
