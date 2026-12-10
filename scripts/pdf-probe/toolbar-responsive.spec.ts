import {readFileSync} from 'node:fs';
import {expect, test} from 'playwright/test';

const viewerCss = readFileSync(
  new URL('../../packages/pdf-viewer/src/viewer.css', import.meta.url),
  'utf8',
);

// Mirrors the viewer's toolbar controls without React or a PDF engine. The
// layout assertion is about the CSS contract: every control must stay inside
// the viewport and the close button must stay on the toolbar at every width.
const toolbarFixture = `
  <div class="lce-pdf-backdrop">
    <div class="lce-pdf-panel">
      <div class="lce-pdf-toolbar">
        <div class="lce-pdf-toolbar-title">
          <span class="lce-pdf-title">A long PDF title that must truncate before the close button</span>
        </div>
        <div class="lce-pdf-toolbar-tools">
          <button class="lce-pdf-button" aria-label="Previous page">‹</button>
          <span class="lce-pdf-page-indicator" role="status">12 / 240</span>
          <button class="lce-pdf-button" aria-label="Next page">›</button>
          <div class="lce-pdf-zoom" role="group" aria-label="PDF zoom">
            <button class="lce-pdf-button" aria-label="Zoom out">−</button>
            <span class="lce-pdf-zoom-label">100%</span>
            <button class="lce-pdf-button" aria-label="Zoom in">+</button>
            <button class="lce-pdf-button" aria-label="Fit page">Fit</button>
          </div>
          <button class="lce-pdf-button lce-pdf-comments-toggle" aria-label="Toggle comments">
            Comments <span class="lce-pdf-comments-count">12</span>
          </button>
          <div class="lce-pdf-annotation-tools" role="group" aria-label="PDF annotation tools">
            <button class="lce-pdf-button">Highlight</button>
            <button class="lce-pdf-button">Underline</button>
            <button class="lce-pdf-button">Strikeout</button>
            <button class="lce-pdf-button" aria-label="Pin">Pin</button>
            <button class="lce-pdf-button">Delete annotation</button>
          </div>
          <div class="lce-pdf-find" role="search">
            <input aria-label="Find in PDF" placeholder="Find" />
            <button class="lce-pdf-button" aria-label="Previous match">↑</button>
            <span aria-label="Find results">1 / 9</span>
            <button class="lce-pdf-button" aria-label="Next match">↓</button>
          </div>
        </div>
        <button class="lce-pdf-close" aria-label="Close PDF">×</button>
      </div>
      <div class="lce-pdf-stage" style="height: 400px"></div>
    </div>
  </div>
`;

for (const width of [1440, 1280, 1200, 1150, 1101, 1024, 1000, 900, 600, 375, 320]) {
  test(`toolbar controls fit at ${width}px`, async ({page}) => {
    await page.setViewportSize({width, height: 800});
    await page.setContent(
      `<style>html, body { margin: 0; height: 100%; }${viewerCss}</style>${toolbarFixture}`,
    );

    const metrics = await page.evaluate(() => {
      const toolbar = document.querySelector<HTMLElement>('.lce-pdf-toolbar')!;
      const close = document.querySelector<HTMLElement>('.lce-pdf-close')!;
      const toolbarRect = toolbar.getBoundingClientRect();
      const closeRect = close.getBoundingClientRect();
      const controls = [
        ...toolbar.querySelectorAll<HTMLElement>('button, input'),
      ];
      const outside = controls
        .filter((control) => {
          const rect = control.getBoundingClientRect();
          return rect.left < -0.5 || rect.right > window.innerWidth + 0.5;
        })
        .map(
          (control) =>
            control.getAttribute('aria-label') ?? control.textContent ?? '',
        );
      const belowToolbar = controls
        .filter((control) => {
          const rect = control.getBoundingClientRect();
          return rect.bottom > toolbarRect.bottom + 0.5;
        })
        .map(
          (control) =>
            control.getAttribute('aria-label') ?? control.textContent ?? '',
        );

      return {
        toolbarScrollWidth: toolbar.scrollWidth,
        toolbarClientWidth: toolbar.clientWidth,
        close: {
          left: closeRect.left,
          right: closeRect.right,
          bottom: closeRect.bottom,
        },
        toolbarBottom: toolbarRect.bottom,
        outside,
        belowToolbar,
      };
    });

    expect(metrics.toolbarScrollWidth).toBeLessThanOrEqual(
      metrics.toolbarClientWidth + 1,
    );
    expect(metrics.close.left).toBeGreaterThanOrEqual(0);
    expect(metrics.close.right).toBeLessThanOrEqual(width + 0.5);
    expect(metrics.close.bottom).toBeLessThanOrEqual(
      metrics.toolbarBottom + 0.5,
    );
    expect(metrics.outside).toEqual([]);
    expect(metrics.belowToolbar).toEqual([]);
  });
}
