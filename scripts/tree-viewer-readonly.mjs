#!/usr/bin/env node
// Viewer read-only proof for the document-tree spike page.
//
// Opens the seeded tree spike as Owner, flips the role control to Viewer
// (which re-fetches viewer-scoped tokens and re-renders the section editors
// with readOnly=true), and asserts that the Lexical editor enforces it:
//
//   - every section contenteditable carries contenteditable="false";
//   - focusing and typing leaves the document text untouched;
//   - the connection badges still reach Connected, so the input block comes
//     from the editor's editability, not from a dead or rejected session.
//
// On failure it dumps the live editor DOM (contenteditable attribute and
// text per section) plus any page/console errors it collected.
//
// Usage: node scripts/tree-viewer-readonly.mjs
// Override the target with SPIKE_URL; the dev servers are expected on
// 5173 (web), 3000 (API), and 1234 (Hocuspocus).

import {chromium} from 'playwright';

const SPIKE_URL =
  process.env.SPIKE_URL ??
  'http://localhost:5173/dev/tree-spike?tree=1a52391b-fc77-4434-93a8-f429c2e6ea6d';

const MARKER = `viewer-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`;

const consoleErrors = [];

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** Live per-section state: the contenteditable attribute and document text. */
async function editorState(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.lce-content')).map((element) => ({
      attribute: element.getAttribute('contenteditable'),
      text: element.textContent ?? '',
    })),
  );
}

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

  await page.goto(SPIKE_URL, {waitUntil: 'domcontentloaded'});

  // Baseline: as Owner the section editors are writable.
  const roleSelect = page.locator('.tree-spike-role select');
  await roleSelect.waitFor({state: 'visible', timeout: 20000});
  await page
    .locator('.lce-content[contenteditable="true"]')
    .first()
    .waitFor({timeout: 20000});

  const ownerState = await editorState(page);
  assert(ownerState.length > 0, 'no section editors mounted on the spike page');
  assert(
    ownerState.every((state) => state.attribute === 'true'),
    `owner editors must be editable, saw ${JSON.stringify(
      ownerState.map((state) => state.attribute),
    )}`,
  );

  // Switch to Viewer: the page re-fetches viewer-scoped tokens and renders
  // the same visible sections with readOnly=true.
  await roleSelect.selectOption('viewer');

  await page.waitForFunction(
    () => {
      const editors = Array.from(document.querySelectorAll('.lce-content'));
      return (
        editors.length > 0 &&
        editors.every(
          (element) => element.getAttribute('contenteditable') === 'false',
        )
      );
    },
    undefined,
    {timeout: 20000},
  );

  const beforeType = await editorState(page);
  assert(
    beforeType.every((state) => state.attribute === 'false'),
    `viewer editors must be non-editable, saw ${JSON.stringify(
      beforeType.map((state) => state.attribute),
    )}`,
  );

  // Wait for the viewer session to authenticate and the persisted document
  // to finish syncing: comparing the text against a document that is still
  // receiving remote content would report false positives.
  await page.waitForFunction(
    () => {
      const badges = Array.from(document.querySelectorAll('.lce-connection'));
      return (
        badges.length > 0 &&
        badges.every((badge) =>
          badge.classList.contains('lce-connection--connected'),
        )
      );
    },
    undefined,
    {timeout: 20000},
  );

  // The initial sync lands as one update shortly after the connection, so
  // require the editor text to hold still for a full second before typing.
  const deadline = Date.now() + 15000;
  let settled = null;
  while (Date.now() < deadline && settled === null) {
    const first = JSON.stringify(await editorState(page));
    await page.waitForTimeout(1000);
    const second = JSON.stringify(await editorState(page));
    if (first === second) {
      settled = JSON.parse(second);
    }
  }
  assert(
    settled !== null,
    'editor text kept changing after connecting; cannot take a stable baseline',
  );

  // Focus and type into the first viewer editor; the text must not change.
  await page.locator('.lce-content').first().click();
  await page.keyboard.type(MARKER);
  await page.waitForTimeout(750);

  const afterType = await editorState(page);
  assert(
    afterType.length === settled.length,
    `section editor count changed while typing: ${settled.length} -> ${afterType.length}`,
  );
  for (const [index, state] of afterType.entries()) {
    assert(
      state.text === settled[index].text,
      `viewer typed into section ${index}: before=${JSON.stringify(
        settled[index].text,
      )} after=${JSON.stringify(state.text)}`,
    );
    assert(
      !state.text.includes(MARKER),
      `marker ${JSON.stringify(MARKER)} reached section ${index}`,
    );
    assert(
      state.attribute === 'false',
      `section ${index} lost its non-editable state while typing`,
    );
  }

  console.log('viewer read-only: ok');
} catch (error) {
  console.error(`viewer read-only: FAILED — ${error.message}`);
  if (page) {
    try {
      console.error('editor DOM:', JSON.stringify(await editorState(page)));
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
