#!/usr/bin/env node
// Real-browser desktop smoke test. This is not physical iOS support evidence.
// Run with: caffeinate -dimsu node scripts/ipad-probe/smoke.mjs
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {chromium, webkit} from 'playwright';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const serverPath = fileURLToPath(new URL('./serve.mjs', import.meta.url));
const outputPath = fileURLToPath(new URL('../../reports/ipad-probe/smoke.json', import.meta.url));
const port = 8320;
const origin = `http://127.0.0.1:${port}`;
const results = [];
const server = spawn(process.execPath, [serverPath, '--port', String(port)], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'inherit'],
});
let serverOutput = '';
server.stdout.on('data', (chunk) => { serverOutput += chunk; });

try {
  await waitForServer();
  for (const [engine, browserType] of [['chromium', chromium], ['webkit', webkit]]) {
    const browser = await browserType.launch({headless: true});
    try {
      const context = await browser.newContext({viewport: {width: 1100, height: 1000}});
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      const response = await page.goto(`${origin}/scripts/ipad-probe/index.html`);
      assert.equal(response?.status(), 200, `${engine}: probe page HTTP status`);
      await page.waitForFunction(() => window.__ipadProbeAutoComplete === true, undefined, {timeout: 90_000});

      const beforeActions = await report(page);
      assert.equal(beforeActions.checks.find((check) => check.id === 'pdf-render')?.status, 'PASS',
        `${engine}: real PDF render: ${JSON.stringify(beforeActions)}`);
      await page.locator('#copy-text-button').click();
      await page.locator('#pdf-file').setInputFiles(`${root}/apps/flowdoc-app/web/public/showcase.pdf`);
      await page.waitForFunction(() => window.__ipadProbeReport?.summary.pending === 0, undefined,
        {timeout: 15_000});

      const result = await report(page);
      assert.match(result.deviceVerification, /awaiting a physical device run/i);
      assert.equal(result.summary.failed, 0, `${engine}: ${JSON.stringify(result)}`);
      assert.equal(result.summary.passed, 7, `${engine}: ${JSON.stringify(result)}`);
      assert.equal(result.summary.pending, 0, `${engine}: ${JSON.stringify(result)}`);
      assert.ok(result.checks.every((check) => check.status === 'PASS'), `${engine}: every check PASS`);
      assert.deepEqual(pageErrors, [], `${engine}: uncaught browser errors`);
      results.push({engine, result, pageErrors});
      console.log(`${engine}: ${result.summary.passed}/7 PASS; ${result.deviceVerification}`);
    } finally {
      await browser.close();
    }
  }
  const output = {
    generatedAt: new Date().toISOString(),
    deviceVerification: 'awaiting a physical device run; desktop Chromium/WebKit are not iOS evidence',
    results,
  };
  await mkdir(fileURLToPath(new URL('../../reports/ipad-probe/', import.meta.url)), {recursive: true});
  await writeFile(outputPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(`Smoke report: ${outputPath}`);
} catch (error) {
  console.error(serverOutput);
  throw error;
} finally {
  server.kill();
}

async function report(page) {
  return page.evaluate(() => window.__ipadProbeReport);
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`${origin}/scripts/ipad-probe/index.html`);
      if (response.ok) return;
    } catch {
      // The server may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`probe server did not start: ${serverOutput}`);
}
