import type {PdfPageInfo, PdfRect} from '../types';

export type PdfTile = {
  page: number;
  level: number;
  row: number;
  col: number;
  clip: PdfRect;
  scale: number;
};

type TileBuffer = ImageBitmap | ImageData;
export type {TileBuffer as PdfTileBuffer};

type CacheEntry = {
  tile: PdfTile;
  buffer: TileBuffer | null;
  visible: boolean;
  inFlight: boolean;
  promise: Promise<TileBuffer> | null;
};

export type TileSchedulerOptions = {
  tileSize?: number;
  maxTiles?: number;
};

export type PageTopology =
  | {kind: 'tiles'; tileSize: 256 | 512}
  | {kind: 'full-page-slice'};

export type PageTopologyCost = {
  tile512P95Ms?: number;
  tile256P95Ms?: number;
  hint?: PageTopology;
};

/**
 * PDFium clips are CropBox-local and page dimensions are already post-rotation.
 * CropBox x/y origins are document coordinates and must never be added here.
 */
export function fullPageClip(pageInfo: PdfPageInfo): PdfRect {
  return {x: 0, y: 0, w: pageInfo.widthPt, h: pageInfo.heightPt};
}

/**
 * Selects one device-buffer strategy per page. The sec-edgar M0 measurement
 * (24.9ms at 512, 8.0ms at 256) exercises the small-tile branch; decode-bound
 * pages that remain over budget at both sizes use full-page slicing.
 */
export function selectPageTopology({
  tile512P95Ms,
  tile256P95Ms,
  hint,
}: PageTopologyCost = {}): PageTopology {
  if (hint !== undefined) return hint;
  if (tile512P95Ms === undefined || tile512P95Ms <= 16) {
    return {kind: 'tiles', tileSize: 512};
  }
  if (tile256P95Ms === undefined || tile256P95Ms <= 16) {
    return {kind: 'tiles', tileSize: 256};
  }
  return {kind: 'full-page-slice'};
}

/**
 * Visible-tile calculation, request dedupe, and an LRU with a soft cap.
 * Visible and in-flight entries are never LRU-evicted, so a visible working set
 * may exceed `maxTiles`; the cap remains enforced for all other entries.
 */
export class TileScheduler {
  readonly tileSize: number;
  readonly maxTiles: number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly fullPages = new Map<number, TileBuffer>();
  private readonly tileTops = new WeakMap<PdfTile, number>();

  constructor({tileSize = 512, maxTiles = 200}: TileSchedulerOptions = {}) {
    this.tileSize = tileSize;
    this.maxTiles = maxTiles;
  }

  get size(): number {
    return this.entries.size;
  }

  get fullPageSize(): number {
    return this.fullPages.size;
  }

  visibleTiles(
    pageInfo: PdfPageInfo,
    deviceViewport: PdfRect,
    scale: number,
    page = 0,
    tileSize = this.tileSize,
    pixelRatio = 1,
  ): PdfTile[] {
    // Page clips remain in PDFium's CropBox-local (0,0) coordinate space even
    // when pageInfo.cropBox has a non-zero document-space origin. Width/height
    // are post-rotation, so all rotation values use this same grid unchanged.
    //
    // `scale` is CSS pixels per page point. Tiles are rasterized at the nearest
    // power-of-two level of `scale * pixelRatio`, so a 2x display gets a 2x
    // bitmap while the canvas still occupies its CSS size. Without this the
    // browser upscales a 1x bitmap and every glyph is soft.
    const level = Math.round(Math.log2(scale * pixelRatio));
    const tileScale = 2 ** level;
    const tilePoints = tileSize / tileScale;
    const viewport = {
      x: deviceViewport.x / scale,
      y: deviceViewport.y / scale,
      w: deviceViewport.w / scale,
      h: deviceViewport.h / scale,
    };
    const firstCol = Math.max(0, Math.floor(viewport.x / tilePoints));
    const firstRow = Math.max(0, Math.floor(viewport.y / tilePoints));
    const lastCol = Math.min(
      Math.ceil(pageInfo.widthPt / tilePoints) - 1,
      Math.ceil((viewport.x + viewport.w) / tilePoints) - 1,
    );
    const lastRow = Math.min(
      Math.ceil(pageInfo.heightPt / tilePoints) - 1,
      Math.ceil((viewport.y + viewport.h) / tilePoints) - 1,
    );
    const tiles: PdfTile[] = [];
    for (let row = firstRow; row <= lastRow; row += 1) {
      for (let col = firstCol; col <= lastCol; col += 1) {
        const x = col * tilePoints;
        const y = Math.max(0, pageInfo.heightPt - (row + 1) * tilePoints);
        const tile = {
          page,
          level,
          row,
          col,
          scale: tileScale,
          clip: {
            x,
            y,
            w: Math.min(tilePoints, pageInfo.widthPt - x),
            h: Math.min(tilePoints, pageInfo.heightPt - row * tilePoints - y),
          },
        };
        tiles.push(tile);
        this.tileTops.set(tile, row * tilePoints);
      }
    }
    const visibleKeys = new Set(tiles.map((tile) => this.key(tile)));
    for (const [key, entry] of this.entries) {
      if (entry.tile.page === page) entry.visible = visibleKeys.has(key);
    }
    // Pre-mark retained entries before inserts can trigger eviction, because a
    // newly visible earlier tile must not evict a retained tile later in order.
    for (const tile of tiles) this.touch(tile, true);
    return tiles;
  }

  prioritize(
    tiles: PdfTile[],
    deviceViewport: PdfRect,
    scale: number,
  ): PdfTile[] {
    const centerX = (deviceViewport.x + deviceViewport.w / 2) / scale;
    const centerY = (deviceViewport.y + deviceViewport.h / 2) / scale;
    const tileTop = (tile: PdfTile): number =>
      this.tileTops.get(tile) ?? tile.row * tile.clip.h;
    return [...tiles]
      .sort((a, b) => {
        const aDistance = Math.hypot(
          a.clip.x + a.clip.w / 2 - centerX,
          tileTop(a) + a.clip.h / 2 - centerY,
        );
        const bDistance = Math.hypot(
          b.clip.x + b.clip.w / 2 - centerX,
          tileTop(b) + b.clip.h / 2 - centerY,
        );
        return aDistance - bDistance;
      })
      .map((tile) => {
        this.touch(tile);
        return tile;
      });
  }

  get(tile: PdfTile): TileBuffer | undefined {
    const key = this.key(tile);
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.touch(tile);
    return entry.buffer ?? undefined;
  }

  /** Starts at most one request per tile key and protects it from LRU eviction. */
  getOrLoad(
    tile: PdfTile,
    render: () => Promise<TileBuffer>,
  ): Promise<TileBuffer> {
    const key = this.key(tile);
    const existing = this.entries.get(key);
    if (existing?.promise !== null && existing?.promise !== undefined) {
      this.touch(tile);
      return existing.promise;
    }
    if (existing?.buffer) {
      this.touch(tile);
      return Promise.resolve(existing.buffer);
    }

    this.touch(tile, false, true);
    const entry = this.entries.get(key)!;
    let rendered: Promise<TileBuffer>;
    try {
      rendered = render();
    } catch (error) {
      entry.inFlight = false;
      throw error;
    }
    const request = Promise.resolve(rendered).then(
      (buffer) => {
        this.inFlightFinished(key, entry);
        if (this.entries.get(key) !== entry) {
          closeBuffer(buffer);
          throw new Error('PDF tile request was invalidated');
        }
        entry.buffer = buffer;
        return buffer;
      },
      (error: unknown) => {
        this.inFlightFinished(key, entry);
        throw error;
      },
    );
    entry.promise = request;
    return request;
  }

  set(tile: PdfTile, buffer: TileBuffer): void {
    this.releaseFullPage(tile.page);
    this.touch(tile);
    const entry = this.entries.get(this.key(tile));
    if (entry === undefined) {
      closeBuffer(buffer);
      return;
    }
    if (entry.buffer !== null && entry.buffer !== buffer) {
      closeBuffer(entry.buffer);
    }
    entry.buffer = buffer;
  }

  getFullPage(page: number): TileBuffer | undefined {
    const buffer = this.fullPages.get(page);
    if (buffer === undefined) return undefined;
    this.fullPages.delete(page);
    this.fullPages.set(page, buffer);
    return buffer;
  }

  setFullPage(page: number, buffer: TileBuffer): void {
    this.releaseTiles(page);
    this.releaseFullPage(page);
    this.fullPages.set(page, buffer);
    // At most one ~48MB (4000x3000 RGBA) full-page buffer is retained.
    const oldest = this.fullPages.keys().next().value;
    if (this.fullPages.size > 1 && oldest !== undefined) {
      this.releaseFullPage(oldest);
    }
  }

  releasePage(page: number): void {
    this.releaseTiles(page);
    this.releaseFullPage(page);
  }

  clear(): void {
    for (const key of this.entries.keys()) this.release(key);
    for (const page of this.fullPages.keys()) this.releaseFullPage(page);
  }

  private touch(tile: PdfTile, visible = false, inFlight = false): void {
    const key = this.key(tile);
    const previous = this.entries.get(key);
    this.entries.delete(key);
    const entry = previous ?? {
      tile,
      buffer: null,
      visible: false,
      inFlight: false,
      promise: null,
    };
    if (visible) entry.visible = true;
    if (inFlight) entry.inFlight = true;
    this.entries.set(key, entry);
    this.evictNonVisible();
  }

  private evictNonVisible(): void {
    while (this.entries.size > this.maxTiles) {
      const candidate = [...this.entries].find(
        ([, entry]) => !entry.visible && !entry.inFlight,
      )?.[0];
      if (candidate === undefined) return;
      this.release(candidate);
    }
  }

  private inFlightFinished(key: string, entry: CacheEntry): void {
    if (this.entries.get(key) !== entry) return;
    entry.inFlight = false;
    entry.promise = null;
    this.evictNonVisible();
  }

  private key(tile: PdfTile): string {
    return `${tile.page}:${tile.level}:${tile.row}:${tile.col}`;
  }

  private releaseTiles(page: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.tile.page === page) this.release(key);
    }
  }

  private releaseFullPage(page: number): void {
    const buffer = this.fullPages.get(page);
    if (buffer !== undefined) closeBuffer(buffer);
    this.fullPages.delete(page);
  }

  private release(key: string): void {
    const entry = this.entries.get(key);
    if (entry?.buffer) closeBuffer(entry.buffer);
    this.entries.delete(key);
  }
}

function closeBuffer(buffer: TileBuffer): void {
  if ('close' in buffer) buffer.close();
}
