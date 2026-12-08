#!/usr/bin/env node
// Outline click-to-section navigation proof for the tree and spike pages.
//
// Opens the seeded tree, clicks the outline link for the last visible
// section and then for the root section, then clicks the spike page's last
// outline row. It asserts for each click:
//
//   - the URL hash matches the clicked link's `#section-<nodeId>` anchor;
//   - the target section's bounding box intersects the viewport;
//   - the clicked tree-page outline link marks itself with aria-current="true".
//
// On failure it dumps the URL hash, scroll position, viewport size, and
// every section bounding box, so the report shows exactly where the
// browser stopped.
//
// Usage: node scripts/tree-outline-navigation.mjs
// Override the target with TREE_URL; the dev servers are expected on
// 5173 (web), 3000 (API), and 1234 (Hocuspocus).

import {chromium} from 'playwright';

const TREE_URL =
  process.env.TREE_URL ??
  'http://localhost:5173/tree/1a52391b-fc77-4434-93a8-f429c2e6ea6d';
const SPIKE_URL =
  process.env.SPIKE_URL ??
  'http://localhost:5173/dev/tree-spike?tree=1a52391b-fc77-4434-93a8-f429c2e6ea6d';

const consoleErrors = [];

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

/** Outline anchors in reading order, as rendered. */
function outlineHrefs(page) {
  return page.evaluate(() =>
    Array.from(
      document.querySelectorAll('.tree-spike-outline a.tree-spike-node-label'),
    ).map((link) => link.getAttribute('href')),
  );
}

/** Live hash, scroll position, and section boxes for failure reports. */
async function dumpState(page) {
  const state = await page.evaluate(() => ({
    url: window.location.href,
    hash: window.location.hash,
    scrollY: window.scrollY,
    viewport: {width: window.innerWidth, height: window.innerHeight},
    sections: Array.from(document.querySelectorAll('.tree-spike-section')).map(
      (element) => ({
        id: element.id,
        box: element.getBoundingClientRect().toJSON(),
      }),
    ),
  }));
  console.error(`page state: ${JSON.stringify(state, null, 2)}`);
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

  await page.goto(TREE_URL, {waitUntil: 'domcontentloaded'});
  await page
    .locator('.tree-spike-outline a.tree-spike-node-label')
    .first()
    .waitFor({state: 'visible', timeout: 20000});
  await page
    .locator('.tree-spike-section[id^="section-"]')
    .first()
    .waitFor({state: 'visible', timeout: 20000});

  const hrefs = await outlineHrefs(page);
  assert(
    hrefs.length >= 2,
    `expected several outline links, saw ${hrefs.length}`,
  );
  for (const href of hrefs) {
    assert(
      typeof href === 'string' && /^#section-.+/.test(href),
      `outline link has no section anchor href: ${JSON.stringify(href)}`,
    );
  }

  // The last outline row is the deepest, last visible section; the first
  // row is the root. Both must scroll their section into the viewport.
  const targets = [
    {label: 'last visible section', href: hrefs[hrefs.length - 1]},
    {label: 'root section', href: hrefs[0]},
  ];

  for (const target of targets) {
    await page
      .locator(`.tree-spike-outline a[href="${target.href}"]`)
      .click();

    await page.waitForFunction(
      (expectedHash) => window.location.hash === expectedHash,
      target.href,
      {timeout: 5000},
    );
    assert(
      page.url().endsWith(target.href),
      `URL ${page.url()} does not end with the clicked hash ${target.href}`,
    );

    // The hashchange handler re-renders the clicked link as current.
    await page.waitForFunction(
      (expectedHash) =>
        document
          .querySelector(`.tree-spike-outline a[href="${expectedHash}"]`)
          ?.getAttribute('aria-current') === 'true',
      target.href,
      {timeout: 5000},
    );

    const section = await page.evaluate((hash) => {
      const element = document.getElementById(hash.slice(1));
      if (element === null) {
        return null;
      }
      const box = element.getBoundingClientRect();
      return {
        box: box.toJSON(),
        viewport: {width: window.innerWidth, height: window.innerHeight},
        scrollY: window.scrollY,
        intersects:
          box.top < window.innerHeight &&
          box.bottom > 0 &&
          box.left < window.innerWidth &&
          box.right > 0,
      };
    }, target.href);

    assert(
      section !== null,
      `no section element rendered for hash ${target.href}`,
    );
    assert(
      section.intersects,
      `${target.label} ${target.href} is outside the viewport: ${JSON.stringify(section)}`,
    );

    console.log(
      `${target.label}: ok (${target.href}, scrollY=${section.scrollY})`,
    );
  }

  await page.goto(SPIKE_URL, {waitUntil: 'domcontentloaded'});
  const spikeLinks = page.locator(
    '.tree-spike-outline a.tree-spike-node-label',
  );
  await spikeLinks.last().waitFor({state: 'visible', timeout: 20000});
  const spikeLinkCount = await spikeLinks.count();
  assert(
    spikeLinkCount > 2,
    `expected a spike outline row beyond the first two, saw ${spikeLinkCount}`,
  );
  const spikeHref = await spikeLinks.last().getAttribute('href');
  assert(
    typeof spikeHref === 'string' && /^#section-.+/.test(spikeHref),
    `spike outline link has no section anchor href: ${JSON.stringify(spikeHref)}`,
  );
  await spikeLinks.last().click();
  await page.waitForFunction(
    (expectedHash) => window.location.hash === expectedHash,
    spikeHref,
    {timeout: 5000},
  );
  assert(
    page.url().endsWith(spikeHref),
    `URL ${page.url()} does not end with the clicked spike hash ${spikeHref}`,
  );
  const spikeSection = await page.evaluate((hash) => {
    const element = document.getElementById(hash.slice(1));
    if (element === null) {
      return null;
    }
    const box = element.getBoundingClientRect();
    return {
      box: box.toJSON(),
      scrollY: window.scrollY,
      intersects:
        box.top < window.innerHeight &&
        box.bottom > 0 &&
        box.left < window.innerWidth &&
        box.right > 0,
    };
  }, spikeHref);
  assert(
    spikeSection !== null,
    `spike page has no section element for last outline row ${spikeHref}`,
  );
  assert(
    spikeSection.intersects,
    `spike last outline section ${spikeHref} is outside the viewport: ${JSON.stringify(spikeSection)}`,
  );
  console.log(
    `spike last outline section: ok (${spikeHref}, scrollY=${spikeSection.scrollY})`,
  );

  console.log('outline navigation: ok');
} catch (error) {
  console.error(`outline navigation: FAILED — ${error.message}`);
  if (page) {
    try {
      await dumpState(page);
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
