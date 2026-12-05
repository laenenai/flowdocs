import {describe, expect, it} from 'vitest';
import {remapHistory, validateHistoryFile} from './history.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {makeHistory, makeVersion} from './history.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

it('accepts contiguous chronological versions', () => {
  const file = validateHistoryFile(makeHistory(), {limits});
  expect(file.versions.map((v) => v.index)).toEqual([0, 1]);
});

it('rejects gaps, wrong order, and invalid timestamps', () => {
  expect(() => validateHistoryFile({versions: [{...makeHistory().versions[0], index: 1}]}, {limits})).toThrow(/index/i);
  expect(() => validateHistoryFile({versions: [makeHistory().versions[1], makeHistory().versions[0]]}, {limits})).toThrow(/order/i);
  expect(() => validateHistoryFile({versions: [{...makeHistory().versions[0], createdAt: 'x'}]}, {limits})).toThrow(/timestamp/i);
});

it('remaps marks and assets in every version', () => {
  const assetId = '33333333-3333-4333-8333-333333333333';
  const result = remapHistory(makeHistory({assetId, markId: 'c-1'}), {
    assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
    threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
  });
  expect(JSON.stringify(result.file)).toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  expect(JSON.stringify(result.file)).toContain('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
});

it('accepts a D4-truncated history file and preserves the flag through remap', () => {
  const truncated = {...makeHistory(), historyTruncated: true};
  const file = validateHistoryFile(truncated, {limits});
  expect(file.historyTruncated).toBe(true);
  const remapped = remapHistory(file, {assetIds: new Map(), threadIds: new Map()});
  expect(remapped.file.historyTruncated).toBe(true);
  expect(remapped.warnings).toContain('history truncated at export; older versions absent');
});

describe('history file validation rules', () => {
  const expectInvalidHistory = (
    input: unknown,
    pattern: RegExp,
    overrides: Partial<Parameters<typeof validateHistoryFile>[1]> = {},
  ) => {
    try {
      validateHistoryFile(input, {limits, ...overrides});
      expect.unreachable('expected validateHistoryFile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(FlowdocError);
      expect((error as FlowdocError).code).toBe('InvalidHistory');
      expect((error as Error).message).toMatch(pattern);
    }
  };

  it('rejects non-object roots, non-array versions, and unknown keys at every level', () => {
    for (const input of [null, 'x', 42, []]) {
      expect(() => validateHistoryFile(input, {limits})).toThrow(FlowdocError);
    }
    expectInvalidHistory({versions: {}}, /array/i);
    expectInvalidHistory({...makeHistory(), extra: 1}, /unknown/i);
    expectInvalidHistory({versions: [{...makeVersion(0), extra: 1}]}, /unknown/i);
    const actor = {id: 'user_123', name: 'Ada Lovelace'};
    expectInvalidHistory(
      {versions: [{...makeVersion(0), actor: {...actor, extra: 1}}]},
      /unknown/i,
    );
    expectInvalidHistory(
      {versions: [{...makeVersion(0), actors: [{...actor, extra: 1}]}]},
      /unknown/i,
    );
    expectInvalidHistory({}, /versions/);
  });

  it('requires historyTruncated to be a boolean and defaults it to false', () => {
    expectInvalidHistory({...makeHistory(), historyTruncated: 'yes'}, /historyTruncated|boolean/i);
    expectInvalidHistory({...makeHistory(), historyTruncated: 1}, /historyTruncated|boolean/i);
    expect(validateHistoryFile(makeHistory(), {limits}).historyTruncated).toBe(false);
  });

  it('rejects duplicate sourceVersionId values', () => {
    expectInvalidHistory(
      {versions: [makeVersion(0), makeVersion(1, {sourceVersionId: 41})]},
      /duplicate/i,
    );
  });

  it('rejects index gaps, negative indexes, and non-integer indexes', () => {
    expectInvalidHistory({versions: [makeVersion(0), makeVersion(2)]}, /index/i);
    expectInvalidHistory({versions: [makeVersion(0, {index: -1})]}, /index/i);
    expectInvalidHistory({versions: [makeVersion(0, {index: 1.5})]}, /index/i);
  });

  it('rejects a version count over the limit', () => {
    const versions = Array.from({length: 201}, (_, index) => makeVersion(index));
    expectInvalidHistory({versions}, /versions/i, {
      limits: {...limits, maxHistoryVersions: 200},
    });
    expect(() =>
      validateHistoryFile({versions: versions.slice(0, 200)}, {limits}),
    ).not.toThrow();
  });

  it('accepts equal createdAt values and enforces chronological order', () => {
    expect(() =>
      validateHistoryFile(
        {versions: [makeVersion(0), makeVersion(1, {createdAt: '2026-12-05T00:00:00.000Z'})]},
        {limits},
      ),
    ).not.toThrow();
    expectInvalidHistory(
      {versions: [makeVersion(0), makeVersion(1, {createdAt: '2026-12-04T00:00:00.000Z'})]},
      /order/i,
    );
  });

  it('validates sourceVersionId, actor, summary, and actors limits', () => {
    expectInvalidHistory({versions: [makeVersion(0, {sourceVersionId: 0})]}, /sourceVersionId/i);
    expectInvalidHistory({versions: [makeVersion(0, {sourceVersionId: 1.5})]}, /sourceVersionId/i);
    expectInvalidHistory(
      {versions: [makeVersion(0, {actor: {id: 'u'.repeat(201), name: 'n'}})]},
      /200/,
    );
    expectInvalidHistory(
      {versions: [makeVersion(0, {actor: {id: 'u', name: 'n'.repeat(81)}})]},
      /80/,
    );
    expectInvalidHistory(
      {versions: [makeVersion(0, {actor: {id: 'u', name: 'n', color: 'red'}})]},
      /color/i,
    );
    expectInvalidHistory({versions: [makeVersion(0, {summary: 's'.repeat(2_001)})]}, /2,?000/);
    expectInvalidHistory(
      {
        versions: [
          makeVersion(0, {actors: Array.from({length: 1_001}, () => ({id: 'u', name: 'n'}))}),
        ],
      },
      /1,?000|actors/i,
    );
  });

  it('validates each version document with import-mode document rules', () => {
    expect(() =>
      validateHistoryFile(
        {
          versions: [
            makeVersion(0, {
              document: {
                root: {type: 'root', children: [{type: 'sealed-block', version: 1}]},
              } as never,
            }),
          ],
        },
        {limits},
      ),
    ).toThrow(/sealed-block/);
  });

  it('rejects prototype-related keys anywhere in the file before other validation', () => {
    const document = JSON.parse('{"root":{"__proto__":{"x":1},"type":"root","children":[]}}');
    expectInvalidHistory({versions: [makeVersion(0, {document})]}, /prototype/i);
    // The preflight runs even when the version count also violates its limit.
    const versions = Array.from({length: 201}, (_, index) => makeVersion(index));
    versions[200] = {
      ...versions[200],
      actor: JSON.parse('{"id":"user_123","name":"Ada","prototype":1}'),
    };
    expect(() => validateHistoryFile({versions}, {limits})).toThrow(/prototype/i);
  });

  it('preserves unknown node $ state in version documents as in Task 4', () => {
    const document = {
      root: {
        type: 'root',
        version: 1,
        direction: null,
        format: '',
        indent: 0,
        children: [
          {
            type: 'paragraph',
            version: 1,
            direction: null,
            format: '',
            indent: 0,
            textFormat: 0,
            textStyle: '',
            $: {future: 'x'},
            children: [
              {
                type: 'text',
                version: 1,
                detail: 0,
                format: 0,
                mode: 'normal',
                style: '',
                text: 'Hi',
              },
            ],
          },
        ],
      },
    } as never;
    const file = validateHistoryFile({versions: [makeVersion(0, {document})]}, {limits});
    const rootChildren = (file.versions[0].document.root as unknown as Record<string, unknown>)
      .children as Array<Record<string, unknown>>;
    expect(rootChildren[0].$).toEqual({future: 'x'});
  });

  it('does not mutate the input while validating', () => {
    const input = makeHistory();
    const before = JSON.stringify(input);
    validateHistoryFile(input, {limits});
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('history validation warning collection', () => {
  const makeText = (style = '') => ({
    type: 'text',
    version: 1,
    detail: 0,
    format: 0,
    mode: 'normal',
    style,
    text: 'Hi',
  });

  const makeDocumentWithState = (state?: Record<string, unknown>, style = '') =>
    ({
      root: {
        type: 'root',
        version: 1,
        direction: null,
        format: '',
        indent: 0,
        children: [
          {
            type: 'paragraph',
            version: 1,
            direction: null,
            format: '',
            indent: 0,
            textFormat: 0,
            textStyle: '',
            ...(state === undefined ? {} : {$: state}),
            children: [makeText(style)],
          },
        ],
      },
    }) as never;

  it('forwards unknown node $ state warnings from version documents to the collector', () => {
    const warnings: string[] = [];
    const file = validateHistoryFile(
      {
        versions: [
          makeVersion(0, {document: makeDocumentWithState({future: 'x'})}),
          makeVersion(1, {document: makeDocumentWithState({legacy: 'y'})}),
        ],
      },
      {limits, onWarning: (warning) => warnings.push(warning)},
    );
    expect(warnings).toEqual([
      "unknown node state 'future' preserved at root.children[0]",
      "unknown node state 'legacy' preserved at root.children[0]",
    ]);
    expect(file.versions).toHaveLength(2);
  });

  it('forwards dropped-CSS warnings from version documents to the collector', () => {
    const warnings: string[] = [];
    const file = validateHistoryFile(
      {versions: [makeVersion(0, {document: makeDocumentWithState({future: 'x'}, 'color: red; position: fixed')})]},
      {limits, onWarning: (warning) => warnings.push(warning)},
    );
    expect(warnings).toContain(
      'invalid CSS declaration dropped in root.children[0].children[0].style',
    );
    expect(warnings).toContain("unknown node state 'future' preserved at root.children[0]");
    const paragraph = (file.versions[0].document.root as unknown as Record<string, unknown>)
      .children as Array<Record<string, unknown>>;
    expect((paragraph[0].children as Array<Record<string, unknown>>)[0].style).toBe('color: red');
  });

  it('validates warning-bearing version documents without a collector', () => {
    const document = makeDocumentWithState({future: 'x'}, 'color: red; position: fixed');
    const file = validateHistoryFile({versions: [makeVersion(0, {document})]}, {limits});
    expect(file.versions).toHaveLength(1);
    expect(file.historyTruncated).toBe(false);
  });

  it('does not change what remapHistory reports', () => {
    // Remap warnings stay remap-specific; validation warnings are not
    // duplicated into the remap result.
    const input = validateHistoryFile(
      {
        versions: [
          makeVersion(0, {document: makeDocumentWithState({future: 'x'}, 'color: red; position: fixed')}),
        ],
      },
      {limits, onWarning: () => {}},
    );
    const {warnings} = remapHistory(input, {assetIds: new Map(), threadIds: new Map()});
    expect(warnings).toEqual([]);
  });
});

describe('history remapping rules', () => {
  it('preserves version metadata, collects no warnings, and does not mutate the input', () => {
    const input = validateHistoryFile(makeHistory(), {limits});
    const before = JSON.stringify(input);
    const {file, warnings} = remapHistory(input, {assetIds: new Map(), threadIds: new Map()});
    expect(JSON.stringify(input)).toBe(before);
    expect(file.versions.map((v) => v.index)).toEqual([0, 1]);
    expect(file.versions.map((v) => v.sourceVersionId)).toEqual([41, 42]);
    expect(file.versions[0].summary).toBe('Document created');
    expect(file.versions[0].createdAt).toBe('2026-12-05T00:00:00.000Z');
    expect(file.versions[0].actor).toEqual({id: 'user_123', name: 'Ada Lovelace'});
    expect(file.versions[0].actors).toEqual([{id: 'user_123', name: 'Ada Lovelace'}]);
    expect(file.historyTruncated).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('allows missing historical assets and collects orphan-mark warnings', () => {
    const assetId = '33333333-3333-4333-8333-333333333333';
    const file = validateHistoryFile(makeHistory({assetId, markId: 'c-1'}), {limits});
    const result = remapHistory(file, {assetIds: new Map(), threadIds: new Map()});
    expect(result.warnings).toContain('orphan comment mark c-1');
    expect(JSON.stringify(result.file)).toContain(assetId);
  });

  it('reports the D4 truncation warning exactly once', () => {
    const file = validateHistoryFile({...makeHistory(), historyTruncated: true}, {limits});
    const result = remapHistory(file, {assetIds: new Map(), threadIds: new Map()});
    expect(
      result.warnings.filter(
        (warning) => warning === 'history truncated at export; older versions absent',
      ),
    ).toHaveLength(1);
    expect(result.file.historyTruncated).toBe(true);
  });
});
