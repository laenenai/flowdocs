import {describe, expect, it} from 'vitest';
import {remapComments, validateCommentsFile} from './comments.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {
  makeAuthor,
  makeComments,
  makeImageThread,
  makeReply,
  makeThread,
} from './comments.test-helpers.js';
import type {FlowdocCommentThread} from './types.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const assetId = '33333333-3333-4333-8333-333333333333';

it('accepts text and image threads and preserves resolved state', () => {
  const file = validateCommentsFile(makeComments(), {assetIds: new Set([assetId]), limits});
  expect(file.threads[0].resolved).toBe(false);
  expect(file.threads[1].anchor).toEqual({kind: 'image', assetId, x: 0.5, y: 0.25});
});

it('rejects bad anchors, coordinates, ids, timestamps, and limits', () => {
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], anchor: {kind: 'image', assetId, x: 2, y: 0}}]}, {assetIds: new Set([assetId]), limits})).toThrow(/coordinates/i);
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], id: 'bad id'}]}, {assetIds: new Set(), limits})).toThrow(/comment id/i);
  expect(() => validateCommentsFile({threads: [{...makeComments().threads[0], createdAt: 'not-a-date'}]}, {assetIds: new Set(), limits})).toThrow(/timestamp/i);
  expect(() => validateCommentsFile({threads: Array.from({length: 3}, () => makeComments().threads[0])}, {assetIds: new Set(), limits: {...limits, maxCommentThreads: 2}})).toThrow(/threads/i);
});

it('remaps thread, reply, and image asset ids', () => {
  const file = remapComments(makeComments(), {
    assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
    threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
    generateId: (() => { let n = 0; return () => `r-${++n}`; })(),
  });
  expect(file.threads[0].id).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  expect(file.threads[0].replies[0].id).toBe('r-1');
  expect(file.threads[1].anchor).toMatchObject({assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'});
});

describe('comments file validation rules', () => {
  const expectInvalidComments = (
    input: unknown,
    pattern: RegExp,
    overrides: Partial<Parameters<typeof validateCommentsFile>[1]> = {},
  ) => {
    try {
      validateCommentsFile(input, {assetIds: new Set([assetId]), limits, ...overrides});
      expect.unreachable('expected validateCommentsFile to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(FlowdocError);
      expect((error as FlowdocError).code).toBe('InvalidComments');
      expect((error as Error).message).toMatch(pattern);
    }
  };

  it('rejects non-object roots and non-array collections', () => {
    for (const input of [null, 'x', 42, [], [{threads: []}]]) {
      expect(() => validateCommentsFile(input, {assetIds: new Set(), limits})).toThrow(FlowdocError);
    }
    expectInvalidComments({threads: {}}, /array/i);
    expectInvalidComments({threads: [{...makeThread(), replies: {}}]}, /array/i);
  });

  it('rejects unknown keys at every object level', () => {
    const base = makeComments();
    const cases: unknown[] = [
      {...base, extra: 1},
      {threads: [{...base.threads[0], extra: 1}]},
      {threads: [{...base.threads[0], replies: [{...base.threads[0].replies[0], extra: 1}]}]},
      {threads: [{...base.threads[0], author: {...base.threads[0].author, extra: 1}}]},
      {threads: [{...base.threads[0], anchor: {kind: 'text', extra: 1}}]},
      {threads: [{...base.threads[1], anchor: {...base.threads[1].anchor, extra: 1}}]},
    ];
    for (const input of cases) {
      expectInvalidComments(input, /unknown/i);
    }
  });

  it('rejects threads and files missing required keys', () => {
    for (const key of ['id', 'quote', 'body', 'author', 'anchor', 'resolved', 'createdAt', 'updatedAt', 'replies']) {
      const thread = {...makeThread()} as Record<string, unknown>;
      delete thread[key];
      expectInvalidComments({threads: [thread]}, new RegExp(`'${key}'`));
    }
    expectInvalidComments({}, /threads/);
  });

  it('rejects prototype-related keys anywhere in the file before other validation', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const anchor = JSON.parse(`{"kind":"text","${key}":{"x":1}}`);
      expectInvalidComments({threads: [{...makeThread(), anchor}]}, /prototype/i);
    }
    // The preflight runs even when the thread count also violates its limit.
    const overLimit = {
      threads: [{...makeThread(), anchor: JSON.parse('{"kind":"text","__proto__":{}}')}],
    };
    expect(() =>
      validateCommentsFile(overLimit, {assetIds: new Set(), limits: {...limits, maxCommentThreads: 0}}),
    ).toThrow(/prototype/i);
  });

  it('rejects duplicate thread ids and duplicate reply ids within a thread', () => {
    expectInvalidComments({threads: [makeThread(), makeThread()]}, /duplicate/i);
    expectInvalidComments(
      {threads: [makeThread({replies: [makeReply(), makeReply()]})]},
      /duplicate/i,
    );
  });

  it('rejects NaN, Infinity, out-of-range, and non-number coordinates', () => {
    for (const x of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2,
      -0.5,
      '0.5',
      true,
      null,
    ] as unknown[]) {
      const anchor = {kind: 'image', assetId, x, y: 0.25};
      expectInvalidComments(
        {threads: [makeImageThread({anchor: anchor as FlowdocCommentThread['anchor']})]},
        /coordinates/i,
      );
    }
  });

  it('rejects image anchors that reference a missing or malformed asset', () => {
    expectInvalidComments(makeComments(), /asset/i, {assetIds: new Set()});
    expect(() => validateCommentsFile(makeComments(), {assetIds: new Set([assetId]), limits})).not.toThrow();
    expectInvalidComments(
      {threads: [makeImageThread({anchor: {kind: 'image', assetId: 'not-a-uuid', x: 0.5, y: 0.25}})]},
      /UUID/i,
    );
  });

  it('enforces author field lengths and hex colors', () => {
    expectInvalidComments(
      {threads: [makeThread({author: makeAuthor({id: 'u'.repeat(201)})})]},
      /200/,
    );
    expectInvalidComments(
      {threads: [makeThread({author: makeAuthor({name: 'n'.repeat(81)})})]},
      /80/,
    );
    for (const color of ['red', '#12345', '123456', '#12345zz', '']) {
      expectInvalidComments(
        {threads: [makeThread({author: makeAuthor({color})})]},
        /color/i,
      );
    }
    expect(() =>
      validateCommentsFile(
        {threads: [makeThread({author: makeAuthor({color: '#2563eb'})})]},
        {assetIds: new Set(), limits},
      ),
    ).not.toThrow();
    expect(() =>
      validateCommentsFile(
        {threads: [makeThread({author: makeAuthor({color: '#2563eb80'})})]},
        {assetIds: new Set(), limits},
      ),
    ).not.toThrow();
    expect(() =>
      validateCommentsFile(
        {threads: [makeThread({author: {id: 'user_123', name: 'Ada Lovelace'}})]},
        {assetIds: new Set(), limits},
      ),
    ).not.toThrow();
  });

  it('bounds bodies and quotes, allows tabs and newlines, rejects other controls', () => {
    expectInvalidComments({threads: [makeThread({quote: 'q'.repeat(2_001)})]}, /2,?000/);
    expectInvalidComments({threads: [makeThread({body: 'b'.repeat(5_001)})]}, /5,?000/);
    expectInvalidComments(
      {threads: [makeThread({replies: [makeReply({body: 'b'.repeat(5_001)})]})]},
      /5,?000/,
    );
    expectInvalidComments({threads: [makeThread({quote: 'q\u0001'})]}, /control/i);
    expect(() =>
      validateCommentsFile({threads: [makeThread({body: '', quote: ''})]}, {assetIds: new Set(), limits}),
    ).not.toThrow();
    expect(() =>
      validateCommentsFile(
        {threads: [makeThread({body: 'line one\nline two\ttabbed'})]},
        {assetIds: new Set(), limits},
      ),
    ).not.toThrow();
    for (const char of ['\u0000', '\u0001', '\u000b', '\u000d', '\u0085']) {
      expectInvalidComments({threads: [makeThread({body: `x${char}`})]}, /control/i);
    }
  });

  it('rejects NUL and C1 controls in bounded strings such as author fields', () => {
    for (const char of ['\u0000', '\u0085', '\u009f']) {
      expectInvalidComments(
        {threads: [makeThread({author: makeAuthor({name: `n${char}`})})]},
        /control/i,
      );
      expectInvalidComments(
        {threads: [makeThread({author: makeAuthor({id: `u${char}`})})]},
        /control/i,
      );
    }
  });

  it('enforces the per-thread reply budget while walking', () => {
    const replies = Array.from({length: 3}, (_, index) => makeReply({id: `r-${index}`}));
    expectInvalidComments(
      {threads: [makeThread({replies})]},
      /replies/i,
      {limits: {...limits, maxRepliesPerThread: 2}},
    );
    expect(() =>
      validateCommentsFile({threads: [makeThread({replies})]}, {assetIds: new Set(), limits}),
    ).not.toThrow();
  });

  it('requires resolved to be strictly boolean', () => {
    for (const resolved of ['false', 0, 1, null, undefined] as unknown[]) {
      expectInvalidComments(
        {threads: [{...makeThread(), resolved}]},
        /resolved.*boolean|boolean.*resolved/i,
      );
    }
  });

  it('accepts any Date.parse timestamp form and rejects invalid ones', () => {
    expect(() =>
      validateCommentsFile(
        {threads: [makeThread({createdAt: '2026-12-05T02:30:00+02:00'})]},
        {assetIds: new Set(), limits},
      ),
    ).not.toThrow();
    expectInvalidComments(
      {threads: [makeThread({createdAt: '2026-12-05T00:30:00.000Z\u0000'})]},
      /timestamp/i,
    );
    expectInvalidComments({threads: [makeThread({updatedAt: ''})]}, /timestamp/i);
  });

  it('does not mutate the input while validating', () => {
    const input = makeComments();
    const before = JSON.stringify(input);
    validateCommentsFile(input, {assetIds: new Set([assetId]), limits});
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('comments remapping rules', () => {
  const remap = (
    file: Parameters<typeof remapComments>[0],
    overrides: Record<string, unknown> = {},
  ) =>
    remapComments(file, {
      assetIds: new Map([[assetId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']]),
      threadIds: new Map(),
      generateId: (() => { let n = 0; return () => `reply-${++n}`; })(),
      ...overrides,
    });

  const expectRemapFailure = (
    file: Parameters<typeof remapComments>[0],
    overrides: Record<string, unknown>,
    pattern: RegExp,
  ) => {
    try {
      remap(file, overrides);
      expect.unreachable('expected remapComments to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(FlowdocError);
      expect((error as FlowdocError).code).toBe('InvalidComments');
      expect((error as Error).message).toMatch(pattern);
    }
  };

  it('throws InvalidComments when mapped thread ids collide', () => {
    const file = makeComments([makeThread({id: 'c-1'}), makeThread({id: 'c-2'})]);
    expectRemapFailure(
      file,
      {threadIds: new Map([['c-1', 'dup-id'], ['c-2', 'dup-id']])},
      /collision|duplicate/i,
    );
    // A mapped id may not land on another thread's kept id either.
    expectRemapFailure(file, {threadIds: new Map([['c-1', 'c-2']])}, /collision|duplicate/i);
  });

  it('throws InvalidComments when an image anchor asset has no mapping', () => {
    expectRemapFailure(makeComments(), {assetIds: new Map()}, /asset/i);
  });

  it('validates generated reply ids against the id regex', () => {
    expectRemapFailure(makeComments(), {generateId: () => 'bad id!'}, /comment id/i);
  });

  it('keeps unmapped thread ids, preserves every other field, and does not mutate the input', () => {
    const input = makeComments();
    const before = JSON.stringify(input);
    const file = remap(input);
    expect(JSON.stringify(input)).toBe(before);
    expect(file.threads[0].id).toBe('c-1');
    expect(file.threads[1].id).toBe('c-2');
    expect(file.threads[0].replies[0].id).toBe('reply-1');
    expect(file.threads[0].replies[0].body).toBe('Agreed.');
    expect(file.threads[0].author).toEqual(makeAuthor());
    expect(file.threads[0].resolved).toBe(false);
    expect(file.threads[0].createdAt).toBe('2026-12-05T00:30:00.000Z');
    expect(file.threads[0].quote).toBe('See the image');
    expect(file.threads[0].body).toBe('This clause needs legal review.');
    expect(file.threads[1].anchor).toEqual({
      kind: 'image',
      assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      x: 0.5,
      y: 0.25,
    });
  });
});
