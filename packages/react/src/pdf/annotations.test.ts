// @vitest-environment jsdom
// Contract tests for the PDF annotation surface. `PdfAnnotationsAdapter` is a
// host contract, not a server client: an in-memory implementation must
// round-trip the fixed annotation shape, and `validatePdfAnnotation` must
// reject payloads that could not have come from a real page or client —
// non-finite coordinates, invalid page indexes, unknown kinds, and mistyped
// or null fields — without coupling to the server schema. The
// AssetsConfig/AssetSummary checks pin the optional PDF hooks hosts use to
// wire the adapter and the viewer.
import {describe, expect, it, test} from 'vitest';
import {
  memoryPdfAnnotations,
  validatePdfAnnotation,
  type PdfAnnotation,
  type PdfAnnotationGeometry,
  type PdfAnnotationKind,
  type PdfAnnotationsAdapter,
} from './annotations';
import type {PdfAssetMetadata} from './types';
import type {AssetSummary, AssetsConfig} from '../assets/types';
import {
  memoryPdfAnnotations as entryMemoryPdfAnnotations,
  validatePdfAnnotation as entryValidatePdfAnnotation,
} from '../index';
import type {
  PdfAnnotation as EntryPdfAnnotation,
  PdfAnnotationGeometry as EntryPdfAnnotationGeometry,
  PdfAnnotationKind as EntryPdfAnnotationKind,
  PdfAnnotationsAdapter as EntryPdfAnnotationsAdapter,
} from '../index';

/** Fresh create-input for one highlight on page 0; safe to mutate. */
function highlightInput() {
  return {
    assetId: 'a',
    page: 0,
    kind: 'highlight' as const,
    geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]},
    quote: 'hello',
    style: {},
    authorId: 'u',
  };
}

/** Representative finite geometry for each declared annotation kind. */
const geometryForKind: Record<PdfAnnotationKind, PdfAnnotationGeometry> = {
  highlight: {quads: [{x: 10, y: 20, w: 100, h: 12}]},
  underline: {quads: [{x: 10, y: 20, w: 100, h: 2}]},
  strikeout: {quads: [{x: 10, y: 24, w: 100, h: 2}]},
  pin: {rect: {x: 10, y: 20, w: 0, h: 0}},
  rect: {rect: {x: 10, y: 20, w: 100, h: 50}},
  ink: {points: [{x: 0, y: 0}, {x: 5, y: 5, pressure: 0.5}]},
};

test('an in-memory adapter round-trips a highlight', async () => {
  const adapter = memoryPdfAnnotations();
  const created = await adapter.create({assetId: 'a', page: 0, kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]}, quote: 'hello',
    style: {}, authorId: 'u'});
  expect((await adapter.list('a'))[0].id).toBe(created.id);
});

describe('validatePdfAnnotation', () => {
  it('accepts finite geometry on page 0 for every annotation kind', () => {
    for (const kind of Object.keys(geometryForKind) as PdfAnnotationKind[]) {
      expect(() =>
        validatePdfAnnotation({
          ...highlightInput(),
          kind,
          geometry: geometryForKind[kind],
        }),
      ).not.toThrow();
    }
  });

  it('rejects non-finite quad coordinates', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: {quads: [{x: Number.NaN, y: 20, w: 100, h: 12}]},
      }),
    ).toThrow(/finite number/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: {
          quads: [
            {x: 10, y: 20, w: 100, h: 12},
            {x: 10, y: 20, w: Number.POSITIVE_INFINITY, h: 12},
          ],
        },
      }),
    ).toThrow(/finite number/);
  });

  it('rejects non-finite rect coordinates', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        kind: 'rect',
        geometry: {rect: {x: Number.NEGATIVE_INFINITY, y: 20, w: 100, h: 50}},
      }),
    ).toThrow(/finite number/);
  });

  it('rejects non-finite point coordinates', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        kind: 'ink',
        geometry: {points: [{x: 0, y: Number.NaN}]},
      }),
    ).toThrow(/finite number/);
  });

  it('rejects non-finite pen pressure in isolation', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        kind: 'ink',
        geometry: {points: [{x: 0, y: 0, pressure: Number.NaN}]},
      }),
    ).toThrow(/pressure/);
  });

  it('rejects negative, fractional, and non-numeric page indexes', () => {
    expect(() =>
      validatePdfAnnotation({...highlightInput(), page: -1}),
    ).toThrow(/page/);
    expect(() =>
      validatePdfAnnotation({...highlightInput(), page: 1.5}),
    ).toThrow(/page/);
    expect(() =>
      validatePdfAnnotation({...highlightInput(), page: Number.NaN}),
    ).toThrow(/page/);
  });

  it('rejects kinds outside the whitelist', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        kind: 'wat' as PdfAnnotationKind,
      }),
    ).toThrow(/kind/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        kind: 7 as unknown as PdfAnnotationKind,
      }),
    ).toThrow(/kind/);
  });

  it('rejects non-string assetId, authorId, and quote', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        assetId: 42 as unknown as string,
      }),
    ).toThrow(/assetId/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        authorId: null as unknown as string,
      }),
    ).toThrow(/authorId/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        quote: {text: 'hi'} as unknown as string,
      }),
    ).toThrow(/quote/);
  });

  it('rejects style that is not a plain object', () => {
    for (const style of ['red', null, ['color'], 42, undefined]) {
      expect(() =>
        validatePdfAnnotation({
          ...highlightInput(),
          style: style as unknown as Record<string, unknown>,
        }),
      ).toThrow(/style must be a plain object/);
    }
  });

  it('treats null geometry components as present and rejects them', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: {quads: null as unknown as PdfAnnotationGeometry['quads']},
      }),
    ).toThrow(/geometry\.quads must be an array/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: {rect: null as unknown as PdfAnnotationGeometry['rect']},
      }),
    ).toThrow(/geometry\.rect must be a plain object/);
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: {points: null as unknown as PdfAnnotationGeometry['points']},
      }),
    ).toThrow(/geometry\.points must be an array/);
  });

  it('rejects geometry that is not a plain object', () => {
    expect(() =>
      validatePdfAnnotation({
        ...highlightInput(),
        geometry: null as unknown as PdfAnnotationGeometry,
      }),
    ).toThrow(/geometry/);
  });
});

describe('memoryPdfAnnotations', () => {
  it('stamps id and timestamps on create and lists per asset', async () => {
    const adapter: PdfAnnotationsAdapter = memoryPdfAnnotations();
    const created = await adapter.create(highlightInput());
    expect(created.id).not.toBe('');
    expect(created.createdAt).toBe(created.updatedAt);
    expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect({...created, id: 'x', createdAt: 'x', updatedAt: 'x'}).toEqual({
      ...highlightInput(),
      id: 'x',
      createdAt: 'x',
      updatedAt: 'x',
    });

    const other = await adapter.create({...highlightInput(), assetId: 'b'});
    expect((await adapter.list('a')).map((annotation) => annotation.id)).toEqual(
      [created.id],
    );
    expect((await adapter.list('b')).map((annotation) => annotation.id)).toEqual(
      [other.id],
    );
    expect(await adapter.list('missing')).toEqual([]);
  });

  it('round-trips updates and deletes', async () => {
    const adapter = memoryPdfAnnotations();
    const created = await adapter.create(highlightInput());

    const updated = await adapter.update(created.id, {
      quote: 'changed',
      style: {color: '#f6c344'},
    });
    expect(updated.id).toBe(created.id);
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.quote).toBe('changed');
    expect((await adapter.list('a'))[0].quote).toBe('changed');

    await adapter.delete(created.id);
    expect(await adapter.list('a')).toEqual([]);
    await expect(adapter.update(created.id, {quote: 'gone'})).rejects.toThrow(
      /No PDF annotation/,
    );
  });

  it('hands out copies so callers cannot mutate the store', async () => {
    const adapter = memoryPdfAnnotations();
    const created = await adapter.create(highlightInput());
    created.geometry.quads![0].x = 999;
    created.style.hint = 'boom';
    expect((await adapter.list('a'))[0].geometry.quads![0].x).toBe(10);
    expect((await adapter.list('a'))[0].style).toEqual({});

    const [listed] = await adapter.list('a');
    listed.geometry.quads![0].y = 999;
    listed.style.hint = 'boom';
    expect((await adapter.list('a'))[0].geometry.quads![0].y).toBe(20);
    expect((await adapter.list('a'))[0].style).toEqual({});
  });

  it('keeps the store isolated from patches passed to update', async () => {
    const adapter = memoryPdfAnnotations();
    const created = await adapter.create(highlightInput());
    const patch: Partial<PdfAnnotation> = {
      quote: 'patched',
      geometry: {rect: {x: 1, y: 2, w: 3, h: 4}},
    };
    const updated = await adapter.update(created.id, patch);

    patch.geometry!.rect!.x = 999;
    patch.quote = 'mutated';
    const [listed] = await adapter.list('a');
    expect(listed.quote).toBe('patched');
    expect(listed.geometry.rect).toEqual({x: 1, y: 2, w: 3, h: 4});

    updated.style.hint = 'boom';
    expect((await adapter.list('a'))[0].style).toEqual({});
  });

  it('seeds initial annotations for read-only rendering', async () => {
    const seeded: PdfAnnotation = {
      id: 'seed-1',
      assetId: 'a',
      page: 3,
      kind: 'rect',
      geometry: {rect: {x: 1, y: 2, w: 3, h: 4}},
      quote: '',
      style: {color: '#f00'},
      authorId: 'host',
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };
    const adapter = memoryPdfAnnotations([seeded]);
    const [listed] = await adapter.list('a');
    expect(listed).toEqual(seeded);
    expect(listed).not.toBe(seeded);
    listed.geometry.rect!.w = 999;
    expect((await adapter.list('a'))[0].geometry.rect!.w).toBe(3);
  });

  it('rejects invalid geometry at the adapter boundary', async () => {
    const adapter = memoryPdfAnnotations();
    await expect(
      adapter.create({
        ...highlightInput(),
        geometry: {quads: [{x: Number.NaN, y: 0, w: 1, h: 1}]},
      }),
    ).rejects.toThrow(/finite number/);

    const created = await adapter.create(highlightInput());
    await expect(adapter.update(created.id, {page: -1})).rejects.toThrow(
      /page/,
    );
  });

  it('rejects null geometry components before they can corrupt the store', async () => {
    const adapter = memoryPdfAnnotations();
    await expect(
      adapter.create({
        ...highlightInput(),
        geometry: {quads: null as unknown as PdfAnnotationGeometry['quads']},
      }),
    ).rejects.toThrow(/geometry\.quads must be an array/);
    await expect(
      adapter.create({
        ...highlightInput(),
        geometry: {rect: null as unknown as PdfAnnotationGeometry['rect']},
      }),
    ).rejects.toThrow(/geometry\.rect must be a plain object/);
  });

  it('notifies subscribers and honors unsubscribe and abort', async () => {
    const adapter = memoryPdfAnnotations();
    const events: Array<{annotationId: string; kind: string}> = [];
    const unsubscribe = adapter.subscribe!('a', (event) => {
      events.push(event);
    });

    const created = await adapter.create(highlightInput());
    await adapter.update(created.id, {quote: 'changed'});
    await adapter.delete(created.id);
    expect(events).toEqual([
      {annotationId: created.id, kind: 'create'},
      {annotationId: created.id, kind: 'update'},
      {annotationId: created.id, kind: 'delete'},
    ]);

    unsubscribe();
    const createdAgain = await adapter.create(highlightInput());
    expect(events).toHaveLength(3);

    const controller = new AbortController();
    const abortedEvents: Array<{annotationId: string; kind: string}> = [];
    adapter.subscribe!(
      'a',
      (event) => {
        abortedEvents.push(event);
      },
      controller.signal,
    );
    controller.abort();
    await adapter.delete(createdAgain.id);
    expect(abortedEvents).toEqual([]);
  });

  it('never registers a listener whose signal is already aborted', async () => {
    const adapter = memoryPdfAnnotations();
    const controller = new AbortController();
    controller.abort();
    const events: Array<{annotationId: string; kind: string}> = [];
    const unsubscribe = adapter.subscribe!(
      'a',
      (event) => {
        events.push(event);
      },
      controller.signal,
    );

    await adapter.create(highlightInput());
    expect(events).toEqual([]);
    expect(() => unsubscribe()).not.toThrow();
  });
});

describe('AssetsConfig.pdf and AssetSummary PDF metadata', () => {
  const pdfMetadata: PdfAssetMetadata = {
    pageCount: 12,
    mediaBox: {x: 0, y: 0, w: 612, h: 792},
    cropBox: {x: 0, y: 0, w: 612, h: 792},
    rotation: 0,
    userUnit: 1,
  };

  it('accepts the optional pdf hooks and paged summary fields', async () => {
    const summary: AssetSummary = {
      id: 'asset-pdf-1',
      mimeType: 'application/pdf',
      byteSize: 4096,
      width: 612,
      height: 792,
      sha256: '0'.repeat(64),
      pageCount: 12,
      pdfMetadata,
    };
    const assets: AssetsConfig = {
      upload: async () => summary,
      fetch: async () => new Blob(['pdf'], {type: 'application/pdf'}),
      pdf: {
        metadata: async () => pdfMetadata,
        loadBytes: async () => new ArrayBuffer(8),
        loadThumbnail: async () => new Blob(['thumb'], {type: 'image/jpeg'}),
      },
    };

    expect(await assets.pdf?.metadata?.('asset-pdf-1')).toEqual(pdfMetadata);
    expect(summary.pdfMetadata?.pageCount).toBe(12);
  });

  it('keeps every pdf hook optional', () => {
    const assets: AssetsConfig = {fetch: async () => new Blob(), upload: async () => ({
      id: 'asset-1',
      mimeType: 'image/png',
      byteSize: 1,
      width: null,
      height: null,
      sha256: '00',
    })};
    expect(assets.pdf).toBeUndefined();
    const partial: AssetsConfig['pdf'] = {loadThumbnail: async () => new Blob()};
    expect(typeof partial.loadThumbnail).toBe('function');
  });
});

describe('package entry surface', () => {
  it('exposes the annotation adapter contracts through the entry', async () => {
    expect(entryMemoryPdfAnnotations).toBe(memoryPdfAnnotations);
    expect(entryValidatePdfAnnotation).toBe(validatePdfAnnotation);

    const adapter: EntryPdfAnnotationsAdapter = entryMemoryPdfAnnotations();
    const annotation: EntryPdfAnnotation = await adapter.create(
      highlightInput(),
    );
    const geometry: EntryPdfAnnotationGeometry = annotation.geometry;
    const kind: EntryPdfAnnotationKind = annotation.kind;
    expect(geometry.quads).toEqual([{x: 10, y: 20, w: 100, h: 12}]);
    expect(kind).toBe('highlight');
  });
});
