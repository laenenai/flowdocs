import {describe, expect, it} from 'vitest';

import {FlowdocError} from './errors.js';
import {makeVersionDocument} from './history.test-helpers.js';
import {readFlowdocLimits} from './limits.js';
import {makeAsset} from './manifest.test-helpers.js';
import {planImport} from './plan.js';
import {makeParsedFlowdoc, PLAN_ASSET_ID} from './plan.test-helpers.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SECOND_ASSET_ID = '44444444-4444-4444-8444-444444444444';
const MISSING_ASSET_ID = '55555555-5555-4555-8555-555555555555';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function makeIds(): () => string {
  let n = 0;
  return () => uuid(++n);
}

function idSequence(...values: string[]): () => string {
  let index = 0;
  return () => values[index++] ?? uuid(100 + index);
}

function expectFlowdocError(run: () => unknown, code: FlowdocError['code']): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(FlowdocError);
  expect((thrown as FlowdocError).code).toBe(code);
}

it('creates new document, asset, thread, and reply ids and keeps block ids', () => {
  const plan = planImport(makeParsedFlowdoc(), {title: 'Imported', generateId: makeIds()});

  expect(plan.documentId).toBe(uuid(1));
  expect(plan.assets).toHaveLength(1);
  expect(plan.assets[0].sourceId).toBe(PLAN_ASSET_ID);
  expect(plan.assets[0].newId).toBe(uuid(2));
  expect(plan.assets[0].newId).not.toBe(plan.assets[0].sourceId);
  expect((plan.document.root.children[0] as any).$).toEqual({blockId: 'b1'});
  expect(JSON.stringify(plan.document)).toContain(uuid(2));
  expect(plan.comments!.threads.map((thread) => thread.id)).toEqual([uuid(3), uuid(4)]);
  expect(plan.comments!.threads[0].replies[0].id).toBe(uuid(5));
  expect(JSON.stringify(plan.document)).toContain(uuid(3));
  expect(JSON.stringify(plan.document)).toContain(uuid(4));
  expect(JSON.stringify(plan.history)).toContain(uuid(2));
  expect(JSON.stringify(plan.history)).toContain(uuid(3));
});

it('warns about orphan marks and threads without failing or dropping either', () => {
  const plan = planImport(makeParsedFlowdoc({orphanMark: 'c-unknown', orphanThread: true}), {
    title: 'Imported',
    generateId: makeIds(),
  });

  expect(plan.warnings).toEqual([
    'orphan comment mark c-unknown',
    'comment thread without mark c-2',
  ]);
  expect(JSON.stringify(plan.document)).toContain('c-unknown');
  expect(plan.comments!.threads).toHaveLength(2);
  expect(plan.comments!.threads[1].id).toBe(uuid(4));
});

it('strips marks and discards comments and history when the source is content', () => {
  let calls = 0;
  const generateId = () => uuid(++calls);
  const plan = planImport(
    makeParsedFlowdoc({profile: 'content', orphanMark: 'c-unknown', orphanThread: true}),
    {title: 'Imported', generateId},
  );

  expect(plan.comments).toBeNull();
  expect(plan.history).toBeNull();
  expect(JSON.stringify(plan.document)).not.toContain('markIds');
  expect(JSON.stringify(plan.document)).not.toContain('c-unknown');
  expect(JSON.stringify(plan.document)).toContain(uuid(2));
  expect((plan.document.root.children[0] as any).$).toEqual({blockId: 'b1'});
  expect(plan.warnings).toEqual([]);
  expect(calls).toBe(2);
});

it('uses the trimmed request title over the manifest title', () => {
  expect(planImport(makeParsedFlowdoc(), {title: '  Override  ', generateId: makeIds()}).title).toBe(
    'Override',
  );
});

it('uses randomUUID-compatible defaults and accepts a supplied document id', () => {
  const generated = planImport(makeParsedFlowdoc(), {title: 'Imported'});
  expect(generated.documentId).toMatch(UUID_RE);
  expect(generated.assets[0].newId).toMatch(UUID_RE);

  let calls = 0;
  const documentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const provided = planImport(makeParsedFlowdoc(), {
    title: 'Imported',
    documentId,
    generateId: () => {
      calls += 1;
      return uuid(calls);
    },
  });
  expect(provided.documentId).toBe(documentId);
  expect(calls).toBe(4);
});

describe('options and generated id validation', () => {
  it.each([null, 42, '', ' \t ', 'x'.repeat(201), 'bad\u0000title', 'bad\u0085title'])(
    'rejects invalid title %j before generating ids',
    (title) => {
      expectFlowdocError(
        () =>
          planImport(makeParsedFlowdoc(), {
            title: title as string,
            generateId: () => {
              throw new Error('generator must not run');
            },
          }),
        'InvalidTitle',
      );
    },
  );

  it('accepts a 200-character title', () => {
    const title = 'x'.repeat(200);
    expect(planImport(makeParsedFlowdoc(), {title, generateId: makeIds()}).title).toBe(title);
  });

  it.each(['not-a-uuid', '00000000-0000-6000-8000-000000000000'])(
    'rejects supplied document id %s before generating ids',
    (documentId) => {
      expectFlowdocError(
        () =>
          planImport(makeParsedFlowdoc(), {
            title: 'Imported',
            documentId,
            generateId: () => {
              throw new Error('generator must not run');
            },
          }),
        'InvalidDocument',
      );
    },
  );

  it('rejects a supplied document id that reuses the source document id', () => {
    const parsed = makeParsedFlowdoc();
    expectFlowdocError(
      () =>
        planImport(parsed, {
          title: 'Imported',
          documentId: parsed.manifest.source.documentId,
          generateId: makeIds(),
        }),
      'InvalidDocument',
    );
  });

  it('rejects an invalid generated document id', () => {
    expectFlowdocError(
      () => planImport(makeParsedFlowdoc(), {title: 'Imported', generateId: () => 'bad'}),
      'InvalidDocument',
    );
  });

  it('rejects an invalid generated asset id', () => {
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), 'bad'),
        }),
      'AssetIntegrityError',
    );
  });

  it('rejects an invalid generated thread id', () => {
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), uuid(2), 'bad id'),
        }),
      'InvalidComments',
    );
  });

  it('lets remapComments reject an invalid generated reply id', () => {
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), uuid(2), uuid(3), uuid(4), 'bad id'),
        }),
      'InvalidComments',
    );
  });

  it('never reuses a generated source document or reply id', () => {
    const parsed = makeParsedFlowdoc();
    expectFlowdocError(
      () =>
        planImport(parsed, {
          title: 'Imported',
          generateId: () => parsed.manifest.source.documentId,
        }),
      'InvalidDocument',
    );
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), uuid(2), uuid(3), uuid(4), 'r-1'),
        }),
      'InvalidComments',
    );
  });

  it.each([
    {kind: 'thread from another thread', ids: [uuid(1), uuid(2), 'c-2']},
    {kind: 'thread from a reply', ids: [uuid(1), uuid(2), 'r-1']},
    {
      kind: 'reply from a thread',
      ids: [uuid(1), uuid(2), uuid(3), uuid(4), 'c-2'],
    },
  ])('rejects a generated $kind source id', ({ids}) => {
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(...ids),
        }),
      'InvalidComments',
    );
  });

  it('never reuses a source asset or thread id', () => {
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), PLAN_ASSET_ID),
        }),
      'AssetIntegrityError',
    );
    expectFlowdocError(
      () =>
        planImport(makeParsedFlowdoc(), {
          title: 'Imported',
          generateId: idSequence(uuid(1), uuid(2), 'c-1'),
        }),
      'InvalidComments',
    );
  });
});

it('rejects a manifest asset without a corresponding parsed asset', () => {
  const parsed = makeParsedFlowdoc();
  parsed.assets.delete(PLAN_ASSET_ID);

  expectFlowdocError(
    () => planImport(parsed, {title: 'Imported', generateId: makeIds()}),
    'AssetIntegrityError',
  );
});

it('returns assets in manifest order and rejects duplicate new asset ids', () => {
  const withTwoAssets = () => {
    const parsed = makeParsedFlowdoc();
    const first = parsed.assets.get(PLAN_ASSET_ID)!;
    const entry = makeAsset({
      id: SECOND_ASSET_ID,
      path: `assets/${SECOND_ASSET_ID}.png`,
    });
    parsed.manifest.assets.push(entry);
    parsed.assets.set(SECOND_ASSET_ID, {
      entry,
      bytes: first.bytes,
      processed: first.processed,
    });
    return parsed;
  };

  const plan = planImport(withTwoAssets(), {title: 'Imported', generateId: makeIds()});
  expect(plan.assets.map((asset) => asset.sourceId)).toEqual([
    PLAN_ASSET_ID,
    SECOND_ASSET_ID,
  ]);
  expect(plan.assets.map((asset) => asset.newId)).toEqual([uuid(2), uuid(3)]);

  expectFlowdocError(
    () =>
      planImport(withTwoAssets(), {
        title: 'Imported',
        generateId: idSequence(uuid(1), uuid(2), uuid(2)),
      }),
    'AssetIntegrityError',
  );
});

it('never reuses any manifest source asset id', () => {
  const parsed = makeParsedFlowdoc();
  const first = parsed.assets.get(PLAN_ASSET_ID)!;
  const entry = makeAsset({
    id: SECOND_ASSET_ID,
    path: `assets/${SECOND_ASSET_ID}.png`,
  });
  parsed.manifest.assets.push(entry);
  parsed.assets.set(SECOND_ASSET_ID, {
    entry,
    bytes: first.bytes,
    processed: first.processed,
  });

  expectFlowdocError(
    () =>
      planImport(parsed, {
        title: 'Imported',
        generateId: idSequence(uuid(1), SECOND_ASSET_ID, uuid(3)),
      }),
    'AssetIntegrityError',
  );
});

it('rejects duplicate new thread ids', () => {
  expectFlowdocError(
    () =>
      planImport(makeParsedFlowdoc(), {
        title: 'Imported',
        generateId: idSequence(uuid(1), uuid(2), 'thread-new', 'thread-new'),
      }),
    'InvalidComments',
  );
});

it('merges every warning once per source event and enforces the warning cap', () => {
  const parsed = makeParsedFlowdoc({
    warnings: ['parsed warning'],
    orphanMark: 'c-unknown',
    orphanThread: true,
  });
  parsed.history!.historyTruncated = true;
  parsed.history!.versions = parsed.history!.versions.map((version) => ({
    ...version,
    document: makeVersionDocument({assetId: MISSING_ASSET_ID, markId: 'c-history'}),
  }));

  const plan = planImport(parsed, {title: 'Imported', generateId: makeIds()});
  expect(plan.warnings).toEqual([
    'parsed warning',
    'orphan comment mark c-unknown',
    'comment thread without mark c-2',
    'history references missing asset 55555555-5555-4555-8555-555555555555',
    'orphan comment mark c-history',
    'orphan comment mark c-history',
    'history truncated at export; older versions absent',
  ]);
  for (const version of plan.history!.versions) {
    expect(JSON.stringify(version.document)).toContain(MISSING_ASSET_ID);
  }

  const excessive = makeParsedFlowdoc({
    warnings: Array.from({length: 1_000}, () => 'parsed warning'),
    orphanMark: 'c-overflow',
  });
  expectFlowdocError(
    () => planImport(excessive, {title: 'Imported', generateId: makeIds()}),
    'PayloadTooLarge',
  );
});

it('honors explicit warning limits and works without an explicit limits object', () => {
  const parsed = makeParsedFlowdoc({warnings: ['parsed warning']});
  const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

  expectFlowdocError(
    () =>
      planImport(parsed, {
        title: 'Imported',
        generateId: makeIds(),
        limits: {...limits, maxWarnings: 0},
      }),
    'PayloadTooLarge',
  );
  expect(
    planImport(parsed, {
      title: 'Imported',
      generateId: makeIds(),
      limits: {...limits, maxWarnings: 1},
    }).warnings,
  ).toEqual(['parsed warning']);
  expect(
    planImport(parsed, {title: 'Imported', generateId: makeIds()}).warnings,
  ).toEqual(['parsed warning']);
});

it('does not mutate the parsed document, comments, history, assets, or warnings', () => {
  const parsed = makeParsedFlowdoc({orphanMark: 'c-unknown'});
  const before = {
    document: structuredClone(parsed.document),
    comments: structuredClone(parsed.comments),
    history: structuredClone(parsed.history),
    manifestAssets: structuredClone(parsed.manifest.assets),
    warnings: [...parsed.warnings],
  };

  planImport(parsed, {title: 'Imported', generateId: makeIds()});

  expect(parsed.document).toEqual(before.document);
  expect(parsed.comments).toEqual(before.comments);
  expect(parsed.history).toEqual(before.history);
  expect(parsed.manifest.assets).toEqual(before.manifestAssets);
  expect(parsed.warnings).toEqual(before.warnings);
});
