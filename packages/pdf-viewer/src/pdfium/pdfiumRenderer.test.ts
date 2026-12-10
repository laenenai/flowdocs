// @vitest-environment jsdom
// Adapter tests for the lazy PDFium renderer. The engine is the
// `pdfium-wasm` workspace package, whose facade surface is snake_case
// (`open_document`, `page_count`, `page_info`, `render_tile`, `text_page`);
// real WASM rendering belongs to that package's own suite, so the mapping
// tests inject a fake `loadModule` and prove the adapter's translation:
// snake_case records to the camelCase contract, RGBA tile bytes to an
// `ImageData` shaped by the facade's device-pixel geometry (including the
// 90°/270° axis swap), and `close()` releasing the facade document exactly
// once.
//
// Laziness has its own durable guard below: the engine *specifier* is mocked
// (`vi.mock('pdfium-wasm')`), and the real adapter module — imported
// unmocked above — must load nothing at import or construction and exactly
// one module on the first `open()`. Mocking the specifier instead of the
// adapter keeps the guard working after `packages/pdfium-wasm` lands: a
// top-level engine import added to pdfiumRenderer.ts trips the import-time
// assertion whether or not the package resolves — a hole `lazy.test.ts`
// cannot see because it must mock the adapter module itself.
//
// jsdom ships no `ImageData` (that needs the native canvas package), so the
// suite stubs the standard constructor — a browser API seam, like the fetch
// stub in lazy.test.ts — and never mocks the adapter under test.
import {afterAll, beforeAll, expect, test, vi} from 'vitest';
import {
  createPdfiumRenderer,
  PDFIUM_MODULE_ID,
  type PdfiumDocument,
  type PdfiumModule,
} from './pdfiumRenderer';
import {
  createPdfiumRenderer as entryCreatePdfiumRenderer,
  PDFIUM_MODULE_ID as entryPdfiumModuleId,
} from '../core';
import type {PdfRect} from '../types';

/**
 * The mocked `pdfium-wasm` facade for the default-loader laziness guard:
 * records every engine load (`loads`, one per factory run) and every
 * document release (`frees`). `vi.hoisted` because the `vi.mock` factory is
 * hoisted above every other binding in the file.
 */
const mockedEngine = vi.hoisted(() => {
  const state = {loads: 0, frees: 0};
  const facadeDocument = {
    page_count: () => 2,
    page_info: () => ({
      width_pt: 612,
      height_pt: 792,
      rotation: 0,
      media_box: {x: 0, y: 0, w: 612, h: 792},
      crop_box: {x: 0, y: 0, w: 612, h: 792},
      user_unit: 1,
    }),
    render_tile: () => new Uint8Array(4),
    text_page: () => [],
    free: () => {
      state.frees++;
    },
  };
  return {
    state,
    module: {
      open_document: (bytes: Uint8Array) => {
        if (bytes.length === 0) {
          throw new Error('OpenFailed: the PDF data is empty');
        }
        return facadeDocument;
      },
    },
  };
});

vi.mock('pdfium-wasm', () => {
  // The load ledger for the whole file: the factory runs exactly once per
  // first import of the specifier in this process.
  mockedEngine.state.loads++;
  return mockedEngine.module;
});

/**
 * Stand-in for the standard constructor: rejects mismatched data like the
 * real `ImageData` and records what the adapter built.
 */
class StubImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    if (width <= 0 || height <= 0) {
      throw new Error('ImageData width and height must be positive');
    }
    if (data.length !== width * height * 4) {
      throw new Error('ImageData data does not match the width and height');
    }
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

beforeAll(() => {
  vi.stubGlobal('ImageData', StubImageData);
});

afterAll(() => {
  vi.unstubAllGlobals();
});

/** Deterministic RGBA pattern: pixel p is (p, p + 1, p + 2, 255). */
function tileBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) {
    bytes[4 * pixel] = pixel;
    bytes[4 * pixel + 1] = pixel + 1;
    bytes[4 * pixel + 2] = pixel + 2;
    bytes[4 * pixel + 3] = 255;
  }
  return bytes;
}

/**
 * Device-pixel tile size the facade produces for a clip, mirroring the
 * engine's documented geometry (`packages/pdfium-wasm` deviceClipBounds):
 * clip edges are rounded to device pixels, and quarter turns swap the axes.
 */
function facadeTileSize(
  clip: PdfRect,
  scale: number,
  rotation: number,
): {width: number; height: number} {
  const left = Math.round(clip.x * scale);
  const right = Math.round((clip.x + clip.w) * scale);
  const bottom = Math.round(clip.y * scale);
  const top = Math.round((clip.y + clip.h) * scale);
  const quarter = ((rotation % 360) + 360) % 360;
  const swaps = quarter === 90 || quarter === 270;
  const width = right - left;
  const height = top - bottom;
  return swaps ? {width: height, height: width} : {width, height};
}

/**
 * Fake `pdfium-wasm` facade. `calls` records the exact surface the adapter
 * touched (`open:<bytes>`, `render:<w>x<h>`, `free`) and `tiles` keeps the
 * buffers `render_tile` returned, so tests can prove the adapter copies
 * rather than aliasing engine memory.
 */
function makeFakePdfiumModule(
  options: {corruptTileBytes?: boolean} = {},
): {module: PdfiumModule; calls: string[]; tiles: Uint8Array[]} {
  const calls: string[] = [];
  const tiles: Uint8Array[] = [];

  const facadeDocument: PdfiumDocument = {
    page_count: () => 2,
    page_info: () => ({
      width_pt: 612,
      height_pt: 792,
      rotation: 90,
      media_box: {x: 0, y: 0, w: 612, h: 792},
      crop_box: {x: 0, y: 0, w: 612, h: 792},
      user_unit: 1,
    }),
    render_tile: (_page, clip, scale, rotation) => {
      if (rotation % 90 !== 0) {
        throw new Error('RenderFailed: rotation must be a multiple of 90 degrees');
      }
      const size = facadeTileSize(clip, scale, rotation);
      if (size.width <= 0 || size.height <= 0) {
        throw new Error('RenderFailed: the rendered tile dimensions are invalid');
      }
      const bytes = options.corruptTileBytes
        ? tileBytes(1, 1)
        : tileBytes(size.width, size.height);
      tiles.push(bytes);
      calls.push(`render:${size.width}x${size.height}`);
      return bytes;
    },
    text_page: () => [
      {unicode: 65, x: 1, y: 2, w: 6, h: 12, size: 12, dir: 0},
      {unicode: 20013, x: 7, y: 2, w: 12, h: 12, size: 12, dir: 0},
    ],
    free: () => {
      calls.push('free');
    },
  };

  const module: PdfiumModule = {
    open_document: (bytes) => {
      if (bytes.length === 0) {
        throw new Error('OpenFailed: the PDF data is empty');
      }
      calls.push(`open:${bytes.length}`);
      return facadeDocument;
    },
  };

  return {module, calls, tiles};
}

/** The brief's fake facade fixture. */
const fakeModule = makeFakePdfiumModule().module;

/** Narrows a rendered tile to the stubbed ImageData for assertions. */
function asImageData(rendered: ImageBitmap | ImageData): StubImageData {
  expect(rendered).toBeInstanceOf(StubImageData);
  return rendered as unknown as StubImageData;
}

test('maps the wasm facade to the renderer contract', async () => {
  const renderer = createPdfiumRenderer({loadModule: async () => fakeModule});
  const handle = await renderer.open(new Uint8Array([1]));
  expect(handle.pageCount()).toBe(2);
  expect(await handle.pageInfo(0)).toMatchObject({widthPt: 612});
  await handle.close();
});

test('maps page_info records to the full contract shape', async () => {
  const fake = makeFakePdfiumModule();
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});
  const handle = await renderer.open(new Uint8Array([1]));

  expect(await handle.pageInfo(0)).toEqual({
    widthPt: 612,
    heightPt: 792,
    rotation: 90,
    mediaBox: {x: 0, y: 0, w: 612, h: 792},
    cropBox: {x: 0, y: 0, w: 612, h: 792},
    userUnit: 1,
  });
  await handle.close();
});

test('maps render_tile RGBA bytes to an ImageData with the facade tile geometry', async () => {
  const fake = makeFakePdfiumModule();
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});
  const handle = await renderer.open(new Uint8Array([1]));

  // A quarter turn swaps the axes: a 2x1pt clip at scale 1 is a 1x2px tile.
  const rotated = asImageData(
    await handle.renderTile(0, {x: 0, y: 0, w: 2, h: 1}, 1, 90),
  );
  expect(rotated.width).toBe(1);
  expect(rotated.height).toBe(2);
  expect(rotated.data).toEqual(new Uint8ClampedArray(tileBytes(1, 2)));

  // Without rotation, offsets round to device pixels: clip {1,2,2x1}pt at
  // scale 2 is a 4x2px tile.
  const plain = asImageData(
    await handle.renderTile(0, {x: 1, y: 2, w: 2, h: 1}, 2, 0),
  );
  expect(plain.width).toBe(4);
  expect(plain.height).toBe(2);
  expect(plain.data).toEqual(new Uint8ClampedArray(tileBytes(4, 2)));

  // The tile must be a copy, never a view of the engine's buffer.
  const returned = fake.tiles[fake.tiles.length - 1];
  expect(plain.data.buffer).not.toBe(returned.buffer);
  await handle.close();
});

test('maps text_page records to contract text characters', async () => {
  const fake = makeFakePdfiumModule();
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});
  const handle = await renderer.open(new Uint8Array([1]));

  expect(await handle.textPage(0)).toEqual([
    {unicode: 65, x: 1, y: 2, w: 6, h: 12, size: 12, dir: 0},
    {unicode: 20013, x: 7, y: 2, w: 12, h: 12, size: 12, dir: 0},
  ]);
  await handle.close();
});

test('releases the facade document exactly once on close', async () => {
  const fake = makeFakePdfiumModule();
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});
  const handle = await renderer.open(new Uint8Array([1]));

  handle.close();
  // A second close must not double-release the engine document.
  handle.close();
  expect(fake.calls.filter((call) => call === 'free')).toHaveLength(1);

  // Use after close fails in JavaScript instead of touching freed WASM.
  expect(() => handle.pageCount()).toThrow(/closed/);
  await expect(handle.pageInfo(0)).rejects.toThrow(/closed/);
  await expect(
    handle.renderTile(0, {x: 0, y: 0, w: 1, h: 1}, 1, 0),
  ).rejects.toThrow(/closed/);
  await expect(handle.textPage(0)).rejects.toThrow(/closed/);
});

test('loads the engine lazily, once, only when a document opens', async () => {
  const fake = makeFakePdfiumModule();
  const loadModule = vi.fn(async () => fake.module);
  const renderer = createPdfiumRenderer({loadModule});

  // Creating the renderer must not load the engine.
  expect(loadModule).not.toHaveBeenCalled();

  // Two opens (one Uint8Array, one ArrayBuffer) share one module load.
  const first = await renderer.open(new Uint8Array([1]));
  const second = await renderer.open(new ArrayBuffer(2));
  expect(loadModule).toHaveBeenCalledTimes(1);

  await first.close();
  await second.close();
  expect(fake.calls).toEqual(['open:1', 'open:2', 'free', 'free']);
});

test('constructing the default renderer does not load the engine', () => {
  expect(() => createPdfiumRenderer()).not.toThrow();
  expect(PDFIUM_MODULE_ID).toBe('pdfium-wasm');
});

test('loads no engine at import or construction, exactly one on first open', async () => {
  // Importing the adapter (and the entry re-export) at the top of this file
  // must not have touched the engine — neither before nor after the
  // `pdfium-wasm` package exists.
  expect(mockedEngine.state.loads).toBe(0);

  // Constructing the default renderer must not touch it either.
  const renderer = createPdfiumRenderer();
  expect(mockedEngine.state.loads).toBe(0);

  // The first open loads the engine module exactly once and serves the
  // document through it.
  const first = await renderer.open(new Uint8Array([1]));
  expect(mockedEngine.state.loads).toBe(1);
  expect(first.pageCount()).toBe(2);

  // A second open reuses the memoized module load.
  const second = await renderer.open(new Uint8Array([2]));
  expect(mockedEngine.state.loads).toBe(1);

  first.close();
  second.close();
  expect(mockedEngine.state.frees).toBe(2);
});

test('retries the engine load after a failure', async () => {
  const fake = makeFakePdfiumModule();
  const loadModule = vi
    .fn(async () => fake.module)
    .mockRejectedValueOnce(new Error('the engine download failed'));
  const renderer = createPdfiumRenderer({loadModule});

  await expect(renderer.open(new Uint8Array([1]))).rejects.toThrow(
    'the engine download failed',
  );
  // The failed load must not poison the renderer: the next open retries.
  const handle = await renderer.open(new Uint8Array([1]));
  expect(handle.pageCount()).toBe(2);
  handle.close();
  expect(loadModule).toHaveBeenCalledTimes(2);
});

test('propagates facade failures as rejections', async () => {
  const fake = makeFakePdfiumModule();
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});

  // The facade rejects empty input with its stable code.
  await expect(renderer.open(new Uint8Array(0))).rejects.toThrow(
    'OpenFailed: the PDF data is empty',
  );

  const handle = await renderer.open(new Uint8Array([1]));
  await expect(
    handle.renderTile(0, {x: 0, y: 0, w: 1, h: 1}, 1, 45),
  ).rejects.toThrow('RenderFailed');
  await handle.close();
});

test('rejects tile bytes that do not match the tile geometry', async () => {
  const fake = makeFakePdfiumModule({corruptTileBytes: true});
  const renderer = createPdfiumRenderer({loadModule: async () => fake.module});
  const handle = await renderer.open(new Uint8Array([1]));

  // The fake returns a 1x1 buffer for a 1x2px tile; the adapter must
  // surface the mismatch instead of building a misshapen image.
  await expect(
    handle.renderTile(0, {x: 0, y: 0, w: 2, h: 1}, 1, 90),
  ).rejects.toThrow(/tile bytes/);
  await handle.close();
});

test('re-exports the adapter and engine id from the package entry', () => {
  expect(entryCreatePdfiumRenderer).toBe(createPdfiumRenderer);
  expect(entryPdfiumModuleId).toBe(PDFIUM_MODULE_ID);
});
