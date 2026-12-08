#!/usr/bin/env node
// Viewer read-only proof for the canonical document-tree page.
//
// Opens a scoped viewer URL (see scripts/tree-local-seed.mjs) for a schema-3
// tree and asserts that Lexical enforces read-only at the content level:
//
//   - every mounted .lce-content carries contenteditable="false";
//   - selecting each bound row mounts its section editor and connects;
//   - focusing and typing a marker leaves the document text untouched;
//   - the connection badge and page status reach "connected", so the input
//     block is editability rather than a dead or rejected session.
//
// On failure it dumps the live editor DOM, bound rows, and collected page
// errors.
//
// Usage:
//   TREE_VIEWER_URL='http://127.0.0.1:5173/tree/<id>?scoped=viewer&bindings=...' \
//     node scripts/tree-viewer-readonly.mjs
//
// TREE_VIEWER_URL wins. Otherwise a canonical URL is derived from SPIKE_URL by
// replacing the legacy /dev/tree-spike?tree=<id> page with /tree/<id> and
// carrying over bindings/bucket/prefix/scoped query parameters.
// The dev servers are expected on 5173 (web), 3000 (API), and 1234 (collab).

import {chromium} from 'playwright';

const MARKER_PREFIX = `viewer-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`;

const consoleErrors = [];

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function deriveTarget() {
  const direct = process.env.TREE_VIEWER_URL?.trim();
  if (direct) return direct;
  const spike = process.env.SPIKE_URL?.trim();
  if (!spike) return '';
  let parsed;
  try {
    parsed = new URL(spike);
  } catch {
    return '';
  }
  if (parsed.pathname.startsWith('/tree/')) return parsed.toString();
  const treeId = parsed.searchParams.get('tree');
  if (!treeId) return '';
  const derived = new URL(`/tree/${encodeURIComponent(treeId)}`, parsed.origin);
  for (const key of ['bindings', 'bucket', 'prefix']) {
    const value = parsed.searchParams.get(key);
    if (value !== null) derived.searchParams.set(key, value);
  }
  if (!derived.searchParams.has('scoped')) derived.searchParams.set('scoped', 'viewer');
  return derived.toString();
}

function bindingsFromUrl(target) {
  try {
    const raw = new URL(target).searchParams.get('bindings') ?? '';
    return raw.split(',').flatMap((entry) => {
      const separator = entry.indexOf(':');
      if (separator <= 0) return [];
      return [{nodeId: entry.slice(0, separator), documentId: entry.slice(separator + 1)}];
    });
  } catch {
    return [];
  }
}

/** Live state for every mounted section editor. */
async function editorState(page, sectionSelector) {
  return page.evaluate((selector) => {
    const scope = selector === null ? document : document.querySelector(selector);
    if (scope === null) return [];
    return Array.from(scope.querySelectorAll('.lce-content')).map((element) => ({
      attribute: element.getAttribute('contenteditable'),
      text: element.textContent ?? '',
    }));
  }, sectionSelector);
}

async function pageState(page) {
  return page.evaluate(() => ({
    rows: Array.from(document.querySelectorAll('[data-node-id]')).map((element) => element.getAttribute('data-node-id')),
    alerts: Array.from(document.querySelectorAll('[role="alert"]')).map((element) => element.textContent ?? ''),
    status: document.querySelector('.tree-spike-status')?.textContent ?? null,
    badges: Array.from(document.querySelectorAll('.lce-connection')).map((element) => element.className),
    editors: Array.from(document.querySelectorAll('.lce-content')).map((element) => ({
      attribute: element.getAttribute('contenteditable'),
      text: element.textContent ?? '',
    })),
    version: document.querySelectorAll('.tree-spike-version').length,
    history: Array.from(document.querySelectorAll('button')).filter((button) => button.textContent === 'History').length,
  }));
}

const target = deriveTarget();
if (!target) {
  console.error('viewer read-only: FAILED — set TREE_VIEWER_URL (or SPIKE_URL with ?tree=<id>)');
  process.exit(1);
}
const expectedBindings = bindingsFromUrl(target);

const browser = await chromium.launch({headless: true});
let page;
try {
  page = await browser.newPage();
  page.on('pageerror', (error) => {
    consoleErrors.push(`pageerror: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(`console: ${message.text()}`);
    }
  });

  console.log(`viewer read-only: target ${target}`);
  await page.goto(target, {waitUntil: 'domcontentloaded'});

  // Wait until the scoped projection has rendered rows (or the page reported
  // why it could not). Never wait on the legacy role control.
  const loaded = await (async () => {
    const deadline = Date.now() + 30_000;
    let last = null;
    while (Date.now() < deadline) {
      last = await pageState(page);
      if (last.rows.length > 0 || last.alerts.length > 0) return last;
      await page.waitForTimeout(150);
    }
    return last;
  })();
  assert(
    loaded !== null && loaded.rows.length > 0,
    `no bound rows rendered: ${loaded?.alerts.join(' ').slice(0, 300) ?? 'page did not load'}`,
  );
  if (expectedBindings.length > 0) {
    assert(
      loaded.rows.length === expectedBindings.length,
      `scoped projection rendered ${loaded.rows.length} rows for ${expectedBindings.length} bindings`,
    );
    for (const binding of expectedBindings) {
      assert(loaded.rows.includes(binding.nodeId), `bound row ${binding.nodeId} is missing`);
    }
  }
  // The scoped viewer must not receive owner-only structure tools.
  assert(loaded.version === 0, 'scoped viewer received the global tree version');
  assert(loaded.history === 0, 'scoped viewer received the history control');

  const rowIds = loaded.rows;
  let tested = 0;
  for (const [index, nodeId] of rowIds.entries()) {
    const sectionSelector = `section[data-content-node-id="${nodeId}"]`;
    await page.locator(`[data-node-id="${nodeId}"] .tree-outline-label`).click();

    // Wait for this section's editor to mount. Non-editability is asserted
    // immediately, then the provider must independently reach connected.
    await page.waitForFunction(
      (selector) => {
        const section = document.querySelector(selector);
        return section !== null && section.querySelector('.lce-content') !== null;
      },
      sectionSelector,
      {timeout: 30_000},
    );

    const mounted = await editorState(page, sectionSelector);
    assert(mounted.length === 1, `section ${nodeId} mounted ${mounted.length} editors`);
    assert(
      mounted.every((state) => state.attribute === 'false'),
      `section ${nodeId} editor is editable: ${JSON.stringify(mounted.map((state) => state.attribute))}`,
    );
    console.log(`viewer read-only: section ${nodeId} rendered contenteditable=false`);

    await page.waitForFunction(
      ([selector, statusSelector]) => {
        const section = document.querySelector(selector);
        if (section === null) return false;
        const badge = section.querySelector('.lce-connection');
        const status = document.querySelector(statusSelector);
        return badge !== null &&
          badge.classList.contains('lce-connection--connected') &&
          status?.textContent === 'connected';
      },
      [sectionSelector, '.tree-spike-status'],
      {timeout: 30_000},
    );

    // Require a stable synced baseline before typing: a remote update landing
    // after connection must not be mistaken for typed input.
    const deadline = Date.now() + 10_000;
    let settled = null;
    while (Date.now() < deadline && settled === null) {
      const first = JSON.stringify(await editorState(page, sectionSelector));
      await page.waitForTimeout(800);
      const second = JSON.stringify(await editorState(page, sectionSelector));
      if (first === second) settled = JSON.parse(second);
    }
    assert(settled !== null, `section ${nodeId} text never settled after connecting`);

    const marker = `${MARKER_PREFIX}-${index}`;
    const content = page.locator(`${sectionSelector} .lce-content`).first();
    await content.click();
    await page.keyboard.type(marker);
    await page.waitForTimeout(600);

    const afterType = await editorState(page, sectionSelector);
    assert(afterType.length === settled.length, `section ${nodeId} editor count changed while typing`);
    for (const [editorIndex, state] of afterType.entries()) {
      assert(
        state.text === settled[editorIndex].text,
        `viewer typed into section ${nodeId}: before=${JSON.stringify(settled[editorIndex].text)} after=${JSON.stringify(state.text)}`,
      );
      assert(!state.text.includes(marker), `marker ${JSON.stringify(marker)} reached section ${nodeId}`);
      assert(state.attribute === 'false', `section ${nodeId} lost contenteditable=false while typing`);
    }

    const final = await pageState(page);
    assert(final.status === 'connected', `section ${nodeId} status is ${JSON.stringify(final.status)} after typing`);
    assert(
      final.badges.some((badge) => badge.includes('lce-connection--connected')),
      `section ${nodeId} connection badge did not reach connected`,
    );
    tested += 1;
    console.log(`viewer read-only: section ${nodeId} read-only and connected`);
  }

  assert(tested > 0, 'no section editors were tested');
  const summary = await pageState(page);
  assert(
    summary.editors.every((state) => state.attribute === 'false'),
    `mounted editors are editable: ${JSON.stringify(summary.editors.map((state) => state.attribute))}`,
  );
  assert(summary.status === 'connected', `final status is ${JSON.stringify(summary.status)}`);

  console.log(`viewer read-only: ok (${tested} connected sections, all non-editable)`);
} catch (error) {
  console.error(`viewer read-only: FAILED — ${error.message}`);
  if (page) {
    try {
      console.error('page state:', JSON.stringify(await pageState(page)));
    } catch {
      // The page may be gone; the error message above stands.
    }
  }
  if (consoleErrors.length > 0) {
    console.error(`page errors (${consoleErrors.length}):`);
    for (const line of consoleErrors) {
      console.error(`  ${line}`);
    }
  }
  process.exitCode = 1;
} finally {
  await browser.close();
}
