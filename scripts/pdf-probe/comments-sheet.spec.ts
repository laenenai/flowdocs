import {readFileSync} from 'node:fs';
import {expect, test} from 'playwright/test';

const viewerCss = readFileSync(
  new URL('../../packages/pdf-viewer/src/viewer.css', import.meta.url),
  'utf8',
);

// Mirrors the panel, stage, and comments rail nesting. The mobile sheet is a
// CSS contract: at <=640px the rail overlays the stage as a bottom sheet with
// a 54px peek; at 641-1200px it is the stacked third grid row; above 1200px it
// is the side column.
const sheetFixture = `
  <div class="lce-pdf-backdrop">
    <div class="lce-pdf-panel">
      <div class="lce-pdf-toolbar">
        <div class="lce-pdf-toolbar-title"><span class="lce-pdf-title">PDF</span></div>
        <div class="lce-pdf-toolbar-tools"></div>
        <button class="lce-pdf-close" aria-label="Close PDF">×</button>
      </div>
      <div class="lce-pdf-stage"><button class="lce-pdf-thread-pin" aria-label="Comment">1</button></div>
      <aside class="lce-pdf-thread-panel" data-collapsed="true" aria-label="PDF comment threads">
        <div class="lce-pdf-comments-header">
          <span aria-hidden="true" class="lce-pdf-sheet-handle"></span>
          <h2>Comments <span class="lce-pdf-comments-count">2</span></h2>
          <label class="lce-pdf-comments-filter"><input type="checkbox" /> Hide resolved</label>
          <button class="lce-pdf-button lce-pdf-sheet-toggle" aria-expanded="false" aria-label="Expand comments">⌃</button>
        </div>
        <section data-pdf-thread-panel="thread-1">
          <p class="lce-pdf-comment-meta">Page 1 · Comment 1</p>
          <strong>Ada</strong>
          <p>Thread body</p>
          <form>
            <textarea rows="2"></textarea>
            <button class="lce-pdf-button">Reply</button>
          </form>
        </section>
      </aside>
    </div>
  </div>
`;

async function loadFixture(page: import('playwright/test').Page, width: number) {
  await page.setViewportSize({width, height: 800});
  // The panel rises/scales for 140ms; keep geometry stable while measuring.
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.setContent(
    `<style>html, body { margin: 0; height: 100%; }${viewerCss}</style>${sheetFixture}`,
  );
}

async function metrics(page: import('playwright/test').Page) {
  return page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>('.lce-pdf-thread-panel')!;
    const header = document.querySelector<HTMLElement>(
      '.lce-pdf-comments-header',
    )!;
    const section = document.querySelector<HTMLElement>(
      '[data-pdf-thread-panel]',
    )!;
    const toggle = document.querySelector<HTMLElement>(
      '.lce-pdf-sheet-toggle',
    )!;
    const pin = document.querySelector<HTMLElement>('.lce-pdf-thread-pin')!;
    const pinRect = pin.getBoundingClientRect();
    const pinHitInset = getComputedStyle(pin, '::after').inset;
    const style = getComputedStyle(rail);
    const rect = rail.getBoundingClientRect();
    return {
      position: style.position,
      gridRowStart: style.gridRowStart,
      gridColumnStart: style.gridColumnStart,
      maxHeight: style.maxHeight,
      height: rect.height,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      headerDisplay: getComputedStyle(header).display,
      sectionDisplay: getComputedStyle(section).display,
      toggleDisplay: getComputedStyle(toggle).display,
      pinWidth: pinRect.width,
      pinHeight: pinRect.height,
      pinHitInset,
    };
  });
}

test('comments rail is a peekable bottom sheet on a phone', async ({page}) => {
  await loadFixture(page, 375);

  const collapsed = await metrics(page);
  expect(collapsed.position).toBe('absolute');
  expect(collapsed.left).toBeCloseTo(0, 0);
  expect(collapsed.right).toBeCloseTo(375, 0);
  expect(collapsed.bottom).toBeCloseTo(800, 0);
  expect(collapsed.height).toBeLessThanOrEqual(56);
  expect(collapsed.headerDisplay).toBe('flex');
  expect(collapsed.sectionDisplay).toBe('none');
  expect(collapsed.toggleDisplay).not.toBe('none');
  const hitInset = Math.abs(Number.parseFloat(collapsed.pinHitInset));
  expect(collapsed.pinWidth + hitInset * 2).toBeGreaterThanOrEqual(44);
  expect(collapsed.pinHeight + hitInset * 2).toBeGreaterThanOrEqual(44);

  await page.evaluate(() => {
    document
      .querySelector('.lce-pdf-thread-panel')
      ?.setAttribute('data-collapsed', 'false');
  });
  const expanded = await metrics(page);
  expect(expanded.height).toBeGreaterThan(56);
  expect(expanded.height).toBeLessThanOrEqual(560);
  expect(expanded.sectionDisplay).toBe('flex');
});

test('comments rail stays stacked on a tablet', async ({page}) => {
  await loadFixture(page, 1024);

  const layout = await metrics(page);
  expect(layout.position).toBe('static');
  expect(layout.gridRowStart).toBe('3');
  expect(layout.sectionDisplay).toBe('flex');
  expect(layout.toggleDisplay).toBe('none');
});

test('comments rail is the side column on desktop', async ({page}) => {
  await loadFixture(page, 1440);

  const layout = await metrics(page);
  expect(layout.position).toBe('static');
  expect(layout.gridColumnStart).toBe('2');
  expect(layout.sectionDisplay).toBe('flex');
  expect(layout.toggleDisplay).toBe('none');
});
