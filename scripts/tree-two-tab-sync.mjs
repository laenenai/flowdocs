#!/usr/bin/env node
// Two-tab live-sync proof for a tree page over its shared Hocuspocus socket.
//
// Opens the seeded tree in two tabs of one browser profile, asserts that each
// tab opened exactly one Hocuspocus websocket (the page-owned shared socket),
// types a unique marker into the first editor of tab 1, and requires tab 2's
// first editor to receive the marker within 5 seconds. Fails with the
// observed editor texts if it does not.
//
// Usage: node scripts/tree-two-tab-sync.mjs
// Override the target with TREE_URL; the dev servers are expected on
// 5173 (web), 3000 (API), and 1234 (Hocuspocus).

import {chromium} from 'playwright';

const TREE_URL =
  process.env.TREE_URL ??
  'http://localhost:5173/tree/1a52391b-fc77-4434-93a8-f429c2e6ea6d';

const MARKER = `sync-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const browser = await chromium.launch({headless: true});
try {
  const context = await browser.newContext();

  async function openTab(label) {
    const page = await context.newPage();
    const sockets = [];
    page.on('websocket', (socket) => {
      if (socket.url().includes(':1234')) {
        sockets.push(socket);
      }
    });
    page.on('pageerror', (error) => {
      console.log(`${label} page error: ${error.message}`);
    });
    await page.goto(TREE_URL, {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(
      () => document.querySelectorAll('[contenteditable="true"]').length > 0,
      undefined,
      {timeout: 20000},
    );
    // Let the deferred providers mount and the shared socket finish its
    // authentication/sync handshake before counting connections.
    await page.waitForTimeout(1000);
    console.log(`${label} hocuspocus sockets: ${sockets.length}`);
    return {label, page, sockets};
  }

  const tab1 = await openTab('tab1');
  const tab2 = await openTab('tab2');

  assert(
    tab1.sockets.length === 1,
    `tab1 expected exactly one hocuspocus websocket, saw ${tab1.sockets.length}`,
  );
  assert(
    tab2.sockets.length === 1,
    `tab2 expected exactly one hocuspocus websocket, saw ${tab2.sockets.length}`,
  );

  const editor1 = tab1.page.locator('[contenteditable="true"]').first();
  const editor2 = tab2.page.locator('[contenteditable="true"]').first();

  await editor1.click();
  await tab1.page.keyboard.type(` ${MARKER}`);

  let synced = false;
  try {
    await tab2.page.waitForFunction(
      (marker) =>
        document
          .querySelector('[contenteditable="true"]')
          ?.textContent?.includes(marker) ?? false,
      MARKER,
      {timeout: 5000},
    );
    synced = true;
  } catch {
    synced = false;
  }

  if (!synced) {
    const text1 = await editor1.innerText();
    const text2 = await editor2.innerText();
    throw new Error(
      `two-tab sync failed: marker ${JSON.stringify(MARKER)} never reached ` +
        `tab 2 within 5s; tab1 editor text=${JSON.stringify(text1)}, ` +
        `tab2 editor text=${JSON.stringify(text2)}`,
    );
  }

  console.log('two-tab sync: ok');
} finally {
  await browser.close();
}
