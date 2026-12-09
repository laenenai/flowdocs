#!/usr/bin/env node
// Playwright proof for the showcase flow. The authoring page first publishes
// a new schema-1 template through the real BFF (validate, confirm, publish),
// the template gallery then instantiates it and its Summary block renders in
// the requirements panel. The gallery also creates a document from the
// published Vendor policy template, the editor renders it as a sectioned
// document, and the finance section's content syncs live to a second tab and
// survives a reload. scripts/app-e2e.mjs runs this after the two-tab proofs.
import assert from 'node:assert/strict';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {chromium} from 'playwright';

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

export async function runShowcaseProof({
  appUrl = process.env.APP_URL ?? 'http://localhost:5173',
} = {}) {
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const documentTitle = `phase1-${unique}`;
  const authoredTitle = `authored-${unique}`;
  const marker = `showcase-marker-${unique}`;
  let browser;
  let page1;
  let page2;

  try {
    browser = await chromium.launch({headless: true});
    const context = await browser.newContext();
    page1 = await context.newPage();

    await step('signing in with Dex', () => signIn(page1, appUrl));
    console.log('showcase: Dex login passed');

    // Author a fresh schema-1 template through the real authoring page: the
    // page's client talks to the BFF with the session cookie, and the BFF
    // swaps in the minted API token for validate and publish.
    const templateId = `showcase-${unique}`;
    const templateLabel = `Showcase ${unique}`;
    const templateSource = JSON.stringify({
      schema: 1,
      id: templateId,
      version: '1.0.0',
      defaultLocale: 'en',
      label: {en: templateLabel},
      approval: {mode: 'single', role: 'reviewer'},
      blocks: [
        {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true, instructions: {en: 'Write a summary.'}},
      ],
      checks: [],
    }, null, 2);

    await step('opening the template authoring page', () =>
      page1.getByRole('link', {name: 'New template'}).click(),
    );
    const sourceEditor = page1.getByRole('textbox', {name: 'Manifest source'});
    await step('waiting for the authoring source field', () =>
      sourceEditor.waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('checking that Tab leaves the source editor', async () => {
      await sourceEditor.focus();
      await page1.keyboard.press('Tab');
      const focusTrapped = await page1.evaluate(() =>
        Boolean(document.activeElement?.closest('.cm-editor')),
      );
      assert.ok(!focusTrapped, 'Tab must move focus out of the source editor');
    });
    await step('opening schema completions', async () => {
      await sourceEditor.click();
      await page1.keyboard.press('ControlOrMeta+A');
      await page1.keyboard.insertText('schema: 1\n');
      await page1.keyboard.insertText('i');
      await page1.keyboard.press('Control+Space');
      const completion = page1.locator('.cm-tooltip-autocomplete');
      await completion.waitFor({state: 'visible', timeout: 30_000});
      assert.ok(
        (await completion.innerText()).includes('id'),
        'Schema completion did not contain id',
      );
      await page1.keyboard.press('Escape');
      await completion.waitFor({state: 'hidden'});
    });
    await step('selecting JSON format', () =>
      page1.getByLabel('Format').selectOption('json'),
    );
    await step('entering the template source', async () => {
      await sourceEditor.click();
      await page1.keyboard.press('ControlOrMeta+A');
      await page1.keyboard.insertText(templateSource);
    });
    await step('validating the template', () =>
      page1.getByRole('button', {name: 'Validate'}).click(),
    );
    await step('waiting for the valid preview', () =>
      page1.getByText(templateId).first().waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('converting the template source to YAML', () =>
      page1.getByRole('button', {name: 'Convert to YAML'}).click(),
    );
    await step('opening publish confirmation', () =>
      page1.getByRole('button', {name: 'Publish'}).click(),
    );
    await step('confirming publish', () =>
      page1.getByRole('dialog', {name: 'Publish template'})
        .getByRole('button', {name: 'Confirm publish'})
        .click(),
    );
    await step('waiting for the publish success', async () => {
      const publishResult = page1.getByRole('status', {name: 'Publish result'});
      await publishResult.waitFor({state: 'visible', timeout: 30_000});
      assert.ok(
        (await publishResult.innerText()).includes(`Published ${templateId}@1.0.0`),
        'Publish result did not contain the published template id and version',
      );
    });
    console.log(`showcase: template "${templateId}" published through the BFF`);
    await step('returning to the documents page', () =>
      page1.getByRole('button', {name: 'Continue'}).click(),
    );

    // The freshly published template is instantiable like any other card:
    // the gallery lists it beside the deployment templates, and a document
    // created from it carries the Summary block requirement.
    await step('opening the template gallery for the authored template', () =>
      page1.getByRole('button', {name: 'New from template'}).click(),
    );
    const authoredGallery = page1.getByRole('dialog', {name: 'New from template'});
    const authoredCard = authoredGallery.getByRole('button', {name: templateLabel});
    await step('waiting for the authored template card', () =>
      authoredCard.waitFor({state: 'visible', timeout: 30_000}),
    );
    await authoredCard.click();
    console.log('showcase: gallery opened and the authored template selected');

    const authoredTitleField = page1.locator('#template-document-title');
    await step('waiting for the authored create form', () =>
      authoredTitleField.waitFor({state: 'visible', timeout: 30_000}),
    );
    await authoredTitleField.fill(authoredTitle);
    await step('selecting the English locale for the authored document', () =>
      page1.locator('#template-document-locale').selectOption('en'),
    );
    await step('creating the document from the authored template', () =>
      page1.getByRole('button', {name: 'Create document'}).click(),
    );
    await step('waiting for the authored document URL', () =>
      page1.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    console.log(`showcase: document "${authoredTitle}" created at ${page1.url()}`);

    const authoredPanel = page1.getByRole('complementary', {name: 'Document requirements'});
    await step('waiting for the authored document requirements panel', () =>
      authoredPanel.waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the authored template in the panel', () =>
      authoredPanel
        .locator('.requirements-template', {hasText: templateLabel})
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the Summary block', () =>
      authoredPanel
        .locator('.requirements-block-label', {hasText: 'Summary'})
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('showcase: authored document renders the Summary block');
    await step('navigating back to the documents page', () =>
      page1.getByRole('link', {name: 'Back to documents'}).click(),
    );

    // Open the gallery and pick the deployment-published Vendor policy card.
    await step('opening the template gallery', () =>
      page1.getByRole('button', {name: 'New from template'}).click(),
    );
    const gallery = page1.getByRole('dialog', {name: 'New from template'});
    const vendorCard = gallery.getByRole('button', {name: /Vendor policy/});
    await step('waiting for the Vendor policy template card', () =>
      vendorCard.waitFor({state: 'visible', timeout: 30_000}),
    );
    await vendorCard.click();
    console.log('showcase: gallery opened and Vendor policy selected');

    // The pinned create form: title, locale by option value, create.
    const titleField = page1.locator('#template-document-title');
    await step('waiting for the create-from-template form', () =>
      titleField.waitFor({state: 'visible', timeout: 30_000}),
    );
    await titleField.fill(documentTitle);
    await step('selecting the English locale', () =>
      page1.locator('#template-document-locale').selectOption('en'),
    );
    await step('creating the document from the template', () =>
      page1.getByRole('button', {name: 'Create document'}).click(),
    );
    await step('waiting for the new document URL', () =>
      page1.waitForURL(/\/doc\//, {timeout: 30_000}),
    );
    const documentUrl = page1.url();
    console.log(`showcase: document "${documentTitle}" created at ${documentUrl}`);

    // The instantiated document is sectioned: both manifest sections render.
    const finance = page1.locator('[data-section-key="finance"]');
    const legal = page1.locator('[data-section-key="legal"]');
    await step('waiting for the finance section', () =>
      finance.waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the legal section', () =>
      legal.waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('showcase: finance and legal sections rendered');

    // The requirements panel names the template and shows the draft status.
    const panel = page1.getByRole('complementary', {name: 'Document requirements'});
    await step('waiting for the requirements panel', () =>
      panel.waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the panel template label', () =>
      panel
        .locator('.requirements-template', {hasText: 'Vendor policy'})
        .first()
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    await step('waiting for the Draft status pill', () =>
      panel
        .locator('.requirements-header-actions')
        .getByText('Draft', {exact: true})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('showcase: requirements panel shows Vendor policy and Draft');

    // Type into the finance section's editable content (the assumptions
    // paragraph is its unlocked block; the budget table is locked). The editor
    // is one contenteditable root, so the caret is placed inside the section
    // and the marker is asserted inside the section element itself.
    const financeEditable = finance.locator('[data-section-content] > p').last();
    await step('clicking into the finance section content', () =>
      financeEditable.click(),
    );
    await page1.keyboard.press('End');
    await page1.keyboard.type(` ${marker}`);
    await step('waiting for the marker in the finance section', () =>
      page1
        .locator('[data-section-key="finance"]', {hasText: marker})
        .waitFor({state: 'visible', timeout: 5_000}),
    );
    console.log('showcase: marker typed into the finance section');

    // A second tab at the same URL sees the marker within 5 seconds.
    page2 = await context.newPage();
    await page2.goto(documentUrl, {waitUntil: 'domcontentloaded'});
    await step('waiting for the marker on the second tab', () =>
      page2.waitForFunction(
        (expected) => document.body.innerText.includes(expected),
        marker,
        {timeout: 5_000},
      ),
    );
    await step('waiting for the marker in the second tab finance section', () =>
      page2
        .locator('[data-section-key="finance"]', {hasText: marker})
        .waitFor({state: 'visible', timeout: 5_000}),
    );
    console.log('showcase: marker synced to the second tab');

    // The marker persisted: a reload of the first tab still shows it.
    await page1.reload({waitUntil: 'domcontentloaded'});
    await step('waiting for the finance section after reload', () =>
      page1.locator('[data-section-key="finance"]').waitFor({
        state: 'visible',
        timeout: 30_000,
      }),
    );
    await step('waiting for the marker after reload', () =>
      page1
        .locator('[data-section-key="finance"]', {hasText: marker})
        .waitFor({state: 'visible', timeout: 30_000}),
    );
    console.log('showcase: marker persisted the reload');
  } catch (error) {
    console.error(`app showcase proof: failed — ${String(error)}`);
    console.error(`page 1 observed text:\n${await observedText(page1)}`);
    console.error(`page 2 observed text:\n${await observedText(page2)}`);
    throw error;
  } finally {
    if (page1 && !page1.isClosed()) await page1.close().catch(() => {});
    if (page2 && !page2.isClosed()) await page2.close().catch(() => {});
    if (browser) await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    await runShowcaseProof();
  } catch {
    process.exitCode = 1;
  }
}
