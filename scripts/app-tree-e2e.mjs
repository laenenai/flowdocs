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
//
// Run directly (`node scripts/app-tree-e2e.mjs`) to start an isolated stack
// and tear down only the processes this script spawned.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium} from 'playwright';

import {ROOT, startAppStack, stopAll} from './app-stack.mjs';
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

async function typeIntoSelectedSection(page, text) {
  const editor = page.locator('.section-editor [contenteditable="true"]').first();
  await step('waiting for the section editor', () =>
    editor.waitFor({state: 'visible', timeout: 30_000}),
  );
  // The collaboration room syncs after the editor mounts; give the initial
  // Yjs state a moment before typing so the local edit is not replaced.
  await page.waitForTimeout(1_000);
  await step('clicking into the section editor', () => editor.click());
  await step('typing into the section editor', () => page.keyboard.type(text));
  await step('waiting for the typed text in the editor', () =>
    page
      .locator('.section-editor', {hasText: text})
      .first()
      .waitFor({state: 'visible', timeout: 10_000}),
  );
  // The collab server debounces its Postgres store (1s); wait for it before
  // a reload reads the persisted projection.
  await page.waitForTimeout(1_700);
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

  let browser;
  let page1;
  let adaPage;
  let context;
  let adaContext;

  try {
    browser = await chromium.launch({headless: true});
    context = await browser.newContext();
    page1 = await context.newPage();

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
      page1.getByRole('button', {name: 'New document'}).click(),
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
      page1.getByRole('button', {name: 'Rename Section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('renaming the root section', async () => {
      await page1.getByRole('button', {name: 'Rename Section'}).click();
      await page1.getByLabel('New name for Section').fill('Root section');
      await page1.getByRole('button', {name: 'Save name for Section'}).click();
    });
    await step('waiting for the renamed root section', () =>
      page1.getByRole('button', {name: 'Select Root section'}).waitFor({state: 'visible', timeout: 30_000}),
    );

    await step('adding a nested section', () =>
      page1.getByRole('button', {name: 'Add child to Root section'}).click(),
    );
    await step('waiting for the nested section', () =>
      page1.getByRole('button', {name: 'Rename Section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('renaming the nested section', async () => {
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
    await typeIntoSelectedSection(page1, marker);
    console.log('tree proof: nested section edited');

    await step('reloading the blank tree', () => page1.reload({waitUntil: 'domcontentloaded'}));
    await step('waiting for the nested section after reload', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('re-selecting the nested section', () =>
      page1.getByRole('button', {name: 'Select Nested section'}).click(),
    );
    await step('waiting for the persisted edit', () =>
      page1
        .locator('.section-editor', {hasText: marker})
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('tree proof: nested section edit persisted the reload');

    // --- Structured tree: review lifecycle ----------------------------------
    await step('returning to the tree gallery', () =>
      page1.getByRole('link', {name: 'Back to trees'}).click(),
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
      page1.getByRole('button', {name: 'Create from template'}).click(),
    );
    await step('waiting for the structured tree page', () =>
      page1.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    const structuredUrl = page1.url();
    await step('waiting for the Overview section', () =>
      page1.getByRole('button', {name: 'Select Overview'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    const panel = reviewPanel(page1);
    await step('waiting for the review panel Overview row', () =>
      panel.getByRole('heading', {name: 'Overview'}).waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log(`tree proof: structured tree created at ${structuredUrl}`);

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
    await typeIntoSelectedSection(page1, summary);

    await step('selecting the root Tree section', () =>
      page1.getByRole('button', {name: 'Select Tree'}).click(),
    );
    await typeIntoSelectedSection(page1, rootSummary);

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
        .getByRole('button', {name: 'Accept Overview'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('submitting the root Tree section', () => submitTree.click());
    await step('waiting for the submitted Tree actions', () =>
      sectionRow(page1, 'Tree')
        .getByRole('button', {name: 'Accept Tree'})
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
        .getByRole('button', {name: 'Accept Overview'})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('asserting the tree is in review again', async () => {
      assert.equal(await treeState(page1), 'in_review', 'The tree should return to in_review after resubmit');
    });

    await step('attempting a self-accept as the submitting owner', async () => {
      await sectionRow(page1, 'Overview')
        .getByRole('button', {name: 'Accept Overview'})
        .click();
      await reviewPanel(page1)
        .getByRole('alert')
        .filter({hasText: 'refused this review action'})
        .waitFor({state: 'visible', timeout: 30_000});
    });
    await step('asserting the self-accept left the section submitted', async () => {
      assert.equal(
        await sectionState(page1, 'Overview'),
        'submitted',
        'The section must remain submitted after a refused self-accept',
      );
      assert.notEqual(await treeState(page1), 'accepted', 'A refused self-accept must not accept the tree');
    });
    console.log('tree proof: self-accept rejected');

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
    await step('asserting the tree is accepted after every required section', async () => {
      await reviewPanel(adaPage)
        .locator('.review-heading .review-state')
        .filter({hasText: 'accepted'})
        .waitFor({state: 'visible', timeout: 30_000});
      assert.equal(await treeState(adaPage), 'accepted', 'The tree should be accepted once every required section is accepted');
    });
    console.log('tree proof: reviewer accepted every required section; tree accepted');

    await step('returning to the gallery after review', () =>
      page1.getByRole('link', {name: 'Back to trees'}).click(),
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
  } catch (error) {
    console.error(`app tree proof: failed — ${String(error)}`);
    console.error(`author page observed text:\n${await observedText(page1)}`);
    console.error(`reviewer page observed text:\n${await observedText(adaPage)}`);
    throw error;
  } finally {
    if (page1 && !page1.isClosed()) await page1.close().catch(() => {});
    if (adaPage && !adaPage.isClosed()) await adaPage.close().catch(() => {});
    if (context) await context.close().catch(() => {});
    if (adaContext) await adaContext.close().catch(() => {});
    if (browser) await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const keyDir = path.join(ROOT, '.e2e');
  const signingKeyFile = path.join(keyDir, `flowdoc-tree-e2e-${process.pid}-signing-key.pem`);
  fs.mkdirSync(keyDir, {recursive: true});
  fs.rmSync(signingKeyFile, {force: true});

  let stack;
  try {
    stack = await startAppStack({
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
    await runTreeProof({appUrl: stack.appUrl});
    console.log('app tree e2e: all checks passed');
  } catch (error) {
    process.exitCode = 1;
    console.error(`app tree e2e: failed — ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await stopAll();
    fs.rmSync(signingKeyFile, {force: true});
  }
}
