#!/usr/bin/env node
// Two-tab live-sync proof for the Go app SPA's tree page.
//
// Starts the real Dex → Go BFF → Node API → Vite stack, signs in, creates a
// blank tree with one section, opens the same tree in two tabs, asserts each
// tab owns exactly one Hocuspocus websocket, types a unique marker into the
// first section editor, and requires the second tab to receive it within five
// seconds. The stack is torn down at the end; foreign stacks are untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium} from 'playwright';

import {ROOT, startAppStack, stopAll} from './app-stack.mjs';
import {startIsolatedAppStack} from './lib/isolated-app-stack.mjs';
import {signIn} from './app-browser.mjs';

const MARKER = `sync-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`;

async function step(description, action) {
  try {
    return await action();
  } catch (error) {
    throw new Error(
      `${description} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export async function runTreeTwoTabSync({
  appUrl = process.env.APP_URL ?? 'http://localhost:5173',
  collabPort = Number(process.env.APP_COLLAB_PORT ?? '1234'),
} = {}) {
  const browser = await chromium.launch({headless: true});
  const context = await browser.newContext();
  let first;
  let second;
  const sockets = new Map();
  function track(page, label) {
    const state = {live: new Set(), seen: []};
    sockets.set(label, state);
    page.on('websocket', (socket) => {
      if (!socket.url().includes(`:${collabPort}`)) return;
      state.seen.push(socket.url());
      state.live.add(socket);
      socket.on('close', () => state.live.delete(socket));
    });
  }
  try {
    first = await context.newPage();
    // Attach before navigation: the tree page opens its collaboration socket
    // as soon as the editor mounts, which can be before the proof reaches the
    // outline assertions below.
    track(first, 'tab1');
    await step('signing in', () => signIn(first, appUrl));
    const title = `sync-${Date.now().toString(36)}`;
    await step('waiting for the tree gallery', () =>
      first.locator('#new-document-title').waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('creating a blank tree', async () => {
      await first.locator('#new-document-title').fill(title);
      await first.getByRole('button', {name: 'New document'}).click();
    });
    await step('waiting for the tree page', () =>
      first.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    const treeUrl = first.url();
    await step('adding a section', () =>
      first.getByRole('button', {name: 'Add section'}).click(),
    );
    await step('waiting for the section editor', () =>
      first
        .locator('.section-editor [contenteditable="true"]')
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );

    const selectedLabel = (
      await first.locator('.tree-outline-select[aria-current="true"] .tree-outline-label').innerText()
    ).trim();

    second = await context.newPage();
    track(second, 'tab2');
    await step('opening the second tab', () =>
      second.goto(treeUrl, {waitUntil: 'domcontentloaded'}),
    );
    // A fresh tab starts with no section selected, so pick the same section
    // the first tab is editing before waiting for its editor.
    await step('selecting the edited section in the second tab', () =>
      second.getByRole('button', {name: `Select ${selectedLabel}`}).click(),
    );
    await step('waiting for the second editor', () =>
      second
        .locator('.section-editor [contenteditable="true"]')
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    // Let deferred providers mount, authenticate, and settle any StrictMode
    // or retry attempts before asserting the steady-state socket count.
    const waitForSingleLiveSocket = async (label) => {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (sockets.get(label)?.live.size === 1) return;
        await first.waitForTimeout(100);
      }
    };
    await waitForSingleLiveSocket('tab1');
    await waitForSingleLiveSocket('tab2');

    const describe = (label) => sockets.get(label)?.seen ?? [];
    assert.equal(
      sockets.get('tab1')?.live.size,
      1,
      `tab1 should keep exactly one live Hocuspocus socket: ${JSON.stringify(describe('tab1'))}`,
    );
    assert.equal(
      sockets.get('tab2')?.live.size,
      1,
      `tab2 should keep exactly one live Hocuspocus socket: ${JSON.stringify(describe('tab2'))}`,
    );

    const editor1 = first.locator('.section-editor [contenteditable="true"]').first();
    await step('typing into the first tab', async () => {
      await editor1.click();
      await first.keyboard.type(` ${MARKER}`);
    });
    await step('waiting for the marker in the second tab', () =>
      second.waitForFunction(
        (marker) =>
          document.querySelector('.section-editor [contenteditable="true"]')
            ?.textContent?.includes(marker) ?? false,
        MARKER,
        {timeout: 5_000},
      ),
    );
    console.log('tree two-tab sync: ok');
  } finally {
    if (first && !first.isClosed()) await first.close().catch(() => {});
    if (second && !second.isClosed()) await second.close().catch(() => {});
    await context.close().catch(() => {});
    await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const keyDir = path.join(ROOT, '.e2e');
  const signingKeyFile = path.join(keyDir, `flowdoc-tree-sync-${process.pid}-signing-key.pem`);
  fs.mkdirSync(keyDir, {recursive: true});
  fs.rmSync(signingKeyFile, {force: true});
  let stack;
  try {
    const startStack = process.env.APP_ISOLATED === '1'
      ? startIsolatedAppStack
      : startAppStack;
    stack = await startStack({
      APP_API_PORT: process.env.APP_API_PORT ?? '3000',
      APP_COLLAB_PORT: process.env.APP_COLLAB_PORT ?? '1234',
      APP_WS_HEALTH_PORT: process.env.APP_WS_HEALTH_PORT ?? '1235',
      APP_BFF_PORT: process.env.APP_BFF_PORT ?? '8088',
      APP_WEB_PORT: process.env.APP_WEB_PORT ?? '5173',
      DATABASE_URL:
        process.env.DATABASE_URL ??
        'postgres://lexical:lexical@127.0.0.1:5435/flowdoc_treev1_test',
      REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
      ENCRYPTION_PROVIDER: 'local',
      ENCRYPTION_DEV_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      STORAGE_PROVIDER: 'local',
      FLOWDOC_TOKEN_TTL: '90s',
      BFF_SIGNING_KEY_FILE: signingKeyFile,
      BFF_ALLOW_EPHEMERAL_KEY: 'true',
    });
    await runTreeTwoTabSync({appUrl: stack.appUrl, collabPort: stack.collabPort});
  } catch (error) {
    process.exitCode = 1;
    console.error(`tree two-tab sync: failed — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await stopAll();
    await stack?.stopIsolated?.();
    fs.rmSync(signingKeyFile, {force: true});
  }
}
