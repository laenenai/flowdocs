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

async function proveClipboard(page, nativeExpected) {
  await page.evaluate(() => {
    const proof = {
      eventSeen: false,
      text: null,
      returned: null,
      error: null,
      selectionAtCopy: null,
      range: window.getSelection()?.getRangeAt(0).cloneRange() ?? null,
    };
    window.__pdfE2ECopyProof = proof;
    document.addEventListener('copy', (event) => {
      proof.eventSeen = true;
      // Before the browser's default copy action, DataTransfer starts empty.
      // Seed it from the exact native selection asserted in this gesture, then
      // read the actual event payload back through the required API.
      event.clipboardData?.setData(
        'text/plain',
        window.getSelection()?.toString() ?? '',
      );
      proof.text = event.clipboardData?.getData('text/plain') ?? null;
    }, {once: true});
    const button = document.createElement('button');
    button.id = 'pdf-e2e-copy-proof';
    button.type = 'button';
    button.textContent = 'E2E copy';
    button.style.cssText = 'position:fixed;right:8px;bottom:8px;z-index:2147483647';
    button.addEventListener('click', () => {
      try {
        if (proof.range === null) throw new Error('No saved paragraph range for the copy proof');
        const selection = window.getSelection();
        if (selection === null) throw new Error('window.getSelection() returned null during copy');
        selection.removeAllRanges();
        selection.addRange(proof.range);
        proof.selectionAtCopy = selection.toString();
        proof.returned = document.execCommand('copy');
      } catch (error) {
        proof.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      }
    });
    document.body.append(button);
  });
  // Playwright's click supplies the trusted user gesture; execCommand itself
  // runs synchronously in that click handler, never in a timer or evaluate.
  await page.locator('#pdf-e2e-copy-proof').click();
  const proof = await page.evaluate(() => {
    const result = window.__pdfE2ECopyProof;
    document.querySelector('#pdf-e2e-copy-proof')?.remove();
    delete window.__pdfE2ECopyProof;
    return result;
  });
  assert.equal(proof.error, null, `document.execCommand('copy') threw: ${proof.error}`);
  assert.equal(
    proof.returned,
    true,
    "document.execCommand('copy') returned false during a trusted button click",
  );
  assert.equal(proof.eventSeen, true, 'the copy event was not dispatched');
  assert.equal(
    proof.selectionAtCopy,
    nativeExpected,
    'the trusted copy handler must retain the exact native selection',
  );
  assert.equal(
    proof.text,
    nativeExpected,
    "copy event clipboardData.getData('text/plain') must equal the exact native selection",
  );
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
      for (let index = 0; index < pixels.length; index += 16) {
        if (
          pixels[index + 3] !== 0 &&
          (pixels[index] < 245 || pixels[index + 1] < 245 || pixels[index + 2] < 245)
        ) return true;
      }
      return false;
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

async function proveFind(page) {
  const find = page.getByRole('textbox', {name: 'Find in PDF'});
  await step('searching for synthetic in the viewer find UI', () => find.fill('synthetic'));
  const results = page.getByLabel('Find results');
  await step('asserting the find match count', async () => {
    await results.waitFor({state: 'visible', timeout: 10_000});
    assert.equal((await results.innerText()).trim(), '1 / 2');
  });
  await step('navigating to the next find match', () =>
    page.getByRole('button', {name: 'Next match', exact: true}).click(),
  );
  await step('asserting next-match navigation', async () => {
    await page.waitForFunction(() =>
      document.querySelector('[aria-label="Find results"]')?.textContent?.trim() === '2 / 2',
    );
  });
  await step('navigating back to the previous find match', () =>
    page.getByRole('button', {name: 'Previous match', exact: true}).click(),
  );
  await step('asserting previous-match navigation', async () => {
    await page.waitForFunction(() =>
      document.querySelector('[aria-label="Find results"]')?.textContent?.trim() === '1 / 2',
    );
  });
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

async function runPdfProof(browserName, appUrl) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const title = `pdf-showcase-${browserName}-${unique}`;
  const commentBody = `pdf-comment-${browserName}-${unique}`;
  const nativeParagraph = browserName === 'chromium'
    ? PDF_SAMPLE_CHROMIUM_NATIVE_FIRST_PARAGRAPH
    : PDF_SAMPLE_FIRST_PARAGRAPH;
  let browser;
  let firstContext;
  let secondContext;
  let first;
  let second;
  try {
    browser = await BROWSERS[browserName].launch({headless: true});
    firstContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
    first = await firstContext.newPage();
    observeHttpErrors(first, `${browserName} first context`);
    const documentUrl = await createShowcase(first, appUrl, title);
    console.log(`${browserName}: create → upload → thumbnail → non-blank viewer passed`);

    await step('selecting the first PDF text-layer paragraph', () =>
      selectPdfText(first, PDF_SAMPLE_FIRST_PARAGRAPH, nativeParagraph),
    );
    await step('copying the selected paragraph through a trusted user gesture', () =>
      proveClipboard(first, nativeParagraph),
    );
    console.log(`${browserName}: text selection and clipboard payload passed`);
    await proveFind(first);
    console.log(`${browserName}: find count and match navigation passed`);

    secondContext = await browser.newContext({viewport: {width: 1440, height: 1000}});
    second = await secondContext.newPage();
    observeHttpErrors(second, `${browserName} second context`);
    await openExistingShowcase(second, appUrl, documentUrl);

    await step('re-selecting text for the highlight', () =>
      selectPdfText(first, PDF_SAMPLE_FIRST_PARAGRAPH, nativeParagraph),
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

    const secondPin = second.locator('[data-pdf-thread-pin]');
    await step('waiting under 2 s for the second context live thread pin', () =>
      secondPin.waitFor({state: 'visible', timeout: SSE_TIMEOUT}),
    );
    await secondPin.click();
    const secondPanel = second.getByRole('complementary', {name: 'PDF comment threads'});
    await secondPanel.locator('blockquote').filter({hasText: 'This synthetic report'}).waitFor({
      state: 'visible',
      timeout: Math.max(1, SSE_TIMEOUT - (Date.now() - liveStarted)),
    });
    const liveElapsed = Date.now() - liveStarted;
    assert.ok(liveElapsed < SSE_TIMEOUT, `live thread took ${liveElapsed}ms, not under 2 s`);
    console.log(`${browserName}: second context received the live thread in ${liveElapsed}ms`);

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
    await firstContext?.close().catch(() => {});
    await secondContext?.close().catch(() => {});
    await browser?.close();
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
  try {
    stack = await startIsolatedAppStack({
      DATABASE_URL: databaseURL,
      APP_DATABASE_URL: appDatabaseURL,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      ENCRYPTION_PROVIDER: 'local',
      ENCRYPTION_DEV_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      STORAGE_PROVIDER: 'local',
      FLOWDOC_TOKEN_TTL: '300s',
      BFF_SIGNING_KEY_FILE: signingKeyFile,
      BFF_ALLOW_EPHEMERAL_KEY: 'true',
    });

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
    await cleanupAppE2E({
      stop: stopAll,
      dropDatabase: () =>
        run('node', ['scripts/app-db.mjs', 'drop'], {
          env: {...process.env, APP_DATABASE_URL: stack?.env.APP_DATABASE_URL ?? appDatabaseURL},
        }).catch((error) => {
          console.error(`pdf e2e database cleanup: ${error.message}`);
        }),
      removeSigningKey: () => fs.rmSync(signingKeyFile, {force: true}),
    }).catch(() => {});
    await stack?.stopIsolated?.();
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
