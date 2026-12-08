#!/usr/bin/env node
// Playwright proof for the real app. The same browser context owns both tabs,
// so they share the BFF session cookie. Optional hooks add the scheduled token
// refresh and BFF/key-rotation proofs used by scripts/app-e2e.mjs.
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium} from 'playwright';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function observedText(page) {
  if (!page || page.isClosed()) return '<page unavailable>';
  try {
    return await page.locator('body').innerText({timeout: 2_000});
  } catch (error) {
    return `<could not read page body: ${String(error)}>`;
  }
}

async function waitUntil(predicate, timeoutMs, description) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(200);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
}

function dexFields(page) {
  return {
    login: page.locator('input[name="login"], #login').first(),
    password: page.locator('input[name="password"], #password').first(),
  };
}

async function signIn(page, appUrl) {
  await page.goto(appUrl, {waitUntil: 'domcontentloaded'});
  const signInButton = page.getByRole('button', {name: 'Sign in with Dex'});
  // A new context, and a context retained across a BFF restart, must both see
  // this button. In particular this proves the in-memory session was dropped.
  await signInButton.waitFor({state: 'visible', timeout: 30_000});
  await signInButton.click();

  const documentsTitle = page.locator('#new-document-title');
  const {login, password} = dexFields(page);
  await Promise.race([
    login.waitFor({state: 'visible', timeout: 20_000}),
    documentsTitle.waitFor({state: 'visible', timeout: 30_000}),
  ]);

  // Dex normally shows its password form. If an existing Dex-side session
  // completes immediately, the BFF login is still fresh and lands on documents.
  if (!(await documentsTitle.isVisible())) {
    let loginField = page.locator('input[name="login"]').first();
    if ((await loginField.count()) === 0) loginField = page.locator('#login').first();
    let passwordField = page.locator('input[name="password"]').first();
    if ((await passwordField.count()) === 0) passwordField = page.locator('#password').first();
    await loginField.fill(process.env.DEX_LOGIN ?? 'demo@flowdoc.local');
    await passwordField.fill(process.env.DEX_PASSWORD ?? 'flowdoc-demo');
    await page.locator('button[type="submit"], input[type="submit"]').first().click();
  }

  await documentsTitle.waitFor({state: 'visible', timeout: 30_000});
}

async function openPair(context, page1, documentUrl) {
  await page1.goto(documentUrl, {waitUntil: 'domcontentloaded'});
  const page2 = await context.newPage();
  await page2.goto(documentUrl, {waitUntil: 'domcontentloaded'});
  await Promise.all([
    page1.locator('[contenteditable="true"]').first().waitFor({state: 'visible', timeout: 30_000}),
    page2.locator('[contenteditable="true"]').first().waitFor({state: 'visible', timeout: 30_000}),
    page1.locator('.status-connected').waitFor({state: 'visible', timeout: 30_000}),
    page2.locator('.status-connected').waitFor({state: 'visible', timeout: 30_000}),
  ]);
  return page2;
}

async function typeAndAssertSync(page1, page2, marker) {
  const editor = page1.locator('[contenteditable="true"]').first();
  await editor.click();
  await page1.keyboard.press('End');
  await page1.keyboard.type(` ${marker}`);
  await page2.waitForFunction(
    (expected) => document.body.innerText.includes(expected),
    marker,
    {timeout: 5_000},
  );
  // Check the reverse rendering too: this is specifically a two-editor proof,
  // not only a document-title or REST response assertion.
  if (!(await page1.locator('body').innerText()).includes(marker)) {
    throw new Error(`Source editor did not retain marker ${marker}`);
  }
}

async function jwksKeyId(appUrl) {
  const response = await fetch(new URL('/.well-known/jwks.json', appUrl), {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`JWKS returned HTTP ${response.status}`);
  const payload = await response.json();
  const kid = payload.keys?.[0]?.kid;
  if (!kid) throw new Error('JWKS did not contain a key id');
  return kid;
}

export async function runAppTwoTabSync({
  appUrl = process.env.APP_URL ?? 'http://localhost:5173',
  collabPort = process.env.APP_COLLAB_PORT ?? 1234,
  proveRefresh = false,
  restartBff,
} = {}) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const documentTitle = `two-tab-sync-${unique}`;
  const markers = [`marker-one-${unique}`, `marker-two-${unique}`, `marker-three-${unique}`];
  let browser;
  let page1;
  let page2;

  try {
    browser = await chromium.launch({headless: true});
    const context = await browser.newContext();
    page1 = await context.newPage();

    const tokenResponses = [];
    const collabSockets = [];
    let navigations = 0;
    page1.on('response', (response) => {
      if (new URL(response.url()).pathname === '/bff/collab-token' && response.ok()) {
        tokenResponses.push({response, receivedAt: Date.now()});
      }
    });
    page1.on('websocket', (socket) => {
      if (new URL(socket.url()).port === String(collabPort)) collabSockets.push(socket);
    });
    page1.on('framenavigated', (frame) => {
      if (frame === page1.mainFrame()) navigations += 1;
    });

    await signIn(page1, appUrl);
    console.log('proof 1/4: Dex login passed');
    await page1.locator('#new-document-title').fill(documentTitle);
    await page1.getByRole('button', {name: 'New document', exact: true}).click();
    await page1.waitForURL(/\/doc\//, {timeout: 30_000});
    const documentUrl = page1.url();
    // openPair navigates once more deliberately so the post-restart helper uses
    // exactly the same path as the initial proof.
    page2 = await openPair(context, page1, documentUrl);
    await typeAndAssertSync(page1, page2, markers[0]);
    console.log('proof 2/4: document create + two-tab live sync passed');

    if (proveRefresh) {
      // Let any visibility-requested refresh from focusing the source tab
      // settle. The next response must be the hook's scheduled refresh.
      await sleep(1_000);
      const baseline = tokenResponses.length;
      if (baseline === 0) throw new Error('No collaboration token response was observed');
      const previous = await tokenResponses[baseline - 1].response.json();
      const scheduledFor = Date.parse(previous.expiresAt) - 60_000;
      const socketsAtBaseline = collabSockets.length;
      const navigationsAtBaseline = navigations;
      const remaining = Math.max(0, scheduledFor - Date.now());
      console.log(`Waiting up to ${Math.ceil((remaining + 20_000) / 1000)}s for the scheduled token refresh…`);

      await waitUntil(
        () => tokenResponses.slice(baseline).some((entry) => entry.receivedAt >= scheduledFor - 1_000),
        remaining + 20_000,
        'scheduled in-place token refresh',
      );
      const currentEntry = tokenResponses.at(-1);
      const current = await currentEntry.response.json();
      if (current.token === previous.token) throw new Error('Scheduled refresh returned the same token');
      if (collabSockets.length !== socketsAtBaseline) {
        throw new Error('Token refresh recreated the collaboration WebSocket');
      }
      if (navigations !== navigationsAtBaseline) throw new Error('Token refresh reloaded the page');

      await typeAndAssertSync(page1, page2, markers[1]);
      console.log('proof 3/4: scheduled in-place token refresh + sync passed');
    }

    if (restartBff) {
      const oldKeyId = await jwksKeyId(appUrl);
      // Closing the old editors guarantees the final proof cannot pass on a
      // socket authenticated with the pre-rotation key.
      await Promise.all([page1.close(), page2.close()]);
      await restartBff();
      const newKeyId = await jwksKeyId(appUrl);
      if (newKeyId === oldKeyId) throw new Error('BFF restart did not rotate the signing key');
      console.log(`BFF restarted with a new signing key (${oldKeyId} -> ${newKeyId})`);

      // Reuse the browser context (including its old BFF cookie), but require
      // the app to offer sign-in again: sessions are deliberately in memory.
      page1 = await context.newPage();
      await signIn(page1, appUrl);
      page2 = await openPair(context, page1, documentUrl);
      await typeAndAssertSync(page1, page2, markers[2]);
      console.log('proof 4/4: fresh login + JWKS refetch/new-key acceptance + sync passed');
    }

    console.log(`app two-tab sync: ok — ${documentTitle}`);
  } catch (error) {
    console.error(`app two-tab sync: failed — ${String(error)}`);
    console.error(`page 1 observed text:\n${await observedText(page1)}`);
    console.error(`page 2 observed text:\n${await observedText(page2)}`);
    throw error;
  } finally {
    if (browser) await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await runAppTwoTabSync();
  } catch {
    process.exitCode = 1;
  }
}
