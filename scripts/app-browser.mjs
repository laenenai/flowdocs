#!/usr/bin/env node
// Shared browser helpers for the app's Playwright proofs. The sign-in helper
// walks the real Dex login, so every proof starts from a page that is already
// authenticated against the BFF — including contexts retained across a BFF
// restart, which must be offered the sign-in button again.
import process from 'node:process';

function dexFields(page) {
  return {
    login: page.locator('input[name="login"], #login').first(),
    password: page.locator('input[name="password"], #password').first(),
  };
}

/**
 * Signs the page in through Dex and lands on the documents page.
 *
 * A new context, and a context retained across a BFF restart, must both see
 * the sign-in button. If a Dex-side session already exists, the login
 * completes immediately and the proof continues from documents.
 */
export async function signIn(page, appUrl) {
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
