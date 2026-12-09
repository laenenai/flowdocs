#!/usr/bin/env node
// Playwright proof for the tree-only SPA. It drives the real Dex → Go BFF →
// Node API → Vite stack and covers both authoring and review:
//
//   1. Blank tree: create, add a root-level section, nest a child under it,
//      rename both, and edit the nested section's content (persisted across
//      a reload).
//   2. Structured tree: the blocking `summary_filled` check keeps Submit
//      unavailable until the summary is written; submit, return, resubmit;
//      the submitting owner's self-accept is refused; a second identity
//      (ada) accepts the required section, at which point the tree aggregate
//      becomes accepted.
//   3. Members and host input: a tree starts with its opener as owner, the
//      header dialog adds Ada, the editor's `@` menu offers that member, and
//      the `/date` host command inserts the server-rendered date.
//
// Run directly (`node scripts/app-tree-e2e.mjs`) to start an isolated stack
// and tear down only the processes this script spawned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium} from 'playwright';

import {
  ROOT,
  deriveAppDatabaseURL,
  run,
  startAppStack,
  stopAll,
} from './app-stack.mjs';
import {cleanupAppE2E} from './app-e2e-cleanup.mjs';
import {startIsolatedAppStack} from './lib/isolated-app-stack.mjs';
import {signIn} from './app-browser.mjs';

async function observedText(page) {
  if (!page || page.isClosed()) return '<page unavailable>';
  try {
    return await page.locator('body').innerText({timeout: 2_000});
  } catch (error) {
    return `<could not read page body: ${String(error)}>`;
  }
}

/** Runs one proof step so a failed wait names what the proof was doing. */
async function step(description, action) {
  try {
    return await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${description} failed: ${message}`);
  }
}

function reviewPanel(page) {
  return page.getByRole('complementary', {name: 'Tree review'});
}

async function treeState(page) {
  return (await reviewPanel(page).locator('.review-heading .review-state').innerText()).trim();
}

function sectionRow(page, label) {
  // `hasText` with a string is case-insensitive; a regex keeps the match to
  // the heading's spelling (the section-type key `overview` is lowercase).
  return reviewPanel(page)
    .locator('.review-section')
    .filter({hasText: new RegExp(label)});
}

async function sectionState(page, label) {
  return (await sectionRow(page, label).locator('.review-state').innerText()).trim();
}

async function signInAs(page, appUrl, login, password) {
  const previousLogin = process.env.DEX_LOGIN;
  const previousPassword = process.env.DEX_PASSWORD;
  process.env.DEX_LOGIN = login;
  process.env.DEX_PASSWORD = password;
  try {
    await signIn(page, appUrl);
  } finally {
    if (previousLogin === undefined) delete process.env.DEX_LOGIN;
    else process.env.DEX_LOGIN = previousLogin;
    if (previousPassword === undefined) delete process.env.DEX_PASSWORD;
    else process.env.DEX_PASSWORD = previousPassword;
  }
}

function sectionFor(page, label) {
  return page.locator('.flowdoc-section').filter({hasText: new RegExp(label)}).first();
}

async function typeIntoSection(page, section, text) {
  const editor = section.locator('.section-editor [contenteditable="true"]').first();
  await editor.waitFor({state: 'visible', timeout: 30_000});
  await section
    .locator('.lce-connection--connected')
    .first()
    .waitFor({state: 'visible', timeout: 30_000});
  // The collaboration room syncs after the editor mounts; give the initial
  // Yjs state a moment before typing so the local edit is not replaced.
  await page.waitForTimeout(1_000);
  await editor.click();
  await page.keyboard.type(text);
  await section
    .locator('.section-editor', {hasText: text})
    .first()
    .waitFor({state: 'visible', timeout: 10_000});
  // The collab server debounces its Postgres store (1s); wait for it before
  // a reload reads the persisted projection.
  await page.waitForTimeout(1_700);
}

/**
 * Inserts a long paragraph as one text event, the way a paste arrives. Typing
 * a ~1000-character filler keystroke-by-keystroke is unrealistic and exceeds
 * the server's per-document write budget, which closes the collaboration
 * connection mid-proof.
 */
async function insertTextIntoSection(page, section, text, needle) {
  const editor = section.locator('.section-editor [contenteditable="true"]').first();
  await editor.waitFor({state: 'visible', timeout: 30_000});
  await section
    .locator('.lce-connection--connected')
    .first()
    .waitFor({state: 'visible', timeout: 30_000});
  await page.waitForTimeout(1_000);
  await editor.click();
  await page.keyboard.insertText(text);
  await section
    .locator('.section-editor', {hasText: needle})
    .first()
    .waitFor({state: 'visible', timeout: 10_000});
  await page.waitForTimeout(1_700);
}

async function selectAllInSection(page, section) {
  const editor = section.locator('.section-editor [contenteditable="true"]').first();
  await editor.waitFor({state: 'visible', timeout: 30_000});
  await editor.click();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
}

async function addCommentFromSelection(page, body) {
  const toolbar = page.getByRole('toolbar', {name: 'Text formatting'});
  await step('waiting for the floating comment action', () =>
    toolbar.getByRole('button', {name: 'Add comment'}).waitFor({state: 'visible', timeout: 10_000}),
  );
  await step('opening the comment composer', () =>
    toolbar.getByRole('button', {name: 'Add comment'}).click(),
  );
  const dialog = page.getByRole('dialog', {name: 'New comment'});
  await step('waiting for the inline comment composer', () =>
    dialog.waitFor({state: 'visible', timeout: 10_000}),
  );
  await step('writing the comment body', () => dialog.getByLabel('Comment body').fill(body));
  await step('submitting the comment', () =>
    dialog.getByRole('button', {name: 'Add comment'}).click(),
  );
  const comments = page.getByRole('complementary', {name: 'Comments'});
  await step('waiting for the new comment thread', () =>
    comments.getByText(body, {exact: false}).waitFor({state: 'visible', timeout: 30_000}),
  );
  return comments;
}

async function sectionHistoryRegion(page) {
  return page.getByRole('region', {name: 'Section history'});
}

async function treeHistoryRegion(page) {
  return page.getByRole('region', {name: 'Tree history'});
}

export async function runTreeProof({
  appUrl = process.env.APP_URL ?? 'http://localhost:5173',
} = {}) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const blankTitle = `tree-blank-${unique}`;
  const structuredTitle = `tree-review-${unique}`;
  const marker = `tree-marker-${unique}`;
  const summary = `The launch summary for ${unique}.`;
  const rootSummary = `The root overview for ${unique}.`;
  const returnReason = 'Please expand the summary.';
  // A deliberately long paragraph makes the structured document taller than
  // the one-viewport live margin so a far section has to release its editor.
  const longFiller =
    'This paragraph makes the document taller so a distant section releases its live editor. '.repeat(12);

  // The collaboration endpoint is the single place the app learns where to
  // open its one page socket; Vite's HMR socket is a different URL.
  const configResponse = await fetch(`${appUrl}/bff/config`);
  const {collabUrl} = await configResponse.json();

  let browser;
  let page1;
  let adaPage;
  let viewerPage;
  let context;
  let adaContext;
  let viewerContext;

  // Collaboration sockets are tracked per tab, and only sockets that are
  // still open count: a navigation closes the previous tab's socket.
  const collabSockets = [];
  const viewerCollabSockets = [];
  const trackCollabSockets = (page, sockets) => {
    page.on('websocket', (socket) => {
      if (socket.url().startsWith(collabUrl)) sockets.push(socket);
    });
  };
  const openSockets = (sockets) => sockets.filter((socket) => !socket.isClosed());
  const waitForOpenSockets = async (sockets, expected, timeout = 30_000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && openSockets(sockets).length !== expected) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  try {
    browser = await chromium.launch({headless: true});
    context = await browser.newContext();
    page1 = await context.newPage();
    trackCollabSockets(page1, collabSockets);

    await step('signing in with Dex as the author', () =>
      signInAs(page1, appUrl, 'demo@flowdoc.local', 'flowdoc-demo'),
    );
    console.log('tree proof: Dex login passed');

    // --- Blank tree: structure authoring and a persisted edit ---------------
    await step('waiting for the tree gallery', () =>
      page1.locator('#new-document-title').waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('entering the blank tree title', () =>
      page1.locator('#new-document-title').fill(blankTitle),
    );
    await step('creating the blank tree', () =>
      page1.getByRole('button', {name: 'New FlowDoc'}).click(),
    );
    await step('waiting for the blank tree page', () =>
      page1.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    const blankTreeUrl = page1.url();
    await step('waiting for the add-section control', () =>
      page1.getByRole('button', {name: 'Add section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log(`tree proof: blank tree created at ${blankTreeUrl}`);

    await step('adding a root-level section', () =>
      page1.getByRole('button', {name: 'Add section'}).click(),
    );
    await step('waiting for the new root section', () =>
      page1.getByRole('button', {name: 'More actions for Section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('renaming the root section', async () => {
      await page1.getByRole('button', {name: 'More actions for Section'}).click();
      await page1.getByRole('button', {name: 'Rename Section'}).click();
      await page1.getByLabel('New name for Section').fill('Root section');
      await page1.getByRole('button', {name: 'Save name for Section'}).click();
    });
    await step('waiting for the renamed root section', () =>
      page1.getByRole('button', {name: 'Select Root section'}).waitFor({state: 'visible', timeout: 30_000}),
    );

    await step('adding a nested section', async () => {
      await page1.getByRole('button', {name: 'More actions for Root section'}).click();
      await page1.getByRole('button', {name: 'Add child to Root section'}).click();
    });
    await step('waiting for the nested section', () =>
      page1.getByRole('button', {name: 'More actions for Section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('renaming the nested section', async () => {
      await page1.getByRole('button', {name: 'More actions for Section'}).click();
      await page1.getByRole('button', {name: 'Rename Section'}).click();
      await page1.getByLabel('New name for Section').fill('Nested section');
      await page1.getByRole('button', {name: 'Save name for Section'}).click();
    });
    await step('waiting for the renamed nested section', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).waitFor({state: 'visible', timeout: 30_000}),
    );

    await step('selecting the nested section', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    await typeIntoSection(page1, sectionFor(page1, 'Nested section'), marker);
    console.log('tree proof: nested section edited');

    await step('reloading the blank tree', async () => {
      const beforeReload = collabSockets.length;
      await page1.reload({waitUntil: 'domcontentloaded'});
      // A reload destroys the old document without emitting a WebSocket close
      // event to Playwright, so drop only the sockets tracked before it; any
      // socket already delivered for the new document must stay counted.
      collabSockets.splice(0, beforeReload);
    });
    await step('waiting for the nested section after reload', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('re-selecting the nested section', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    await step('waiting for the persisted edit', () =>
      sectionFor(page1, 'Nested section')
        .locator('.section-editor', {hasText: marker})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting both near editable sections are live', async () => {
      // The blank tree has a root container section plus the two named
      // sections. Assert the named pair is live and that at least two near
      // sections hold editors, without pinning the total section count.
      for (const label of ['Root section', 'Nested section']) {
        await sectionFor(page1, label)
          .locator('.section-editor')
          .waitFor({state: 'visible', timeout: 30_000});
      }
      assert.ok(
        (await page1.locator('.flowdoc-section .section-editor').count()) >= 2,
        'Both near editable sections should be live',
      );
      assert.equal(
        openSockets(collabSockets).length,
        1,
        'The page should open exactly one collaboration WebSocket',
      );
    });
    console.log('tree proof: nested section edit persisted the reload with one page socket');

    // --- A second viewer receives live content changes in a live editor ----
    const previewMarker = `tree-preview-${unique}`;
    viewerContext = await browser.newContext();
    viewerPage = await viewerContext.newPage();
    trackCollabSockets(viewerPage, viewerCollabSockets);
    await step('signing in a second viewer', () =>
      signInAs(viewerPage, appUrl, 'ada@flowdoc.local', 'flowdoc-ada'),
    );
    await step('opening the blank tree as a second viewer', () =>
      viewerPage.goto(blankTreeUrl, {waitUntil: 'domcontentloaded'}),
    );
    await step('selecting the nested section as the second viewer', () =>
      viewerPage.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    await step('waiting for the second viewer live editor', async () => {
      const section = sectionFor(viewerPage, 'Nested section');
      await section.locator('.section-editor').waitFor({state: 'visible', timeout: 30_000});
      await section
        .locator('.lce-connection--connected')
        .first()
        .waitFor({state: 'visible', timeout: 30_000});
    });
    await step('asserting the second viewer has one collaboration WebSocket', async () => {
      await waitForOpenSockets(viewerCollabSockets, 1);
      assert.equal(
        openSockets(viewerCollabSockets).length,
        1,
        'The second viewer should also open exactly one collaboration WebSocket',
      );
    });
    await step('editing the section while the second viewer has it live', () =>
      typeIntoSection(page1, sectionFor(page1, 'Nested section'), previewMarker),
    );
    await step('waiting for the second viewer live edit', () =>
      sectionFor(viewerPage, 'Nested section')
        .locator('.section-editor', {hasText: previewMarker})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('closing the second viewer', async () => {
      await viewerContext?.close();
      viewerContext = undefined;
      viewerPage = undefined;
    });
    await step('re-selecting the nested section after the live edit proof', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    console.log('tree proof: second viewer live editor received a live content change');

    // --- Comments are scoped to the selected section ------------------------
    const commentBody = `comment-${unique}`;
    const commentReply = `reply-${unique}`;
    const isolatedRootText = `root-comment-anchor-${unique}`;
    await selectAllInSection(page1, sectionFor(page1, 'Nested section'));
    const nestedComments = await addCommentFromSelection(page1, commentBody);
    await step('replying to the section comment', async () => {
      await nestedComments.getByLabel('Reply to comment').fill(commentReply);
      await nestedComments.getByRole('button', {name: 'Reply', exact: true}).click();
      await nestedComments
        .getByText(commentReply, {exact: false})
        .waitFor({state: 'visible', timeout: 30_000});
    });
    await step('resolving the section comment', async () => {
      await nestedComments.getByRole('button', {name: 'Resolve', exact: true}).click();
      await nestedComments
        .getByRole('button', {name: 'Reopen', exact: true})
        .waitFor({state: 'visible', timeout: 30_000});
      await nestedComments
        .getByText('0 open · 1 total', {exact: false})
        .waitFor({state: 'visible', timeout: 30_000});
    });
    console.log('tree proof: section comment created, replied to, and resolved');

    await step('switching to the root section for comment isolation', () =>
      page1.getByRole('button', {name: 'Select Root section'}).click(),
    );
    await typeIntoSection(page1, sectionFor(page1, 'Root section'), isolatedRootText);
    await selectAllInSection(page1, sectionFor(page1, 'Root section'));
    await step('opening a root-section comment composer', async () => {
      const toolbar = page1.getByRole('toolbar', {name: 'Text formatting'});
      await toolbar.getByRole('button', {name: 'Add comment'}).waitFor({state: 'visible', timeout: 10_000});
      await toolbar.getByRole('button', {name: 'Add comment'}).click();
    });
    await step('asserting the nested comment does not leak into the root section', async () => {
      const dialog = page1.getByRole('dialog', {name: 'New comment'});
      await dialog.waitFor({state: 'visible', timeout: 10_000});
      // Several sections can hold live editors and their own comments panels;
      // scope the isolation check to the root section's panel.
      const rootComments = sectionFor(page1, 'Root section').getByRole('complementary', {
        name: 'Comments',
      });
      assert.equal(
        await rootComments.getByText(commentBody, {exact: false}).count(),
        0,
        'A comment must not appear in another section',
      );
      assert.equal(
        await rootComments.getByText(commentReply, {exact: false}).count(),
        0,
        'A reply must not appear in another section',
      );
      await dialog.getByRole('button', {name: 'Cancel'}).click();
    });
    await step('closing the root-section comments panel', async () => {
      const close = sectionFor(page1, 'Root section').getByRole('button', {
        name: 'Close comments',
      });
      if ((await close.count()) > 0) await close.first().click();
    });
    console.log('tree proof: comments do not leak across sections');

    // --- Section content history preview and restore ------------------------
    await step('selecting the nested section for history', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    let sectionHistory;
    let versionButtons;
    let versionCount = 0;
    for (let attempt = 0; attempt < 3 && versionCount === 0; attempt += 1) {
      if (attempt > 0) {
        await page1.reload({waitUntil: 'domcontentloaded'});
        await page1.getByRole('button', {name: 'Select Nested section'}).waitFor({state: 'visible', timeout: 30_000});
        await page1.getByRole('button', {name: 'Select Nested section'}).click();
      }
      sectionHistory = await sectionHistoryRegion(page1);
      versionButtons = sectionHistory.locator('.history-list button');
      // Moving focus to another section clears and refetches this panel. Wait
      // for the list to settle so the proof does not latch onto the previous
      // section's versions during the hand-off.
      await page1.waitForTimeout(300);
      const deadline = Date.now() + 20_000;
      let stableChecks = 0;
      while (Date.now() < deadline) {
        const current = await versionButtons.count();
        if (current > 0 && current === versionCount) {
          stableChecks += 1;
          if (stableChecks >= 5) break;
        } else {
          stableChecks = 0;
        }
        versionCount = current;
        await page1.waitForTimeout(100);
      }
    }
    if (versionCount === 0) {
      throw new Error('No section history versions were recorded');
    }
    let restoredPreview = '';
    let restoreVersionLabel = '';
    for (let index = versionCount - 1; index >= 0; index -= 1) {
      await versionButtons.nth(index).click();
      const preview = sectionHistory.getByLabel('Section version preview');
      await preview.waitFor({state: 'visible', timeout: 10_000});
      const previewText = (await preview.locator('pre').innerText()).trim();
      if (!previewText.includes(marker)) {
        restoredPreview = previewText;
        restoreVersionLabel = await versionButtons.nth(index).innerText();
        break;
      }
    }
    if (restoreVersionLabel === '') {
      throw new Error('No earlier section version differs from the edited content');
    }
    await step('restoring the earlier section version', async () => {
      await sectionHistory
        .getByRole('button', {name: /^Restore version/})
        .click();
      if (restoredPreview === 'This version is empty.') {
        await page1.waitForFunction(
          (needle) => {
            const section = [...document.querySelectorAll('.flowdoc-section')].find(
              (element) =>
                element
                  .querySelector('.flowdoc-section-heading')
                  ?.textContent.includes('Nested section') === true,
            );
            const editor = section?.querySelector('.section-editor');
            return editor !== null && editor !== undefined && !editor.textContent.includes(needle);
          },
          marker,
          {timeout: 30_000},
        );
      } else {
        await page1.waitForFunction(
          (needle) => {
            const section = [...document.querySelectorAll('.flowdoc-section')].find(
              (element) =>
                element
                  .querySelector('.flowdoc-section-heading')
                  ?.textContent.includes('Nested section') === true,
            );
            const editor = section?.querySelector('.section-editor');
            return editor !== null && editor !== undefined && editor.textContent.includes(needle);
          },
          restoredPreview.slice(0, 40),
          {timeout: 30_000},
        );
      }
    });
    console.log(`tree proof: section content restored from ${restoreVersionLabel.trim()}`);

    // --- Structured tree: review lifecycle ----------------------------------
    await step('returning to the tree gallery', () =>
      page1.getByRole('link', {name: 'Back to FlowDocs'}).click(),
    );
    await step('waiting for the gallery after the blank tree', () =>
      page1.locator('#new-document-title').waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('reloading the gallery after the blank tree', () =>
      page1.reload({waitUntil: 'domcontentloaded'}),
    );
    await step('waiting for the gallery after reload', () =>
      page1.locator('#new-document-title').waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting the created blank tree is listed after reload', () =>
      page1
        .locator('.tree-list-section')
        .getByRole('link', {name: blankTitle})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('tree proof: created blank tree remains listed after gallery reload');
    await step('waiting for the Default tree template option', () =>
      page1.getByRole('option', {name: 'Default tree'}).waitFor({state: 'attached', timeout: 30_000}),
    );
    await step('entering the structured tree title', () =>
      page1.locator('#new-document-title').fill(structuredTitle),
    );
    await step('selecting the structured template', () =>
      page1.locator('#new-tree-template').selectOption({label: 'Default tree'}),
    );
    await step('creating the structured tree', () =>
      page1.getByRole('button', {name: 'Create from FlowDoc Template'}).click(),
    );
    await step('waiting for the structured tree page', () =>
      page1.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    const structuredUrl = page1.url();
    await step('waiting for the Overview section', () =>
      page1.getByRole('button', {name: 'Select Overview'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting every required section renders continuously', async () => {
      for (const label of ['Overview', 'Tree']) {
        await page1
          .locator('.flowdoc-section .flowdoc-section-heading', {hasText: label})
          .first()
          .waitFor({state: 'visible', timeout: 30_000});
      }
    });
    await step('asserting the navigator shows status and an active row', async () => {
      await page1.locator('.tree-outline-status').first().waitFor({state: 'visible', timeout: 30_000});
      await page1.getByRole('button', {name: 'Select Overview'}).click();
      await page1
        .locator('.flowdoc-section.is-active .section-editor')
        .waitFor({state: 'visible', timeout: 30_000});
      await page1.waitForFunction(
        () => document.querySelectorAll('.flowdoc-section .section-editor').length >= 2,
        undefined,
        {timeout: 30_000},
      );
      await waitForOpenSockets(collabSockets, 1);
      assert.ok(
        (await page1.locator('.flowdoc-section .section-editor').count()) >= 2,
        'Every editable section near the viewport should be live',
      );
      assert.equal(
        openSockets(collabSockets).length,
        1,
        'The page should still have exactly one collaboration WebSocket',
      );
      assert.equal(
        await page1.locator('.tree-outline-row.is-selected').count(),
        1,
        'The active row must be marked in the navigator',
      );
    });
    const panel = reviewPanel(page1);
    await step('waiting for the review panel Overview row', () =>
      panel.getByRole('heading', {name: 'Overview'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log(`tree proof: structured tree created at ${structuredUrl}`);
    console.log('tree proof: near sections hold live editors behind one page socket');

    // Add the optional Details section before review so the accepted tree has
    // a later structural version; restoring the earlier version after
    // acceptance must therefore invalidate that acceptance.
    await step('adding the optional Details section', async () => {
      await page1.getByRole('button', {name: 'More actions for Tree'}).click();
      await page1.getByRole('button', {name: 'Add child to Tree'}).click();
    });
    await step('waiting for the Details section', () =>
      page1.getByRole('button', {name: 'Select Details'}).waitFor({state: 'visible', timeout: 30_000}),
    );

    await step('asserting the failing blocking check disables submit', async () => {
      const overviewRow = sectionRow(page1, 'Overview');
      await overviewRow
        .getByText('The summary must be filled in before submission.', {exact: false})
        .first()
        .waitFor({state: 'visible', timeout: 30_000});
      await overviewRow
        .getByText('Submit stays disabled until every blocking check passes.', {exact: false})
        .first()
        .waitFor({state: 'visible', timeout: 30_000});
      assert.equal(
        await overviewRow.getByRole('button', {name: 'Submit Overview'}).count(),
        0,
        'Submit must not be offered while a blocking check fails',
      );
    });
    console.log('tree proof: failing blocking check suppresses Submit');

    // Both the root ("Tree") and its child ("Overview") are required overview
    // sections, so both summaries must be filled and both sections reviewed.
    await step('selecting the Overview section', () =>
      page1.getByRole('button', {name: 'Select Overview'}).click(),
    );
    await insertTextIntoSection(
      page1,
      sectionFor(page1, 'Overview'),
      `${longFiller} ${summary}`,
      summary,
    );

    await step('selecting the root Tree section', () =>
      page1.getByRole('button', {name: 'Select Tree'}).click(),
    );
    await typeIntoSection(page1, sectionFor(page1, 'Tree'), rootSummary);

    // --- Full edit mode: far sections release, the focused one stays live ---
    // Re-focus a section other than the first so the first can leave the live
    // margin; the focused editor must survive the whole scroll.
    await step('re-selecting the Overview section for the release proof', () =>
      page1.getByRole('button', {name: 'Select Overview'}).click(),
    );
    await step('shrinking the viewport to one screen', async () => {
      await page1.setViewportSize({width: 900, height: 600});
      await page1.waitForTimeout(600);
    });
    await step('asserting far sections release to previews', async () => {
      await page1.locator('.flowdoc-section').last().scrollIntoViewIfNeeded();
      await page1.waitForTimeout(800);
      assert.ok(
        (await page1.locator('.flowdoc-section .section-preview').count()) >= 1,
        'Far sections should release to previews',
      );
      assert.ok(
        (await page1.locator('.flowdoc-section .section-editor').count())
          < (await page1.locator('.flowdoc-section').count()),
        'The page must not keep every section live',
      );
    });
    await step('asserting the first section becomes an editor again', async () => {
      await page1.locator('.flowdoc-section').first().scrollIntoViewIfNeeded();
      await page1
        .locator('.flowdoc-section')
        .first()
        .locator('.section-editor')
        .waitFor({state: 'visible', timeout: 30_000});
    });
    await step('asserting scroll-spy does not unmount the focused editor', async () => {
      const focused = page1.locator('.flowdoc-section.is-active');
      const before = (await focused.locator('.flowdoc-section-heading').innerText()).trim();
      await page1.locator('.flowdoc-section').last().scrollIntoViewIfNeeded();
      await page1.waitForTimeout(600);
      assert.equal(
        (await page1.locator('.flowdoc-section.is-active .flowdoc-section-heading').innerText()).trim(),
        before,
        'Scroll-spy must not move focus',
      );
      assert.equal(
        await page1.locator('.flowdoc-section.is-active .section-editor').count(),
        1,
        'The focused section must stay mounted',
      );
    });
    await step('restoring the author viewport', async () => {
      await page1.setViewportSize({width: 1280, height: 720});
      await page1.waitForTimeout(300);
    });
    console.log('tree proof: near sections stayed live, far sections released, and focus stayed mounted');

    await step('reloading the structured tree', () =>
      page1.reload({waitUntil: 'domcontentloaded'}),
    );
    await step('waiting for the review panel after reload', () =>
      reviewPanel(page1)
        .getByRole('heading', {name: 'Overview'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    const submitOverview = reviewPanel(page1).getByRole('button', {name: 'Submit Overview'});
    const submitTree = reviewPanel(page1).getByRole('button', {name: 'Submit Tree'});
    await step('waiting for both Submit actions to become available', async () => {
      await submitOverview.waitFor({state: 'visible', timeout: 30_000});
      await submitTree.waitFor({state: 'visible', timeout: 30_000});
    });
    await step('asserting both Submits are enabled', async () => {
      assert.equal(await submitOverview.isEnabled(), true, 'Overview Submit must be enabled once its summary is filled');
      assert.equal(await submitTree.isEnabled(), true, 'Tree Submit must be enabled once its summary is filled');
    });
    await step('asserting the tree is not yet accepted', async () => {
      assert.notEqual(await treeState(page1), 'accepted', 'The tree must not be accepted before review');
    });

    await step('submitting the Overview section', () => submitOverview.click());
    await step('waiting for the submitted Overview actions', () =>
      sectionRow(page1, 'Overview')
        .getByRole('button', {name: 'Return Overview'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('submitting the root Tree section', () => submitTree.click());
    await step('waiting for the submitted Tree actions', () =>
      sectionRow(page1, 'Tree')
        .getByRole('button', {name: 'Return Tree'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting the tree is in review', async () => {
      assert.equal(await treeState(page1), 'in_review', 'The tree should be in review after both submits');
    });
    console.log('tree proof: both required sections submitted; tree in review');

    await step('returning the Overview section', async () => {
      await reviewPanel(page1).getByLabel('Reason for Overview').fill(returnReason);
      await reviewPanel(page1).getByRole('button', {name: 'Return Overview'}).click();
    });
    await step('waiting for the returned Overview state', () =>
      sectionRow(page1, 'Overview')
        .locator('.review-state')
        .filter({hasText: 'returned'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the return reason', () =>
      reviewPanel(page1)
        .getByText(returnReason, {exact: false})
        .last()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting the tree is returned', async () => {
      assert.equal(await treeState(page1), 'returned', 'The tree should be returned while a required section is returned');
    });
    console.log('tree proof: Overview returned with a reason; tree returned');

    await step('re-submitting the Overview section', () =>
      reviewPanel(page1).getByRole('button', {name: 'Submit Overview'}).click(),
    );
    await step('waiting for the re-submitted Overview actions', () =>
      sectionRow(page1, 'Overview')
        .getByRole('button', {name: 'Return Overview'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting the tree is in review again', async () => {
      assert.equal(await treeState(page1), 'in_review', 'The tree should return to in_review after resubmit');
    });

    await step('asserting the submitter is not offered Accept', async () => {
      assert.equal(
        await sectionRow(page1, 'Overview').getByRole('button', {name: 'Accept Overview'}).count(),
        0,
        'The submitter must not be offered Accept',
      );
      assert.equal(
        await sectionRow(page1, 'Overview').getByRole('button', {name: 'Return Overview'}).count(),
        1,
        'The submitter must retain Return',
      );
      assert.equal(await sectionState(page1, 'Overview'), 'submitted');
      assert.notEqual(await treeState(page1), 'accepted');
    });
    console.log('tree proof: self-accept not projected for the submitter');

    // --- A second identity accepts the required sections --------------------
    adaContext = await browser.newContext();
    adaPage = await adaContext.newPage();
    await step('signing in with Dex as the reviewer', () =>
      signInAs(adaPage, appUrl, 'ada@flowdoc.local', 'flowdoc-ada'),
    );
    await step('opening the structured tree as the reviewer', () =>
      adaPage.goto(structuredUrl, {waitUntil: 'domcontentloaded'}),
    );
    await step('waiting for the reviewer review panel', async () => {
      await sectionRow(adaPage, 'Overview')
        .getByRole('button', {name: 'Accept Overview'})
        .waitFor({state: 'visible', timeout: 30_000});
      await sectionRow(adaPage, 'Tree')
        .getByRole('button', {name: 'Accept Tree'})
        .waitFor({state: 'visible', timeout: 30_000});
    });
    await step('asserting the tree is not yet accepted for the reviewer', async () => {
      assert.notEqual(await treeState(adaPage), 'accepted', 'The tree must wait for both required sections');
    });
    await step('accepting the Overview section as the reviewer', () =>
      sectionRow(adaPage, 'Overview').getByRole('button', {name: 'Accept Overview'}).click(),
    );
    await step('waiting for the Overview accepted state', () =>
      sectionRow(adaPage, 'Overview')
        .locator('.review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    // The author tab must learn about the reviewer's accept through the
    // BFF-proxied SSE stream, not a reload.
    await step('waiting for the author tab to receive the reviewer accept over SSE', () =>
      sectionRow(page1, 'Overview')
        .locator('.review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('tree proof: author tab received the reviewer accept over SSE');
    await step('asserting one accepted section does not accept the tree', async () => {
      assert.notEqual(await treeState(adaPage), 'accepted', 'The tree must wait for every required section');
    });
    await step('accepting the root Tree section as the reviewer', () =>
      sectionRow(adaPage, 'Tree').getByRole('button', {name: 'Accept Tree'}).click(),
    );
    await step('waiting for the Tree accepted state', () =>
      sectionRow(adaPage, 'Tree')
        .locator('.review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('accepting the tree explicitly', () =>
      reviewPanel(adaPage)
        .getByRole('button', {name: 'Accept tree'})
        .click(),
    );
    await step('asserting the tree is accepted after every required section', async () => {
      await reviewPanel(adaPage)
        .locator('.review-heading .review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000});
      assert.equal(await treeState(adaPage), 'accepted', 'The tree should be accepted after explicit tree approval');
    });
    console.log('tree proof: reviewer accepted every required section and the tree');

    // --- Tree structure history: restore invalidates the acceptance ---------
    await step('returning to the accepted structured tree', () =>
      page1.goto(structuredUrl, {waitUntil: 'domcontentloaded'}),
    );
    await step('waiting for the accepted tree state before restore', () =>
      reviewPanel(page1)
        .locator('.review-heading .review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    const treeHistory = await treeHistoryRegion(page1);
    const treeVersionButtons = treeHistory.locator('.history-list button');
    await step('waiting for the tree versions', () =>
      treeVersionButtons.last().waitFor({state: 'visible', timeout: 30_000}),
    );
    assert.ok(
      (await treeVersionButtons.count()) >= 2,
      'The accepted tree must have an earlier structural version to restore',
    );
    await step('previewing the earlier tree version', async () => {
      await treeVersionButtons.last().click();
      const preview = treeHistory.getByLabel('Tree version preview');
      await preview.waitFor({state: 'visible', timeout: 10_000});
      const previewText = await preview.innerText();
      assert.match(previewText, /sections/, 'The tree preview must summarize the restored structure');
    });
    await step('restoring the earlier tree version and invalidating acceptance', async () => {
      await treeHistory
        .getByRole('button', {name: /^Restore tree version/})
        .click();
      await page1.waitForFunction(
        () => {
          const state = document.querySelector('.review-heading .review-state');
          return state !== null && state.textContent.trim() !== 'accepted';
        },
        undefined,
        {timeout: 30_000},
      );
      await page1.waitForFunction(
        () => !document.body.textContent.includes('Select Details'),
        undefined,
        {timeout: 30_000},
      );
    });
    await step('asserting the restored structure and invalidated acceptance', async () => {
      assert.equal(
        await page1.getByRole('button', {name: 'Select Details'}).count(),
        0,
        'Restoring the earlier tree version must remove the later Details section',
      );
      assert.notEqual(
        await treeState(page1),
        'accepted',
        'A non-noop tree restore must invalidate the previous acceptance',
      );
      await page1.getByRole('button', {name: 'Select Overview'}).waitFor({state: 'visible', timeout: 30_000});
    });
    console.log('tree proof: tree restore refreshed the structure and invalidated acceptance');

    await step('returning to the gallery after review', () =>
      page1.getByRole('link', {name: 'Back to FlowDocs'}).click(),
    );
    await step('reloading the gallery after review', () =>
      page1.reload({waitUntil: 'domcontentloaded'}),
    );
    await step('waiting for the gallery after review reload', () =>
      page1.locator('#new-document-title').waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting both created trees are still listed after reload', async () => {
      for (const title of [blankTitle, structuredTitle]) {
        await page1
          .locator('.tree-list-section')
          .getByRole('link', {name: title})
          .waitFor({state: 'visible', timeout: 30_000});
      }
    });
    console.log('tree proof: both created trees remain listed after review reload');

    // --- Members, mentions, and host commands -------------------------------
    const membersTitle = `tree-members-${unique}`;
    await step('creating the members tree', async () => {
      await page1.locator('#new-document-title').fill(membersTitle);
      await page1.getByRole('button', {name: 'New FlowDoc'}).click();
      await page1.waitForURL(/\/doc\//, {timeout: 30_000});
    });
    await step('adding the members tree section', async () => {
      const add = page1.getByRole('button', {name: 'Add section'});
      await add.waitFor({state: 'visible', timeout: 30_000});
      await add.click();
    });
    const membersEditor = page1
      .locator('.section-editor [contenteditable="true"]')
      .first();
    await step('waiting for the members section editor', () =>
      membersEditor.waitFor({state: 'visible', timeout: 30_000}),
    );
    // Let the tree membership bootstrap and the collaboration room settle
    // before the dialog and the typeahead menus read from the BFF.
    await page1.waitForTimeout(1_500);

    const membersDialog = page1.getByRole('dialog', {name: 'Document members'});
    await step('opening the document members dialog', () =>
      page1.getByRole('button', {name: 'Members'}).click(),
    );
    await step('waiting for the caller owner row', () =>
      membersDialog.getByText('You').waitFor({state: 'visible', timeout: 15_000}),
    );
    await step('searching the people directory for Ada', () =>
      membersDialog.getByLabel('Search people').fill('ada'),
    );
    await step('adding Ada as a document member', () =>
      membersDialog.getByRole('button', {name: /^Add ada$/i}).click(),
    );
    await step('waiting for the added member row', () =>
      membersDialog
        .locator('.app-members-member')
        .filter({hasText: /ada/i})
        .waitFor({state: 'visible', timeout: 15_000}),
    );
    await step('closing the members dialog', () =>
      membersDialog.getByRole('button', {name: 'Close'}).click(),
    );
    console.log('tree proof: document member added through the header dialog');

    await step('focusing the section editor for a mention', async () => {
      await membersEditor.click();
      await page1.keyboard.press('End');
      await page1.keyboard.type(' @');
    });
    const peopleMenu = page1.getByRole('listbox', {name: 'People'});
    await step('waiting for the member mention candidate', () =>
      peopleMenu
        .getByRole('option', {name: /ada/i})
        .waitFor({state: 'visible', timeout: 15_000}),
    );
    await step('inserting the mention', () =>
      peopleMenu.getByRole('option', {name: /ada/i}).click(),
    );
    await step('asserting the mention chip', () =>
      page1
        .locator('.section-editor .lce-mention')
        .filter({hasText: /ada/i})
        .first()
        .waitFor({state: 'visible', timeout: 10_000}),
    );
    console.log('tree proof: document member inserted as a mention');

    await step('starting a host slash command', async () => {
      await membersEditor.click();
      await page1.keyboard.press('End');
      await page1.keyboard.press('Enter');
      await page1.keyboard.type('/date');
    });
    const commandsMenu = page1.getByRole('listbox', {name: 'Commands'});
    await step('waiting for the insert-date host command', () =>
      commandsMenu
        .getByRole('option', {name: /Insert date/})
        .waitFor({state: 'visible', timeout: 15_000}),
    );
    await step('running the insert-date host command', () =>
      commandsMenu.getByRole('option', {name: /Insert date/}).click(),
    );
    const today = new Date().toISOString().slice(0, 10);
    await step('asserting the server-rendered date', () =>
      page1
        .locator('.section-editor', {hasText: today})
        .first()
        .waitFor({state: 'visible', timeout: 10_000}),
    );
    console.log('tree proof: host slash command inserted the server-rendered date');
  } catch (error) {
    console.error(`app tree proof: failed — ${String(error)}`);
    console.error(`author page observed text:\n${await observedText(page1)}`);
    console.error(`reviewer page observed text:\n${await observedText(adaPage)}`);
    console.error(`viewer page observed text:\n${await observedText(viewerPage)}`);
    throw error;
  } finally {
    if (page1 && !page1.isClosed()) await page1.close().catch(() => {});
    if (adaPage && !adaPage.isClosed()) await adaPage.close().catch(() => {});
    if (viewerPage && !viewerPage.isClosed()) await viewerPage.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (adaContext) await adaContext.close().catch(() => {});
    if (viewerContext) await viewerContext.close().catch(() => {});
    if (browser) await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const keyDir = path.join(ROOT, '.e2e');
  const signingKeyFile = path.join(keyDir, `flowdoc-tree-e2e-${process.pid}-signing-key.pem`);
  fs.mkdirSync(keyDir, {recursive: true});
  fs.rmSync(signingKeyFile, {force: true});

  const databaseURL =
    process.env.DATABASE_URL ??
    'postgres://lexical:lexical@127.0.0.1:5435/flowdoc_treev1_test';
  // Each run owns its app database, so teardown can drop it without risking
  // a database another stack is using.
  const appDatabaseURL = deriveAppDatabaseURL(
    databaseURL,
    `flowdoc_app_e2e_${process.pid}`,
  );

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
    await runTreeProof({appUrl: stack.appUrl});
    console.log('app tree e2e: all checks passed');
  } catch (error) {
    process.exitCode = 1;
    console.error(`app tree e2e: failed — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await cleanupAppE2E({
      stop: stopAll,
      // The app database lives on the stack's Postgres server, so drop it
      // before the isolated Compose project (and its volumes) is removed.
      dropDatabase: () =>
        run('node', ['scripts/app-db.mjs', 'drop'], {
          env: {...process.env, APP_DATABASE_URL: appDatabaseURL},
        }).catch((error) => {
          console.error(`app tree e2e database cleanup: ${error.message}`);
        }),
      removeSigningKey: () => fs.rmSync(signingKeyFile, {force: true}),
    }).catch(() => {});
    await stack?.stopIsolated?.();
  }
}
