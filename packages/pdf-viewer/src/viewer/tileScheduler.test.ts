import {describe, expect, it, vi} from 'vitest';
import {
  fullPageClip,
  selectPageTopology,
  TileScheduler,
  type PdfTile,
} from './tileScheduler';
import type {PdfPageInfo, PdfRect} from '../types';

function page(widthPt: number, heightPt: number): PdfPageInfo {
  return {
    widthPt,
    heightPt,
    rotation: 0,
    mediaBox: {x: 0, y: 0, w: widthPt, h: heightPt},
    cropBox: {x: 0, y: 0, w: widthPt, h: heightPt},
    userUnit: 1,
  };
}

describe('TileScheduler', () => {
  it('returns visible tiles first and evicts beyond the cap', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 4});
    const tiles = s.visibleTiles(
      page(612, 792),
      {x: 0, y: 0, w: 800, h: 600} satisfies PdfRect,
      2,
    );
    expect(tiles[0]).toMatchObject({level: 1, row: 0, col: 0});
    expect(s.size).toBeLessThanOrEqual(4);
  });

  it('converts the device viewport to clipped PDF-point tiles from the top', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 8});
    const tiles = s.visibleTiles(
      page(612, 792),
      {x: 512, y: 256, w: 512, h: 512},
      2,
      3,
    );

    expect(tiles).toHaveLength(2);
    expect(tiles[0]).toEqual({
      page: 3,
      level: 1,
      row: 0,
      col: 1,
      scale: 2,
      clip: {x: 256, y: 536, w: 256, h: 256},
    });
    expect(tiles[1]?.clip).toEqual({x: 256, y: 280, w: 256, h: 256});
  });

  it('prioritizes the tiles nearest the viewport center', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 9});
    const viewport = {x: 0, y: 0, w: 1025, h: 1025};
    const tiles = s.visibleTiles(page(1536, 1536), viewport, 1);
    const prioritized = s.prioritize(tiles, viewport, 1);

    expect(
      prioritized.slice(0, 4).map((tile) => [tile.row, tile.col]),
    ).toEqual(
      expect.arrayContaining([
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1],
      ]),
    );
    expect(prioritized.at(-1)).toMatchObject({row: 2, col: 2});
  });

  it('prioritizes in PDF points rather than device pixels when zoomed', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 2});
    const tiles = s.visibleTiles(
      page(1024, 512),
      {x: 0, y: 0, w: 2048, h: 1024},
      2,
    );

    const prioritized = s.prioritize(
      tiles,
      {x: 600, y: 0, w: 0, h: 512},
      2,
    );
    expect(prioritized[0]).toMatchObject({row: 0, col: 1});
  });

  it('uses nominal tile strides for partial bottom and right edges', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 4});
    const tiles = s.visibleTiles(
      page(600, 600),
      {x: 0, y: 0, w: 600, h: 600},
      1,
    );
    expect(tiles.at(-1)?.clip).toEqual({x: 512, y: 0, w: 88, h: 88});

    const prioritized = s.prioritize(
      tiles,
      {x: 556, y: 500, w: 0, h: 0},
      1,
    );
    expect(prioritized[0]).toMatchObject({row: 1, col: 1});
  });

  it('keeps a visible working set above the cap and evicts only non-visible tiles', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 2});
    const info = page(1536, 512);
    const visible = s.visibleTiles(
      info,
      {x: 0, y: 0, w: 1536, h: 512},
      1,
    );
    expect(visible).toHaveLength(3);
    expect(s.size).toBe(3);
    const buffers = visible.map(() => bitmap());
    visible.forEach((entry, index) => s.set(entry, buffers[index]!));
    for (const buffer of buffers) expect(buffer.close).not.toHaveBeenCalled();

    s.visibleTiles(info, {x: 0, y: 0, w: 512, h: 512}, 1);
    expect(s.size).toBe(2);
    expect(s.get(visible[0]!)).toBe(buffers[0]);
    expect(
      buffers
        .slice(1)
        .filter((buffer) => buffer.close.mock.calls.length === 1),
    ).toHaveLength(1);
  });

  it('protects retained tiles before an overlapping visible set expands', () => {
    const s = new TileScheduler({tileSize: 512, maxTiles: 1});
    const info = page(1024, 512);
    const [right] = s.visibleTiles(
      info,
      {x: 512, y: 0, w: 512, h: 512},
      1,
    );
    const rightBuffer = bitmap();
    s.set(right!, rightBuffer);

    const expanded = s.visibleTiles(
      info,
      {x: 0, y: 0, w: 1024, h: 512},
      1,
    );

    expect(expanded).toHaveLength(2);
    expect(s.size).toBe(2);
    expect(s.get(right!)).toBe(rightBuffer);
    expect(rightBuffer.close).not.toHaveBeenCalled();
  });

  it('protects and deduplicates an in-flight tile during LRU pressure', async () => {
    const s = new TileScheduler({maxTiles: 1});
    const pending = deferred<ImageBitmap>();
    const render = vi.fn(() => pending.promise);
    const request = s.getOrLoad(tile(0, 0, 0), render);
    expect(s.getOrLoad(tile(0, 0, 0), render)).toBe(request);
    expect(render).toHaveBeenCalledTimes(1);

    const evicted = bitmap();
    s.set(tile(0, 0, 1), evicted);
    expect(evicted.close).toHaveBeenCalledTimes(1);
    expect(s.size).toBe(1);

    const loaded = bitmap();
    pending.resolve(loaded);
    expect(await request).toBe(loaded);
    expect(s.get(tile(0, 0, 0))).toBe(loaded);
  });

  it('keeps CropBox-local clips when the crop origin is non-zero', () => {
    const info = {
      ...page(468, 648),
      cropBox: {x: 72, y: 72, w: 468, h: 648},
    };
    const s = new TileScheduler({tileSize: 512});
    const tiles = s.visibleTiles(
      info,
      {x: 0, y: 0, w: 468, h: 648},
      1,
    );

    expect(tiles[0]?.clip).toEqual({x: 0, y: 136, w: 468, h: 512});
    expect(fullPageClip(info)).toEqual({x: 0, y: 0, w: 468, h: 648});
  });

  it.each([90, 180, 270])(
    'keeps %i-degree post-rotation partial tiles inside the page',
    (rotation) => {
      const info = {
        ...page(468, 648),
        rotation,
        cropBox: {x: 72, y: 72, w: 468, h: 648},
      };
      const s = new TileScheduler({tileSize: 512});
      const tiles = s.visibleTiles(
        info,
        {x: 0, y: 0, w: 468, h: 648},
        1,
      );

      expect(tiles).toHaveLength(2);
      expect(tiles.at(-1)?.clip).toEqual({x: 0, y: 0, w: 468, h: 136});
      for (const entry of tiles) {
        expect(entry.clip.x).toBeGreaterThanOrEqual(0);
        expect(entry.clip.y).toBeGreaterThanOrEqual(0);
        expect(entry.clip.x + entry.clip.w).toBeLessThanOrEqual(info.widthPt);
        expect(entry.clip.y + entry.clip.h).toBeLessThanOrEqual(info.heightPt);
        expect(fullPageClip(info)).toEqual({
          x: 0,
          y: 0,
          w: info.widthPt,
          h: info.heightPt,
        });
      }
    },
  );

  it('gets buffers, evicts the least recently used buffer, and closes it', () => {
    const s = new TileScheduler({maxTiles: 2});
    const a = tile(0, 0, 0);
    const b = tile(0, 0, 1);
    const c = tile(0, 0, 2);
    const bitmapA = bitmap();
    const bitmapB = bitmap();
    const bitmapC = bitmap();
    s.set(a, bitmapA);
    s.set(b, bitmapB);
    s.get(a);

    s.set(c, bitmapC);

    expect(s.get(a)).toBe(bitmapA);
    expect(s.get(b)).toBeUndefined();
    expect(bitmapB.close).toHaveBeenCalledTimes(1);
    expect(s.get(c)).toBe(bitmapC);
    expect(s.size).toBe(2);
  });

  it('never retains a full-page buffer and tile buffers for the same page', () => {
    const s = new TileScheduler({maxTiles: 4});
    const tileBuffer = bitmap();
    const fullPage = bitmap();
    const nextTile = bitmap();
    s.set(tile(4, 0, 0), tileBuffer);

    s.setFullPage(4, fullPage);
    expect(tileBuffer.close).toHaveBeenCalledTimes(1);
    expect(s.size).toBe(0);
    expect(s.getFullPage(4)).toBe(fullPage);

    s.set(tile(4, 0, 0), nextTile);
    expect(fullPage.close).toHaveBeenCalledTimes(1);
    expect(s.getFullPage(4)).toBeUndefined();

    s.releasePage(4);
    expect(nextTile.close).toHaveBeenCalledTimes(1);
    expect(s.size).toBe(0);
  });

  it('bounds full-page buffers and releases stale pages', () => {
    const s = new TileScheduler();
    const first = bitmap();
    const second = bitmap();
    s.setFullPage(0, first);
    s.setFullPage(1, second);

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(s.getFullPage(0)).toBeUndefined();
    expect(s.fullPageSize).toBe(1);
    s.releasePage(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(s.fullPageSize).toBe(0);
  });
});

describe('selectPageTopology', () => {
  it('uses 512px tiles inside the 16ms budget and at the boundary', () => {
    expect(selectPageTopology()).toEqual({kind: 'tiles', tileSize: 512});
    expect(selectPageTopology({tile512P95Ms: 13.717})).toEqual({
      kind: 'tiles',
      tileSize: 512,
    });
    expect(selectPageTopology({tile512P95Ms: 16})).toEqual({
      kind: 'tiles',
      tileSize: 512,
    });
  });

  it('uses a full page plus client slicing for decode-bound pages', () => {
    expect(
      selectPageTopology({tile512P95Ms: 42, tile256P95Ms: 33}),
    ).toEqual({kind: 'full-page-slice'});
    expect(
      selectPageTopology({hint: {kind: 'full-page-slice'}}),
    ).toEqual({kind: 'full-page-slice'});
  });

  it('uses 256px tiles for the fill-bound sec-edgar measurement', () => {
    // M0: sec-edgar-annual-report took 24.9ms at 512 and 8.0ms at 256.
    expect(selectPageTopology({tile512P95Ms: 24.9})).toEqual({
      kind: 'tiles',
      tileSize: 256,
    });
    expect(
      selectPageTopology({tile512P95Ms: 24.9, tile256P95Ms: 8.0}),
    ).toEqual({kind: 'tiles', tileSize: 256});
  });
});

function tile(page: number, row: number, col: number): PdfTile {
  return {
    page,
    level: 0,
    row,
    col,
    scale: 1,
    clip: {x: col * 512, y: row * 512, w: 512, h: 512},
  };
}

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return {promise, resolve};
}

function bitmap(): ImageBitmap & {close: ReturnType<typeof vi.fn>} {
  return {close: vi.fn()} as unknown as ImageBitmap & {
    close: ReturnType<typeof vi.fn>;
  };
}
