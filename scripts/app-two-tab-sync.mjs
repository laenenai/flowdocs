#!/usr/bin/env node
// End-to-end proof for the embedded app: create a document through the real
// BFF/Dex flow, open it in two tabs with a shared authenticated browser
// context, and require an edit in one Lexical editor to reach the other.
//
// Usage: APP_URL=http://localhost:5173 node scripts/app-two-tab-sync.mjs

import { chromium } from 'playwright';

const appUrl = process.env.APP_URL ?? 'http://localhost:5173';
const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const documentTitle = `two-tab-sync-${unique}`;
const marker = `marker-${unique}`;

let browser;
let page1;
let page2;

async function observedText(page) {
  if (!page || page.isClosed()) {
    return '<page unavailable>';
  }
  try {
    return await page.locator('body').innerText({ timeout: 2000 });
  } catch (error) {
    return `<could not read page body: ${String(error)}>`;
  }
}

try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  page1 = await context.newPage();
  await page1.goto(appUrl, { waitUntil: 'domcontentloaded' });

  const signInButton = page1.getByRole('button', { name: 'Sign in with Dex' });
  const newDocumentTitle = page1.locator('#new-document-title');
  await Promise.race([
    signInButton.waitFor({ state: 'visible', timeout: 20000 }),
    newDocumentTitle.waitFor({ state: 'visible', timeout: 20000 }),
  ]);

  if (await signInButton.isVisible()) {
    await signInButton.click();
    await page1
      .locator('input[name="login"], #login')
      .first()
      .waitFor({ state: 'visible', timeout: 20000 });

    let loginField = page1.locator('input[name="login"]').first();
    if ((await loginField.count()) === 0) {
      loginField = page1.locator('#login').first();
    }
    let passwordField = page1.locator('input[name="password"]').first();
    if ((await passwordField.count()) === 0) {
      passwordField = page1.locator('#password').first();
    }
    await loginField.fill(process.env.DEX_LOGIN ?? 'demo@flowdoc.local');
    await passwordField.fill(process.env.DEX_PASSWORD ?? 'flowdoc-demo');
    await page1.locator('button[type="submit"], input[type="submit"]').first().click();
  }

  await newDocumentTitle.waitFor({ state: 'visible', timeout: 30000 });
  await newDocumentTitle.fill(documentTitle);
  await page1.getByRole('button', { name: 'New document', exact: true }).click();
  await page1.waitForURL(/\/doc\//, { timeout: 30000 });
  const documentUrl = page1.url();

  page2 = await context.newPage();
  await page2.goto(documentUrl, { waitUntil: 'domcontentloaded' });

  const editor1 = page1.locator('[contenteditable="true"]').first();
  const editor2 = page2.locator('[contenteditable="true"]').first();
  await Promise.all([
    editor1.waitFor({ state: 'visible', timeout: 30000 }),
    editor2.waitFor({ state: 'visible', timeout: 30000 }),
  ]);

  await editor1.click();
  await page1.keyboard.type(marker);

  await page2.waitForFunction(
    (expectedMarker) => document.body.innerText.includes(expectedMarker),
    marker,
    { timeout: 5000 },
  );

  console.log(`app two-tab sync: ok — ${documentTitle}`);
} catch (error) {
  process.exitCode = 1;
  console.error(`app two-tab sync: failed — ${String(error)}`);
  console.error(`page 1 observed text:\n${await observedText(page1)}`);
  console.error(`page 2 observed text:\n${await observedText(page2)}`);
} finally {
  if (browser) {
    await browser.close();
  }
}
