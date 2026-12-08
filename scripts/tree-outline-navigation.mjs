#!/usr/bin/env node
// Outline navigation proof for the tree and spike pages.
//
// Covers click navigation, cold-loading a late section URL before any sections
// render, and a fragment whose owner-only target mounts after a role change.
// In addition to matching hashes and aria-current, targets must actually move
// into view and their headers must clear the configured scroll margin.
//
// Usage: node scripts/tree-outline-navigation.mjs
// Override the targets with TREE_URL and SPIKE_URL; the dev servers are
// expected on 5173 (web), 3000 (API), and 1234 (Hocuspocus).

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

async function waitForSections(page) {
  await page
    .locator('.tree-spike-outline a.tree-spike-node-label')
    .first()
    .waitFor({state: 'visible', timeout: 20000});
  await page
    .locator('.tree-spike-section[id^="section-"]')
    .first()
    .waitFor({state: 'visible', timeout: 20000});
  await page.waitForFunction(
    () => {
      const sectionCount = document.querySelectorAll(
        '.tree-spike-section[id^="section-"]',
      ).length;
      return (
        sectionCount > 0 &&
        document.querySelectorAll('.tree-spike-section [contenteditable]')
          .length === sectionCount
      );
    },
    undefined,
    {timeout: 20000},
  );
}

async function sectionState(page, hash) {
  return page.evaluate((expectedHash) => {
    const element = document.getElementById(expectedHash.slice(1));
    if (element === null) {
      return null;
    }
    const box = element.getBoundingClientRect();
    return {
      box: box.toJSON(),
      documentHeight: document.documentElement.scrollHeight,
      scrollMarginTop: Number.parseFloat(getComputedStyle(element).scrollMarginTop),
      scrollY: window.scrollY,
      viewport: {width: window.innerWidth, height: window.innerHeight},
      intersects:
        box.top < window.innerHeight &&
        box.bottom > 0 &&
        box.left < window.innerWidth &&
        box.right > 0,
    };
  }, hash);
}

async function waitForSectionInView(page, hash) {
  await page.waitForFunction(
    (expectedHash) => {
      if (window.location.hash !== expectedHash) {
        return false;
      }
      const box = document
        .getElementById(expectedHash.slice(1))
        ?.getBoundingClientRect();
      return (
        box !== undefined &&
        box.top < window.innerHeight &&
        box.bottom > 0 &&
        box.left < window.innerWidth &&
        box.right > 0
      );
    },
    hash,
    {timeout: 5000},
  );
  const state = await sectionState(page, hash);
  assert(state !== null, `no section element rendered for hash ${hash}`);
  assert(state.intersects, `${hash} is outside the viewport: ${JSON.stringify(state)}`);
  assert(
    state.scrollMarginTop >= 23,
    `${hash} has insufficient scroll margin: ${JSON.stringify(state)}`,
  );
  if (state.scrollY > 0 && state.documentHeight > state.viewport.height) {
    assert(
      state.box.top >= state.scrollMarginTop - 1,
      `${hash} header does not clear page chrome: ${JSON.stringify(state)}`,
    );
  }
  return state;
}

async function gotoBeforeSectionsRender(page, url, hash) {
  // A goto that changes only the hash is a same-document navigation. Start
  // from a blank document so this is a genuine cold application load.
  await page.goto('about:blank');
  await page.goto(url, {waitUntil: 'domcontentloaded'});
  assert(page.url().endsWith(hash), `URL ${page.url()} does not end with ${hash}`);
  assert(
    (await sectionState(page, hash)) === null,
    `${hash} target rendered before the cold/deferred navigation could be tested`,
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
  await waitForSections(page);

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

  // Both targets start outside the viewport at their respective scroll
  // positions. Intersection alone would pass if the page never moved.
  const targets = [
    {label: 'last visible section', href: hrefs[hrefs.length - 1]},
    {label: 'root section', href: hrefs[0]},
  ];

  for (const target of targets) {
    const before = await sectionState(page, target.href);
    assert(before !== null, `click target ${target.href} is missing before click`);
    assert(!before.intersects, `${target.label} was already visible before click`);

    await page
      .locator(`.tree-spike-outline a[href="${target.href}"]`)
      .click();

    // The hashchange handler re-renders the clicked link as current.
    await page.waitForFunction(
      (expectedHash) =>
        window.location.hash === expectedHash &&
        document
          .querySelector(`.tree-spike-outline a[href="${expectedHash}"]`)
          ?.getAttribute('aria-current') === 'true',
      target.href,
      {timeout: 5000},
    );
    assert(
      page.url().endsWith(target.href),
      `URL ${page.url()} does not end with the clicked hash ${target.href}`,
    );

    const after = await waitForSectionInView(page, target.href);
    assert(
      before.scrollY !== after.scrollY &&
        Math.abs(before.box.top - after.box.top) > 1,
      `${target.label} click did not move the target: before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
    );

    console.log(
      `${target.label}: ok (${target.href}, scrollY=${after.scrollY})`,
    );
  }

  const treeLateHref = hrefs[hrefs.length - 1];
  await gotoBeforeSectionsRender(
    page,
    `${TREE_URL}${treeLateHref}`,
    treeLateHref,
  );
  await waitForSections(page);
  const coldTree = await waitForSectionInView(page, treeLateHref);
  assert(coldTree.scrollY > 0, 'cold tree fragment did not scroll from the top');
  console.log(
    `tree cold late section: ok (${treeLateHref}, scrollY=${coldTree.scrollY})`,
  );

  await page.goto(SPIKE_URL, {waitUntil: 'domcontentloaded'});
  await waitForSections(page);
  const spikeLinks = page.locator(
    '.tree-spike-outline a.tree-spike-node-label',
  );
  const spikeLinkCount = await spikeLinks.count();
  assert(
    spikeLinkCount > 2,
    `expected a spike outline row beyond the first two, saw ${spikeLinkCount}`,
  );
  const spikeHrefs = await outlineHrefs(page);
  const spikeHref = spikeHrefs[spikeHrefs.length - 1];
  assert(
    typeof spikeHref === 'string' && /^#section-.+/.test(spikeHref),
    `spike outline link has no section anchor href: ${JSON.stringify(spikeHref)}`,
  );
  const beforeSpikeClick = await sectionState(page, spikeHref);
  assert(beforeSpikeClick !== null && !beforeSpikeClick.intersects,
    `spike click target was already visible: ${JSON.stringify(beforeSpikeClick)}`);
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
  const spikeSection = await waitForSectionInView(page, spikeHref);
  assert(
    beforeSpikeClick.scrollY !== spikeSection.scrollY &&
      Math.abs(beforeSpikeClick.box.top - spikeSection.box.top) > 1,
    `spike click did not move its target: before=${JSON.stringify(beforeSpikeClick)} after=${JSON.stringify(spikeSection)}`,
  );
  console.log(
    `spike last outline section: ok (${spikeHref}, scrollY=${spikeSection.scrollY})`,
  );

  await gotoBeforeSectionsRender(
    page,
    `${SPIKE_URL}${spikeHref}`,
    spikeHref,
  );
  await waitForSections(page);
  const coldSpike = await waitForSectionInView(page, spikeHref);
  assert(coldSpike.scrollY > 0, 'cold spike fragment did not scroll from the top');
  console.log(
    `spike cold late section: ok (${spikeHref}, scrollY=${coldSpike.scrollY})`,
  );

  // Load the same owner-only hash as a viewer, where its target remains absent
  // after the initial render. Switching back to owner mounts it later.
  await gotoBeforeSectionsRender(
    page,
    `${SPIKE_URL}${spikeHref}`,
    spikeHref,
  );
  await page.getByLabel('View as').selectOption('viewer');
  await waitForSections(page);
  assert(
    (await sectionState(page, spikeHref)) === null,
    `deferred target ${spikeHref} should be hidden from the viewer`,
  );
  await page.getByLabel('View as').selectOption('owner');
  await waitForSections(page);
  const deferredSpike = await waitForSectionInView(page, spikeHref);
  assert(deferredSpike.scrollY > 0, 'deferred spike fragment did not scroll');
  console.log(
    `spike role-deferred section: ok (${spikeHref}, scrollY=${deferredSpike.scrollY})`,
  );

  // Once consumed, a later snapshot must respect the reader's new position.
  await page.evaluate(() => window.scrollTo(0, 0));
  for (const role of ['viewer', 'owner']) {
    await page.getByLabel('View as').selectOption(role);
    await waitForSections(page);
  }
  const afterSnapshot = await sectionState(page, spikeHref);
  assert(
    afterSnapshot !== null && afterSnapshot.scrollY === 0,
    `a later snapshot re-scrolled a consumed fragment: ${JSON.stringify(afterSnapshot)}`,
  );
  console.log('spike later snapshot keeps reader position: ok');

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
