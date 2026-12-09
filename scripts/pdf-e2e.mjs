#!/usr/bin/env node
// Drives the standalone PDF showcase through the real Dex → Go BFF → Node API
// → Vite stack. One isolated stack proves the identical flow in both engines.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium, webkit} from 'playwright';

import {
  ROOT,
  deriveAppDatabaseURL,
  run,
  stopAll,
} from './app-stack.mjs';
import {signIn} from './app-browser.mjs';
import {cleanupAppE2E} from './app-e2e-cleanup.mjs';
import {startIsolatedAppStack} from './lib/isolated-app-stack.mjs';
import {
  PDF_SAMPLE_FIRST_PARAGRAPH,
  PDF_SAMPLE_CHROMIUM_NATIVE_FIRST_PARAGRAPH,
  PDF_SAMPLE_PATH,
  verifyPdfDemoSample,
} from './pdf-demo-sample.mjs';

const BROWSERS = {chromium, webkit};
const SCREENSHOTS = path.join(ROOT, 'docs/screenshots');
const VIEWER_TIMEOUT = 45_000;
const SSE_TIMEOUT = 2_000;

function requestedBrowsers() {
  const argument = process.argv.find((value) => value.startsWith('--browser='));
  if (argument === undefined) return Object.keys(BROWSERS);
  const name = argument.slice('--browser='.length);
  if (!Object.hasOwn(BROWSERS, name)) {
    throw new Error(`Unknown --browser=${name}; expected chromium or webkit`);
  }
  return [name];
}

function observeHttpErrors(page, label) {
  page.on('response', (response) => {
    if (response.status() < 400) return;
    void response.text().then((body) => {
      console.error(
        `${label}: HTTP ${response.status()} ${response.request().method()} ${response.url()}\n${body}`,
      );
    }).catch((error) => {
      console.error(`${label}: could not read HTTP error response: ${String(error)}`);
    });
  });
}

async function installSseObservation(context) {
  await context.addInitScript(() => {
    const state = {requests: [], events: [], errors: []};
    window.__pdfSse = state;
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
      if (!url.includes('/comments/events')) return response;

      const requestIndex = state.requests.push({
        url: response.url || url,
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        chunks: [],
      }) - 1;
      if (response.body === null) {
        state.errors.push({requestIndex, error: 'comments event response had no body to tee'});
        return response;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const {done, value} = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            const chunk = decoder.decode(value, {stream: true});
            state.requests[requestIndex].chunks.push(chunk);
            buffer += chunk;
            let separator = buffer.indexOf('\n\n');
            while (separator !== -1) {
              const frame = buffer.slice(0, separator);
              buffer = buffer.slice(separator + 2);
              const lines = frame.split('\n');
              const eventName = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
              const data = lines
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).trimStart())
                .join('\n');
              if (eventName === 'comments' && data !== '') {
                state.events.push({
                  ...JSON.parse(data),
                  requestIndex,
                  observedAt: Date.now(),
                  // Atomic causality snapshot: this runs before the app gets
                  // the event bytes, so a pin cannot win a Node polling race.
                  pinAlreadyVisible:
                    document.querySelector('[data-pdf-thread-pin]')?.getClientRects().length > 0,
                });
              }
              separator = buffer.indexOf('\n\n');
            }
            // Record every frame before releasing the identical bytes to the
            // app, so clone-side scheduling cannot make SSE lag behind its pin.
            controller.enqueue(value);
          } catch (error) {
            state.errors.push({requestIndex, error: String(error)});
            controller.error(error);
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  });
}

async function observedText(page) {
  if (!page || page.isClosed()) return '<page unavailable>';
  try {
    return await page.locator('body').innerText({timeout: 2_000});
  } catch (error) {
    return `<could not read page body: ${String(error)}>`;
  }
}

async function step(description, action) {
  try {
    return await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${description} failed: ${message}`, {cause: error});
  }
}

/** Selects a literal run across the real PDFium text-layer spans. */
async function selectPdfText(page, expected, nativeExpected) {
  const selected = await page.evaluate((text) => {
    const spans = Array.from(document.querySelectorAll(
      '[data-page="1"] .lce-pdf-text-layer [data-pdf-text-span]',
    ));
    const joined = spans.map((span) => span.textContent ?? '').join('');
    const start = joined.indexOf(text);
    if (start < 0) {
      throw new Error(
        `Could not find the expected paragraph in page 1 text. ` +
        `Expected ${JSON.stringify(text)}; received ${JSON.stringify(joined)}`,
      );
    }
    const end = start + text.length;
    let cursor = 0;
    let startPoint;
    let endPoint;
    for (const span of spans) {
      const node = span.firstChild;
      if (node === null) continue;
      const length = node.textContent?.length ?? 0;
      if (startPoint === undefined && start >= cursor && start <= cursor + length) {
        startPoint = {node, offset: start - cursor};
      }
      if (end >= cursor && end <= cursor + length) {
        endPoint = {node, offset: end - cursor};
        break;
      }
      cursor += length;
    }
    if (startPoint === undefined || endPoint === undefined) {
      throw new Error('Could not map the expected paragraph to DOM text-node boundaries');
    }
    const range = document.createRange();
    range.setStart(startPoint.node, startPoint.offset);
    range.setEnd(endPoint.node, endPoint.offset);
    const selection = window.getSelection();
    if (selection === null) throw new Error('window.getSelection() returned null');
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  }, expected);
  assert.equal(
    selected,
    nativeExpected,
    'window.getSelection() must equal the exact native sample selection',
  );
  await page.locator('[data-page="1"] .lce-pdf-text-layer').dispatchEvent('mouseup');
}

async function proveClipboard(page, expectedSelection, expectedClipboardText) {
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.evaluate(() => {
    const savedRange = window.getSelection()?.getRangeAt(0).cloneRange() ?? null;
    if (savedRange === null) throw new Error('No PDF selection to preserve across the sentinel copy');
    window.__pdfE2ECopyRange = savedRange;
    window.__pdfE2ECopySaved = {
      text: savedRange.toString(),
      startConnected: savedRange.startContainer.isConnected,
    };
    const sentinel = document.createElement('textarea');
    sentinel.id = 'pdf-e2e-sentinel-source';
    sentinel.value = 'pdf-e2e-sentinel';
    sentinel.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647';
    document.body.append(sentinel);
    sentinel.focus();
    sentinel.select();
  });
  // A native sentinel copy detects a no-op selection copy that would otherwise
  // reuse the previous clipboard value. The expected selection is never seeded.
  await page.keyboard.press(`${modifier}+c`);
  await page.evaluate((selectionText) => {
    document.querySelector('#pdf-e2e-sentinel-source')?.remove();
    const textLayer = document.querySelector('[data-page="1"] .lce-pdf-text-layer');
    if (textLayer === null) throw new Error('Missing page 1 text layer for native copy');
    textLayer.tabIndex = -1;
    textLayer.focus({preventScroll: true});
    const selection = window.getSelection();
    if (selection === null) throw new Error('window.getSelection() returned null before native copy');
    // The text layer can re-render between the selection and this copy (the
    // viewer replaces spans when its own state updates), which detaches the
    // saved Range and would silently restore an empty selection. Restoring the
    // saved Range is the normal path; rebuilding the identical range from the
    // current spans is the fallback, and the proof records which path ran.
    const rebuildRange = (text) => {
      const spans = Array.from(
        textLayer.querySelectorAll('[data-pdf-text-span]'),
      );
      const joined = spans.map((span) => span.textContent ?? '').join('');
      const start = joined.indexOf(text);
      if (start < 0) return null;
      const end = start + text.length;
      let cursor = 0;
      let startPoint;
      let endPoint;
      for (const span of spans) {
        const node = span.firstChild;
        if (node === null) continue;
        const length = node.textContent?.length ?? 0;
        if (startPoint === undefined && start >= cursor && start <= cursor + length) {
          startPoint = {node, offset: start - cursor};
        }
        if (end >= cursor && end <= cursor + length) {
          endPoint = {node, offset: end - cursor};
          break;
        }
        cursor += length;
      }
      if (startPoint === undefined || endPoint === undefined) return null;
      const range = document.createRange();
      range.setStart(startPoint.node, startPoint.offset);
      range.setEnd(endPoint.node, endPoint.offset);
      return range;
    };
    selection.removeAllRanges();
    selection.addRange(window.__pdfE2ECopyRange);
    let restoredByRebuild = false;
    const savedStartConnected =
      window.__pdfE2ECopyRange?.startContainer.isConnected ?? false;
    if (!savedStartConnected || selection.toString() === '') {
      const rebuilt = rebuildRange(selectionText);
      if (rebuilt === null) {
        throw new Error('Could not rebuild the PDF selection from the current text layer');
      }
      selection.removeAllRanges();
      selection.addRange(rebuilt);
      restoredByRebuild = true;
    }
    window.__pdfE2ECopyProof = {
      eventSeen: false,
      eventText: null,
      selectionAtCopy: window.getSelection()?.toString() ?? null,
      selectionRangeCount: window.getSelection()?.rangeCount ?? null,
      savedText: window.__pdfE2ECopySaved?.text ?? null,
      savedStartConnected: window.__pdfE2ECopySaved?.startConnected ?? null,
      restoredStartConnected: savedStartConnected,
      restoredByRebuild,
    };
    document.addEventListener('copy', (event) => {
      window.__pdfE2ECopyProof.eventSeen = true;
      // Observation only: clipboardData starts empty in some engines. Never
      // seed it. Independent proof comes from a native clipboard paste below.
      window.__pdfE2ECopyProof.eventText =
        event.clipboardData?.getData('text/plain') ?? null;
    }, {once: true});
  }, expectedSelection);
  await page.keyboard.press(`${modifier}+c`);
  await page.waitForFunction(() => window.__pdfE2ECopyProof?.eventSeen === true);
  await page.evaluate(() => {
    const textarea = document.createElement('textarea');
    textarea.id = 'pdf-e2e-native-paste';
    textarea.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647';
    document.body.append(textarea);
    textarea.focus();
  });
  await page.keyboard.press(`${modifier}+v`);
  await page.waitForFunction(() =>
    document.querySelector('#pdf-e2e-native-paste')?.value.length > 0,
  );
  const proof = await page.evaluate(() => {
    const result = {
      ...window.__pdfE2ECopyProof,
      pastedText: document.querySelector('#pdf-e2e-native-paste')?.value ?? null,
    };
    document.querySelector('#pdf-e2e-native-paste')?.remove();
    delete window.__pdfE2ECopyProof;
    delete window.__pdfE2ECopyRange;
    delete window.__pdfE2ECopySaved;
    return result;
  });
  assert.equal(
    proof.selectionAtCopy,
    expectedSelection,
    'the focused text layer must retain the exact native selection before copying: ' +
      `rangeCount=${proof.selectionRangeCount} savedTextLength=${proof.savedText?.length} ` +
      `savedStartConnected=${proof.savedStartConnected} restoredStartConnected=${proof.restoredStartConnected} ` +
      `selectionAtCopyLength=${proof.selectionAtCopy?.length}`,
  );
  // Native text clipboard canonicalizes CRLF to LF. Keep the DOM selection's
  // CRLF assertion separate, and assert the independently pasted clipboard
  // representation exactly rather than normalizing the received value.
  assert.ok(proof.pastedText?.length > 0, 'native keyboard paste returned an empty payload');
  assert.notEqual(
    proof.pastedText,
    'pdf-e2e-sentinel',
    'native selection copy must replace the sentinel clipboard rather than reusing it',
  );
  assert.equal(
    proof.pastedText,
    expectedClipboardText,
    'native keyboard copy/paste must independently return the expected clipboard text',
  );
  return {
    method: `native keyboard sentinel/selection ${modifier}+c / ${modifier}+v paste`,
    copyEventText: proof.eventText,
    rebuiltSelection: proof.restoredByRebuild === true,
  };
}

async function waitForViewer(page) {
  await page.getByRole('dialog', {name: /^PDF:/}).waitFor({
    state: 'visible',
    timeout: VIEWER_TIMEOUT,
  });
  await page.locator('[data-page="1"] canvas').first().waitFor({
    state: 'visible',
    timeout: VIEWER_TIMEOUT,
  });
  await page.locator(
    '[data-page="1"] .lce-pdf-text-layer [data-pdf-text-span]',
  ).first().waitFor({state: 'visible', timeout: VIEWER_TIMEOUT});
}

async function assertNonBlankPage(page) {
  await page.waitForFunction(() => {
    const canvases = Array.from(document.querySelectorAll('[data-page="1"] canvas'));
    return canvases.some((canvas) => {
      if (canvas.width < 2 || canvas.height < 2) return false;
      const context = canvas.getContext('2d');
      if (context === null) return false;
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let inkPixels = 0;
      for (let index = 0; index < pixels.length; index += 4) {
        if (
          pixels[index + 3] !== 0 &&
          (pixels[index] < 245 || pixels[index + 1] < 245 || pixels[index + 2] < 245)
        ) inkPixels += 1;
      }
      return inkPixels / (pixels.length / 4) >= 0.005;
    });
  }, undefined, {timeout: VIEWER_TIMEOUT});
}

async function openFirstPdf(page) {
  await step('waiting for the uploaded PDF thumbnail', async () => {
    const thumbnail = page.getByRole('img', {name: /^Page 1 thumbnail for /});
    await thumbnail.waitFor({state: 'visible', timeout: VIEWER_TIMEOUT});
    await page.waitForFunction(() => {
      const image = document.querySelector('img[alt^="Page 1 thumbnail for "]');
      return image?.complete === true && image.naturalWidth > 0 && image.naturalHeight > 0;
    }, undefined, {timeout: VIEWER_TIMEOUT});
  });
  await step('opening the PDF viewer', () =>
    page.getByRole('button', {name: 'Open PDF 1', exact: true}).click(),
  );
  await step('waiting for the real engine page and text layer', () => waitForViewer(page));
  await step('asserting the rendered page is non-blank', () => assertNonBlankPage(page));
}

async function createShowcase(page, appUrl, title) {
  await step('signing in as demo', () => signIn(page, appUrl));
  await step('opening the standalone PDF gallery', () =>
    page.goto(`${appUrl}/pdf`, {waitUntil: 'domcontentloaded'}),
  );
  await step('entering the PDF review title', () =>
    page.getByLabel('PDF document title').fill(title),
  );
  await step('creating the standalone PDF document', () =>
    page.getByRole('button', {name: 'New PDF review', exact: true}).click(),
  );
  await step('waiting for the standalone document route', () =>
    page.waitForURL(/\/pdf\/[0-9a-f-]+$/i, {timeout: 30_000}),
  );
  await step('uploading showcase.pdf', () =>
    page.getByLabel('PDF file', {exact: true}).setInputFiles(PDF_SAMPLE_PATH),
  );
  await openFirstPdf(page);
  return page.url();
}

async function openExistingShowcase(page, appUrl, documentUrl) {
  await step('signing in the second context as demo', () => signIn(page, appUrl));
  await step('opening the same standalone document in the second context', () =>
    page.goto(documentUrl, {waitUntil: 'domcontentloaded'}),
  );
  await openFirstPdf(page);
}

async function assertVisibleFindMatch(page, counter) {
  await page.waitForFunction((expected) =>
    document.querySelector('[aria-label="Find results"]')?.textContent?.trim() === expected,
  counter);
  await page.waitForFunction(() => {
    const current = globalThis.CSS?.highlights?.get('flowdoc-pdf-find-current');
    if (current === undefined) return false;
    const ranges = Array.from(current);
    return ranges.length > 0 && ranges.every(
      (range) => range.toString().toLowerCase() === 'synthetic',
    );
  }, undefined, {timeout: 10_000});
}

async function proveFind(page) {
  const find = page.getByRole('textbox', {name: 'Find in PDF'});
  await step('searching for synthetic in the viewer find UI', () => find.fill('synthetic'));
  const results = page.getByLabel('Find results');
  await step('asserting the find match count', async () => {
    await results.waitFor({state: 'visible', timeout: 10_000});
    assert.equal((await results.innerText()).trim(), '1 / 2');
  });
  await step('asserting the first match is visibly highlighted', () =>
    assertVisibleFindMatch(page, '1 / 2'),
  );
  await step('navigating to the next find match', () =>
    page.getByRole('button', {name: 'Next match', exact: true}).click(),
  );
  await step('asserting next-match navigation and visible highlight', () =>
    assertVisibleFindMatch(page, '2 / 2'),
  );
  await step('navigating back to the previous find match', () =>
    page.getByRole('button', {name: 'Previous match', exact: true}).click(),
  );
  await step('asserting previous-match navigation and visible highlight', () =>
    assertVisibleFindMatch(page, '1 / 2'),
  );
  await find.fill('');
}

async function proveResolvedPersistence(page, commentBody) {
  await step('reloading the standalone document', () =>
    page.reload({waitUntil: 'domcontentloaded'}),
  );
  await openFirstPdf(page);
  const pin = page.locator('[data-pdf-thread-pin][title="Resolved thread"]');
  await step('asserting the resolved thread pin persisted', () =>
    pin.waitFor({state: 'visible', timeout: 30_000}),
  );
  await step('asserting the highlight geometry persisted', async () => {
    assert.ok(
      await page.locator('[data-pdf-annotation-quad]').count() > 0,
      'the highlight quads must survive reload',
    );
  });
  await pin.click();
  const panel = page.getByRole('complementary', {name: 'PDF comment threads'});
  await step('asserting the comment and resolved action persisted', async () => {
    await panel.getByText(commentBody, {exact: true}).waitFor({
      state: 'visible',
      timeout: 15_000,
    });
    await panel.getByRole('button', {name: 'Reopen thread', exact: true}).waitFor({
      state: 'visible',
      timeout: 15_000,
    });
    assert.equal(
      (await panel.locator('blockquote').textContent()).trim(),
      PDF_SAMPLE_FIRST_PARAGRAPH,
    );
  });
}

/**
 * Proves the engine can map synthesized input to the page before any product
 * code runs.
 *
 * On macOS, a locked or sleeping display moves the engine's window offscreen.
 * Playwright then computes click points against a stale layout and every
 * real click misses — reported as `<html> intercepts pointer events`, once
 * per click, 30 seconds each. That symptom looks exactly like a broken page.
 * Fail fast here instead, naming the actual remedy.
 */
async function verifyBrowserInput(page, browserName) {
  await page.setContent(
    '<button id="pdf-e2e-input-probe" style="margin:24px;padding:12px">probe</button>',
  );
  await page.evaluate(() => {
    window.__pdfE2eProbeClicked = false;
    document.getElementById('pdf-e2e-input-probe').addEventListener('click', () => {
      window.__pdfE2eProbeClicked = true;
    });
  });
  const remedy = process.platform === 'darwin'
    ? 'On macOS this happens when the display is locked or asleep: unlock it, or run the proof under ' +
      '`caffeinate -dimsu` so the window stays onscreen.'
    : 'The host cannot deliver input to the browser; check for a locked display or session.';
  try {
    await page.locator('#pdf-e2e-input-probe').click({timeout: 5_000});
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
    throw new Error(
      `${browserName}: the browser cannot deliver input before any PDF code runs (${detail}). ${remedy}`,
    );
  }
  assert.equal(
    await page.evaluate(() => window.__pdfE2eProbeClicked),
    true,
    `${browserName}: the input probe button never received the click. ${remedy}`,
  );
}

async function runPdfProof(browserName, appUrl) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const title = `pdf-showcase-${browserName}-${unique}`;
  const commentBody = `pdf-comment-${browserName}-${unique}`;
  const nativeParagraph = browserName === 'chromium'
    ? PDF_SAMPLE_CHROMIUM_NATIVE_FIRST_PARAGRAPH
    : PDF_SAMPLE_FIRST_PARAGRAPH;
  const nativeClipboardParagraph = PDF_SAMPLE_CHROMIUM_NATIVE_FIRST_PARAGRAPH
    .replaceAll('\r\n', '\n');
  let browser;
  let firstContext;
  let secondContext;
  let first;
  let second;
  try {
    browser = await BROWSERS[browserName].launch({headless: true});
    firstContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
    await installSseObservation(firstContext);
    first = await firstContext.newPage();
    observeHttpErrors(first, `${browserName} first context`);
    await verifyBrowserInput(first, browserName);
    const documentUrl = await createShowcase(first, appUrl, title);
    console.log(`${browserName}: create → upload → thumbnail → non-blank viewer passed`);

    await step('selecting the first PDF text-layer paragraph', () =>
      selectPdfText(first, PDF_SAMPLE_FIRST_PARAGRAPH, nativeParagraph),
    );
    const clipboardProof = await step('copying and pasting the selected paragraph natively', () =>
      proveClipboard(first, nativeParagraph, nativeClipboardParagraph),
    );
    console.log(
      `${browserName}: text selection and clipboard payload passed via ${clipboardProof.method} ` +
      `(copy event text ${JSON.stringify(clipboardProof.copyEventText)}, ` +
      `selection rebuilt after re-render: ${clipboardProof.rebuiltSelection})`,
    );
    await proveFind(first);
    console.log(`${browserName}: find count and match navigation passed`);

    secondContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
    await installSseObservation(secondContext);
    second = await secondContext.newPage();
    observeHttpErrors(second, `${browserName} second context`);
    await openExistingShowcase(second, appUrl, documentUrl);

    await step('re-selecting text for the highlight', () =>
      selectPdfText(first, PDF_SAMPLE_FIRST_PARAGRAPH, nativeParagraph),
    );
    const secondPin = second.locator('[data-pdf-thread-pin]');
    assert.equal(
      await secondPin.count(),
      0,
      'fresh second context must not have a thread pin before highlight creation',
    );
    const liveStarted = Date.now();
    await step('clicking the highlight tool', () =>
      first.getByRole('button', {name: 'Highlight', exact: true}).click(),
    );
    const firstPanel = first.getByRole('complementary', {name: 'PDF comment threads'});
    await step('asserting the new highlight comment thread', async () => {
      await firstPanel.waitFor({state: 'visible', timeout: 15_000});
      assert.equal(
        (await firstPanel.locator('blockquote').textContent()).trim(),
        PDF_SAMPLE_FIRST_PARAGRAPH,
      );
    });

    const annotationId = await first.locator('[data-annotation-id]').first()
      .getAttribute('data-annotation-id');
    assert.ok(annotationId, 'the new highlight must expose its annotation id for SSE correlation');
    // Causality order matters: observe the frame before admitting any DOM pin.
    // The annotation adapter re-lists only on this subscription, never polling.
    await step('observing the annotation creation event before the live pin', async () => {
      await second.waitForFunction((expectedAnnotationId) => {
        const state = window.__pdfSse;
        return state.events.some((event) => {
          if (event.annotationId !== expectedAnnotationId || event.kind !== 'created') return false;
          const request = state.requests[event.requestIndex];
          return request?.contentType.includes('text/event-stream') && request.chunks.length > 0;
        });
      }, annotationId, {timeout: Math.max(1, SSE_TIMEOUT - (Date.now() - liveStarted))});
    });
    await step('waiting for the pin after its observed SSE event', () =>
      secondPin.waitFor({
        state: 'visible',
        timeout: Math.max(1, SSE_TIMEOUT - (Date.now() - liveStarted)),
      }),
    );
    const pinVisibleAt = Date.now();
    const sseProof = await second.evaluate((expectedAnnotationId) => {
      const state = window.__pdfSse;
      const event = state.events.find(
        (candidate) => candidate.annotationId === expectedAnnotationId && candidate.kind === 'created',
      );
      const request = state.requests[event.requestIndex];
      return {
        annotationId: event.annotationId,
        kind: event.kind,
        observedAt: event.observedAt,
        pinAlreadyVisible: event.pinAlreadyVisible,
        requestCount: state.requests.length,
        status: request.status,
        contentType: request.contentType,
        chunkCount: request.chunks.length,
        errorCount: state.errors.length,
      };
    }, annotationId);
    assert.equal(sseProof.status, 200);
    assert.match(sseProof.contentType, /text\/event-stream/);
    assert.ok(sseProof.chunkCount > 0);
    assert.equal(sseProof.errorCount, 0, `SSE tee errors: ${JSON.stringify(sseProof)}`);
    assert.equal(
      sseProof.pinAlreadyVisible,
      false,
      'the atomic SSE-frame snapshot found a pin already visible before its bytes reached the app',
    );
    assert.ok(
      sseProof.observedAt <= pinVisibleAt,
      `SSE event ${sseProof.observedAt} must precede pin ${pinVisibleAt}`,
    );
    await secondPin.click();
    const secondPanel = second.getByRole('complementary', {name: 'PDF comment threads'});
    await secondPanel.locator('blockquote').filter({hasText: 'This synthetic report'}).waitFor({
      state: 'visible',
      timeout: Math.max(1, SSE_TIMEOUT - (Date.now() - liveStarted)),
    });
    const liveElapsed = Date.now() - liveStarted;
    assert.ok(liveElapsed < SSE_TIMEOUT, `live thread took ${liveElapsed}ms, not under 2 s`);
    console.log(
      `${browserName}: second context received the live thread in ${liveElapsed}ms; ` +
      `fetch-tee SSE proof HTTP ${sseProof.status} ${sseProof.contentType}, ` +
      `${sseProof.chunkCount} chunks, annotationId=${sseProof.annotationId}, ` +
      `streams=${sseProof.requestCount}, pinBeforeEvent=${sseProof.pinAlreadyVisible}, ` +
      `eventAt=${sseProof.observedAt}, pinAt=${pinVisibleAt}, ` +
      `Δ=${pinVisibleAt - sseProof.observedAt}ms`,
    );

    await step('adding a comment reply', async () => {
      await firstPanel.getByRole('textbox', {name: 'Reply to PDF thread'}).fill(commentBody);
      await firstPanel.getByRole('button', {name: 'Reply', exact: true}).click();
      await firstPanel.getByText(commentBody, {exact: true}).waitFor({
        state: 'visible',
        timeout: 15_000,
      });
    });
    await step('asserting the comment arrives in the second context over SSE', () =>
      secondPanel.getByText(commentBody, {exact: true}).waitFor({
        state: 'visible',
        timeout: SSE_TIMEOUT,
      }),
    );

    await step('resolving the thread in the second context', () =>
      secondPanel.getByRole('button', {name: 'Resolve thread', exact: true}).click(),
    );
    await step('asserting the second context resolved state', () =>
      secondPanel.getByRole('button', {name: 'Reopen thread', exact: true}).waitFor({
        state: 'visible',
        timeout: 15_000,
      }),
    );
    await step('asserting the first context receives the resolve over SSE', () =>
      firstPanel.getByRole('button', {name: 'Reopen thread', exact: true}).waitFor({
        state: 'visible',
        timeout: 15_000,
      }),
    );
    console.log(`${browserName}: highlight, comment, live SSE, and resolve passed`);

    await proveResolvedPersistence(first, commentBody);
    await proveResolvedPersistence(second, commentBody);
    console.log(`${browserName}: annotation, comment, and resolved state survived both reloads`);

    const screenshot = path.join(SCREENSHOTS, `pdf-showcase-${browserName}.png`);
    await first.screenshot({path: screenshot, fullPage: true});
    console.log(`${browserName}: screenshot ${path.relative(ROOT, screenshot)}`);
  } catch (error) {
    console.error(`${browserName}: failed — ${String(error)}`);
    console.error(`${browserName} first page body:\n${await observedText(first)}`);
    console.error(`${browserName} second page body:\n${await observedText(second)}`);
    throw error;
  } finally {
    try {
      await firstContext?.close();
    } finally {
      try {
        await secondContext?.close();
      } finally {
        await browser?.close();
      }
    }
  }
}

async function main() {
  const browsers = requestedBrowsers();
  verifyPdfDemoSample();
  fs.mkdirSync(SCREENSHOTS, {recursive: true});

  const keyDir = path.join(ROOT, '.e2e');
  const signingKeyFile = path.join(keyDir, `flowdoc-pdf-e2e-${process.pid}-signing-key.pem`);
  fs.mkdirSync(keyDir, {recursive: true});
  fs.rmSync(signingKeyFile, {force: true});
  const databaseURL =
    process.env.DATABASE_URL ??
    'postgres://lexical:lexical@127.0.0.1:5435/flowdoc_pdf_test';
  const appDatabaseURL = deriveAppDatabaseURL(
    databaseURL,
    `flowdoc_pdf_e2e_${process.pid}`,
  );

  let stack;
  let startupPromise;
  let teardownPromise;
  const teardown = () => {
    teardownPromise ??= (async () => {
      try {
        await cleanupAppE2E({
          stop: stopAll,
          dropDatabase: async () => {
            if (stack?.env.APP_DATABASE_URL === undefined) return;
            await run('node', ['scripts/app-db.mjs', 'drop'], {
              env: {...process.env, APP_DATABASE_URL: stack.env.APP_DATABASE_URL},
            });
          },
          removeSigningKey: () => fs.rmSync(signingKeyFile, {force: true}),
        });
      } finally {
        await stack?.stopIsolated?.();
      }
    })();
    return teardownPromise;
  };
  const signalHandlers = new Map([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ].map(([signal, code]) => [signal, () => {
    void (async () => {
      try {
        // A signal during startup waits for startIsolatedAppStack's own
        // failed/complete setup cleanup before the common final teardown.
        await startupPromise?.catch(() => undefined);
        await teardown();
        process.exit(code);
      } catch (error) {
        console.error(
          `pdf e2e teardown after ${signal} failed: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      }
    })();
  }]));
  for (const [signal, handler] of signalHandlers) process.once(signal, handler);

  try {
    startupPromise = startIsolatedAppStack({
      DATABASE_URL: databaseURL,
      APP_DATABASE_URL: appDatabaseURL,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      ENCRYPTION_PROVIDER: 'local',
      ENCRYPTION_DEV_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      STORAGE_PROVIDER: 'local',
      FLOWDOC_TOKEN_TTL: '300s',
      PDF_FEATURE_ENABLED: 'true',
      BFF_PDF_ENABLED: 'true',
      BFF_SIGNING_KEY_FILE: signingKeyFile,
      BFF_ALLOW_EPHEMERAL_KEY: 'true',
    }, {installCleanup: () => {}});
    stack = await startupPromise;
    startupPromise = undefined;

    // There is deliberately no public browser archive route in this showcase.
    // Prove the service-level round-trip against this isolated, migrated DB and
    // keep the missing browser UI explicit in the output and task report.
    console.log('archive gap: the standalone showcase exposes no public archive export/re-import UI');
    await run(
      'npm',
      ['test', '-w', '@lexical-collab/server', '--', 'src/pdf-annotations-export.test.ts'],
      {
        env: {...stack.env, TEST_DATABASE_URL: stack.env.DATABASE_URL},
        timeoutMs: 180_000,
      },
    );
    console.log('archive service: PDF annotation/comment round-trip suite passed');

    for (const browserName of browsers) {
      await runPdfProof(browserName, stack.appUrl);
      console.log(`${browserName}: PASS`);
    }
    console.log(`pdf e2e: all checks passed (${browsers.join(', ')})`);
  } finally {
    try {
      await teardown();
    } finally {
      for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await main();
  } catch (error) {
    process.exitCode = 1;
    console.error(`pdf e2e: failed — ${error instanceof Error ? error.message : String(error)}`);
  }
}
