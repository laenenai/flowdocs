import {describe, expect, it} from 'vitest';

import type {PdfAnnotation} from '../pdf-annotations.js';
import {validateAnnotationsFile} from './annotations.js';
import {buildFlowdoc} from './build.js';
import {makeBuildInput} from './build.test-helpers.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {planImport} from './plan.js';
import {makeParsedFlowdoc, PLAN_ASSET_ID} from './plan.test-helpers.js';
import type {FlowdocAnnotationsFile} from './types.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const ASSET_ID = PLAN_ASSET_ID;

function validAnnotation(): PdfAnnotation {
  return {
    id: 'annotation-1',
    assetId: ASSET_ID,
    page: 0,
    kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 80, h: 12}]},
    quote: 'selected text',
    style: {color: '#ffff00'},
    authorId: 'author-1',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };
}

function validFile(): FlowdocAnnotationsFile {
  return {version: 1, annotations: [validAnnotation()]};
}

function validate(input: unknown): FlowdocAnnotationsFile {
  return validateAnnotationsFile(input, {
    assets: new Map([[ASSET_ID, {mimeType: 'application/pdf', pageCount: 2}]]),
    limits,
  });
}

function expectInvalidAnnotations(input: unknown): void {
  let thrown: unknown;
  try {
    validate(input);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(FlowdocError);
  expect(thrown).toMatchObject({status: 422, code: 'InvalidAnnotations'});
}

describe('annotations.json hardening', () => {
  it.each(['root', 'annotation', 'geometry'] as const)(
    'rejects an unknown %s key',
    (location) => {
      const file = validFile() as unknown as Record<string, unknown>;
      if (location === 'root') {
        file.unexpected = true;
      } else if (location === 'annotation') {
        (file.annotations as Array<Record<string, unknown>>)[0]!.unexpected = true;
      } else {
        const annotation = (file.annotations as Array<Record<string, unknown>>)[0]!;
        (annotation.geometry as Record<string, unknown>).unexpected = true;
      }
      expectInvalidAnnotations(file);
    },
  );

  it('rejects a prototype-related key nested inside style', () => {
    const file = validFile();
    file.annotations[0]!.style = JSON.parse(
      '{"safe":[{"__proto__":{"polluted":true}}]}',
    ) as Record<string, unknown>;
    expectInvalidAnnotations(file);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it.each([
    'non-finite geometry',
    'excess quads',
    'non-object style',
    'non-finite style number',
    'non-JSON style value',
  ] as const)('rejects %s', (caseName) => {
    const file = validFile();
    const annotation = file.annotations[0]!;
    if (caseName === 'non-finite geometry') {
      annotation.geometry.quads![0]!.w = Number.NaN;
    } else if (caseName === 'excess quads') {
      annotation.geometry = {
        quads: Array.from({length: 257}, () => ({x: 1, y: 2, w: 3, h: 4})),
      };
    } else if (caseName === 'non-object style') {
      annotation.style = null as unknown as Record<string, unknown>;
    } else if (caseName === 'non-finite style number') {
      annotation.style = {weight: Number.POSITIVE_INFINITY};
    } else {
      annotation.style = {optional: undefined};
    }
    expectInvalidAnnotations(file);
  });

  it('accepts CRLF, LF, and tab in an annotation quote', () => {
    const file = validFile();
    const quote = 'first line\r\nsecond line\nthird\tcolumn';
    file.annotations[0]!.quote = quote;
    expect(validate(file).annotations[0]!.quote).toBe(quote);
  });

  it('still rejects other control characters in an annotation quote', () => {
    const file = validFile();
    file.annotations[0]!.quote = 'unsafe\u0001quote';
    expectInvalidAnnotations(file);
  });
});

describe('content-profile annotation rejection', () => {
  it('rejects non-empty builder annotations and keeps ordinary/empty content builds working', async () => {
    await expect(buildFlowdoc({
      ...makeBuildInput({profile: 'content'}),
      annotations: validFile(),
    })).rejects.toMatchObject({
      status: 422,
      code: 'InvalidAnnotations',
      message: 'the content profile cannot include annotations',
    });

    const ordinary = await buildFlowdoc(makeBuildInput({profile: 'content'}));
    const empty = await buildFlowdoc({
      ...makeBuildInput({profile: 'content'}),
      annotations: {version: 1, annotations: []},
    });
    for (const built of [ordinary, empty]) {
      expect(built.manifest.annotations).toEqual({
        included: false,
        file: null,
        count: 0,
      });
    }
  });

  it('rejects non-empty planner annotations while allowing an empty content annotation file', () => {
    const parsed = makeParsedFlowdoc({profile: 'content'});
    parsed.annotations = validFile();
    let thrown: unknown;
    try {
      planImport(parsed, {title: 'Imported'});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(FlowdocError);
    expect(thrown).toMatchObject({
      status: 422,
      code: 'InvalidAnnotations',
      message: 'the content profile cannot include annotations',
    });

    parsed.annotations = {version: 1, annotations: []};
    expect(planImport(parsed, {title: 'Imported'}).annotations).toBeNull();
  });
});
