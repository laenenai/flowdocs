import type {SerializedEditorState} from 'lexical';
import type {PoolClient} from 'pg';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  decryptWithKey: vi.fn(),
  encryptWithKey: vi.fn(),
  getDocumentKey: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../db.js', () => ({
  pool: {connect: mocks.connect, query: mocks.query},
}));

// history-db.ts reads its pool from db-pool.ts (never db.ts), so the
// revision store can import the shared history API without a module
// cycle; both mocks share one fake pool.
vi.mock('../db-pool.js', () => ({
  pool: {connect: mocks.connect, query: mocks.query},
}));

vi.mock('../crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../crypto.js')>();
  return {
    ...actual,
    decryptWithKey: mocks.decryptWithKey,
    encryptWithKey: mocks.encryptWithKey,
    getDocumentKey: mocks.getDocumentKey,
  };
});

import {insertImportedCommentThreads} from '../comments-db.js';
import {ENCRYPTION_SCHEME} from '../crypto.js';
import {hashState} from '../document-state.js';
import {
  getLatestVersion,
  insertVersion,
  insertVersionAt,
  listVersionStates,
} from '../history-db.js';
import {createYStateFromJSON, readStateAsJSON} from '../seed.js';
import type {FlowdocCommentThread} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';
const ACTOR = {color: '#2563eb', id: 'user_1', name: 'Ada Lovelace'};
const ACTORS = [{id: 'user_1', name: 'Ada Lovelace'}];

const DEK = Buffer.alloc(32, 7);
const BLOB = {
  ciphertext: Buffer.from('ciphertext'),
  nonce: Buffer.from('nonce'),
  tag: Buffer.from('tag'),
};

const IMPORTED_THREADS: FlowdocCommentThread[] = [
  {
    id: 'thread-1',
    quote: 'quoted text',
    body: 'First thread',
    author: {id: 'user_1', name: 'Ada Lovelace'},
    anchor: {kind: 'text'},
    resolved: true,
    createdAt: '2026-01-01T10:00:00.000Z',
    updatedAt: '2026-01-04T10:00:00.000Z',
    replies: [
      {
        id: 'reply-1',
        body: 'First',
        author: {color: '#2563eb', id: 'user_2', name: 'Grace'},
        createdAt: '2026-01-02T10:00:00.000Z',
      },
      {
        id: 'reply-2',
        body: 'Second',
        author: {id: 'user_1', name: 'Ada Lovelace'},
        createdAt: '2026-01-03T10:00:00.000Z',
      },
    ],
  },
  {
    id: 'thread-2',
    quote: '',
    body: 'Pinned',
    author: {color: '#2563eb', id: 'user_2', name: 'Grace'},
    anchor: {kind: 'image', assetId: ASSET_ID, x: 0.25, y: 0.75},
    resolved: false,
    createdAt: '2026-01-05T10:00:00.000Z',
    updatedAt: '2026-01-05T10:00:00.000Z',
    replies: [],
  },
];

function makeClient() {
  return {query: vi.fn(), release: vi.fn()};
}

function versionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '101',
    document_id: DOCUMENT_ID,
    actor_id: 'user_1',
    actor_name: 'Ada Lovelace',
    actor_color: null,
    actors: null,
    summary: 'v1',
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    state: Buffer.from('state-101'),
    encryption: ENCRYPTION_SCHEME,
    state_nonce: Buffer.alloc(12, 1),
    state_tag: Buffer.alloc(16, 2),
    wrapped_dek: 'wrapped',
    key_version: 1,
    provider: 'local',
    ...overrides,
  };
}

beforeEach(() => {
  mocks.query.mockReset();
  mocks.connect.mockReset();
  mocks.getDocumentKey.mockReset();
  mocks.encryptWithKey.mockReset();
  mocks.decryptWithKey.mockReset();
  mocks.getDocumentKey.mockResolvedValue({dek: DEK, wrapped: {}});
  mocks.encryptWithKey.mockReturnValue(BLOB);
  mocks.decryptWithKey.mockImplementation((_dek, blob) => blob.ciphertext);
});

describe('createYStateFromJSON', () => {
  it('round-trips JSON state and keeps block ids', () => {
    const json = {
      root: {
        type: 'root',
        version: 1,
        format: '',
        indent: 0,
        direction: null,
        children: [
          {
            type: 'paragraph',
            version: 1,
            format: '',
            indent: 0,
            direction: null,
            textFormat: 0,
            textStyle: '',
            $: {blockId: 'b1'},
            children: [],
          },
        ],
      },
    } as unknown as SerializedEditorState;
    const state = createYStateFromJSON(json);
    const back = readStateAsJSON(state);
    expect((back.root.children[0] as {$?: unknown}).$).toEqual({
      blockId: 'b1',
    });
  });

  it('tolerates missing children by seeding one empty paragraph', () => {
    const json = {
      root: {type: 'root', version: 1, format: '', indent: 0, direction: null},
    } as unknown as SerializedEditorState;
    const back = readStateAsJSON(createYStateFromJSON(json));
    expect(back.root.children).toHaveLength(1);
    expect(back.root.children[0]?.type).toBe('paragraph');
  });
});

describe('insertImportedCommentThreads', () => {
  it('inserts every thread and reply in one transaction', async () => {
    const client = makeClient();
    client.query.mockResolvedValue({rowCount: 1});
    mocks.connect.mockResolvedValue(client);

    await insertImportedCommentThreads(DOCUMENT_ID, IMPORTED_THREADS);

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenCalledTimes(6);
    expect(client.query).toHaveBeenNthCalledWith(1, 'BEGIN');

    const threadSql = client.query.mock.calls[1]?.[0] ?? '';
    expect(threadSql).toContain('INSERT INTO comment_threads');
    expect(threadSql).toContain('resolved');
    expect(threadSql).toContain('created_at');
    expect(threadSql).toContain('updated_at');
    expect(threadSql).toContain('anchor_kind');
    expect(threadSql).toContain('asset_id');
    expect(threadSql).toContain('asset_x');
    expect(threadSql).toContain('asset_y');
    expect(client.query).toHaveBeenNthCalledWith(2, threadSql, [
      'thread-1',
      DOCUMENT_ID,
      'quoted text',
      'First thread',
      'user_1',
      'Ada Lovelace',
      null,
      'text',
      null,
      null,
      null,
      null,
      null,
      true,
      new Date('2026-01-01T10:00:00.000Z'),
      new Date('2026-01-04T10:00:00.000Z'),
    ]);
    expect(client.query).toHaveBeenNthCalledWith(3, threadSql, [
      'thread-2',
      DOCUMENT_ID,
      '',
      'Pinned',
      'user_2',
      'Grace',
      '#2563eb',
      'image',
      ASSET_ID,
      0.25,
      0.75,
      null,
      null,
      false,
      new Date('2026-01-05T10:00:00.000Z'),
      new Date('2026-01-05T10:00:00.000Z'),
    ]);

    const replySql = client.query.mock.calls[4]?.[0] ?? '';
    expect(replySql).toContain('INSERT INTO comment_replies');
    // Replies follow their thread, in array order.
    expect(client.query).toHaveBeenNthCalledWith(4, replySql, [
      'reply-1',
      'thread-1',
      'First',
      'user_2',
      'Grace',
      '#2563eb',
      new Date('2026-01-02T10:00:00.000Z'),
    ]);
    expect(client.query).toHaveBeenNthCalledWith(5, replySql, [
      'reply-2',
      'thread-1',
      'Second',
      'user_1',
      'Ada Lovelace',
      null,
      new Date('2026-01-03T10:00:00.000Z'),
    ]);
    expect(client.query).toHaveBeenNthCalledWith(6, 'COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back and releases the client when any insert fails', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // thread-1
      .mockRejectedValueOnce(new Error('duplicate key thread-2'));
    mocks.connect.mockResolvedValue(client);

    await expect(
      insertImportedCommentThreads(DOCUMENT_ID, IMPORTED_THREADS),
    ).rejects.toThrow('duplicate key thread-2');

    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe('insertVersionAt', () => {
  /**
   * The locked-insert call sequence on the fake client: BEGIN, advisory
   * lock, dedupe pre-check, sequence claim, key lookup, INSERT, COMMIT.
   */
  function lockedClient() {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: [{history_seq: '1'}]}) // claim
      .mockResolvedValueOnce({
        rows: [{wrapped_dek: 'wrapped', key_version: 1, provider: 'local'}],
      }) // document key
      .mockResolvedValueOnce({rows: [{id: '9001'}]}); // INSERT
    mocks.connect.mockResolvedValue(client);
    return client;
  }

  it('claims a sequence number under the document lock and inserts a deduped row', async () => {
    const client = lockedClient();
    const createdAt = new Date('2026-02-03T04:05:06.000Z');
    const state = new Uint8Array([1, 2, 3]);
    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      'Imported version',
      state,
      createdAt,
    );

    expect(versionId).toBe(9001);
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.getDocumentKey).toHaveBeenCalledWith(DOCUMENT_ID, {
      wrapped: 'wrapped',
      keyVersion: 1,
      provider: 'local',
    });
    expect(mocks.encryptWithKey).toHaveBeenCalledWith(
      DEK,
      Buffer.from(state),
      expect.any(Buffer),
    );

    const calls = client.query.mock.calls;
    expect(calls[0]![0]).toBe('BEGIN');
    expect(calls[1]![0]).toContain('pg_advisory_xact_lock');
    expect(calls[1]![1]).toEqual([`document:${DOCUMENT_ID}`]);
    // The dedupe pre-check runs before a sequence number is claimed.
    expect(calls[2]![0]).toContain('state_sha256 = $2');
    expect(calls[2]![1]).toEqual([DOCUMENT_ID, hashState(state)]);
    expect(calls[3]![0]).toContain('UPDATE documents');
    expect(calls[3]![0]).toContain('history_seq = history_seq + 1');
    expect(calls[3]![1]).toEqual([DOCUMENT_ID]);

    const [insertSql, insertParams] = calls[5]!;
    expect(insertSql).toContain('INSERT INTO document_versions');
    expect(insertSql).toContain(
      'ON CONFLICT (document_id, state_sha256) WHERE state_sha256 IS NOT NULL',
    );
    expect(insertSql).toContain('DO NOTHING');
    expect(insertSql).toContain('RETURNING id');
    expect(insertParams).toEqual([
      DOCUMENT_ID,
      'user_1',
      'Ada Lovelace',
      '#2563eb',
      JSON.stringify(ACTORS),
      'Imported version',
      BLOB.ciphertext,
      ENCRYPTION_SCHEME,
      BLOB.nonce,
      BLOB.tag,
      createdAt,
      1,
      hashState(state),
      null,
    ]);
    expect(calls[6]![0]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rejects a createdAt that is not a valid Date', async () => {
    await expect(
      insertVersionAt(
        DOCUMENT_ID,
        ACTOR,
        ACTORS,
        's',
        new Uint8Array(),
        '2026-01-01T00:00:00.000Z' as unknown as Date,
      ),
    ).rejects.toThrow('createdAt must be a valid Date');
    await expect(
      insertVersionAt(
        DOCUMENT_ID,
        ACTOR,
        ACTORS,
        's',
        new Uint8Array(),
        new Date('not-a-date'),
      ),
    ).rejects.toThrow('createdAt must be a valid Date');
    expect(mocks.getDocumentKey).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('dedupes a repeated state hash before claiming a sequence number', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: [{duplicate: 1}]}); // pre-check hits
    mocks.connect.mockResolvedValue(client);

    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      's',
      new Uint8Array([4, 5, 6]),
      new Date(),
    );

    expect(versionId).toBeNull();
    const sqls = client.query.mock.calls.map((call) => call[0]);
    expect(sqls).toEqual(['BEGIN', expect.any(String), expect.any(String), 'COMMIT']);
    expect(sqls.join(' ')).not.toContain('UPDATE documents');
    expect(sqls.join(' ')).not.toContain('INSERT INTO document_versions');
    expect(mocks.encryptWithKey).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('stays a no-op when the document row is gone (claim matches nothing)', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: []}); // claim: document deleted
    mocks.connect.mockResolvedValue(client);

    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      's',
      new Uint8Array(),
      new Date(),
    );

    expect(versionId).toBeNull();
    const sqls = client.query.mock.calls.map((call) => call[0]);
    expect(sqls.join(' ')).not.toContain('INSERT INTO document_versions');
    expect(mocks.getDocumentKey).not.toHaveBeenCalled();
    expect(sqls.at(-1)).toBe('COMMIT');
  });

  it('stays a no-op when the document key row disappears (23503)', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: [{history_seq: '1'}]}) // claim
      .mockResolvedValueOnce({rows: []}); // document_keys: no row
    mocks.connect.mockResolvedValue(client);
    mocks.getDocumentKey.mockRejectedValueOnce(
      Object.assign(new Error('document deleted'), {code: '23503'}),
    );

    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      's',
      new Uint8Array(),
      new Date(),
    );

    expect(versionId).toBeNull();
    const sqls = client.query.mock.calls.map((call) => call[0]);
    expect(sqls.join(' ')).not.toContain('INSERT INTO document_versions');
    expect(mocks.getDocumentKey).toHaveBeenCalledTimes(1);
    expect(sqls.at(-1)).toBe('COMMIT');
  });

  it('uses explicit metadata verbatim without claiming a sequence number', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({
        rows: [{wrapped_dek: 'wrapped', key_version: 1, provider: 'local'}],
      }) // document key
      .mockResolvedValueOnce({rows: [{id: '42'}]}); // INSERT
    mocks.connect.mockResolvedValue(client);

    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      's',
      new Uint8Array([7]),
      new Date(),
      {versionSeq: 9, stateSha256: 'sha-9', instanceId: 'instance-9'},
    );

    expect(versionId).toBe(42);
    const sqls = client.query.mock.calls.map((call) => call[0]);
    expect(sqls.join(' ')).not.toContain('UPDATE documents');
    const insertCall = client.query.mock.calls.at(-2)!;
    expect(insertCall[0]).toContain('INSERT INTO document_versions');
    expect(insertCall[1][11]).toBe(9);
    expect(insertCall[1][12]).toBe('sha-9');
    expect(insertCall[1][13]).toBe('instance-9');
  });

  it('writes on the caller-supplied transaction client without opening one', async () => {
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: [{history_seq: '1'}]}) // claim
      .mockResolvedValueOnce({
        rows: [{wrapped_dek: 'wrapped', key_version: 1, provider: 'local'}],
      }) // document key
      .mockResolvedValueOnce({rows: [{id: '7'}]}); // INSERT

    const versionId = await insertVersionAt(
      DOCUMENT_ID,
      ACTOR,
      ACTORS,
      's',
      new Uint8Array([8]),
      new Date(),
      undefined,
      client as unknown as PoolClient,
    );

    expect(versionId).toBe(7);
    expect(mocks.connect).not.toHaveBeenCalled();
    const sqls = client.query.mock.calls.map((call) => call[0]);
    expect(sqls[0]).toContain('state_sha256 = $2');
    expect(sqls.join(' ')).not.toContain('BEGIN');
    expect(sqls.join(' ')).not.toContain('pg_advisory_xact_lock');
    expect(sqls.join(' ')).not.toContain('COMMIT');
  });

  it('rolls back and releases the client when the insert fails', async () => {
    const client = makeClient();
    // The default resolution answers the ROLLBACK the lock runs on failure.
    client.query.mockResolvedValue({rowCount: 0});
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: [{history_seq: '1'}]}) // claim
      .mockResolvedValueOnce({
        rows: [{wrapped_dek: 'wrapped', key_version: 1, provider: 'local'}],
      }) // document key
      .mockRejectedValueOnce(new Error('insert failed'));
    mocks.connect.mockResolvedValue(client);

    await expect(
      insertVersionAt(DOCUMENT_ID, ACTOR, ACTORS, 's', new Uint8Array(), new Date()),
    ).rejects.toThrow('insert failed');

    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

describe('insertVersion', () => {
  it('delegates to insertVersionAt with the current time', async () => {
    vi.useFakeTimers();
    const client = makeClient();
    client.query
      .mockResolvedValueOnce({rowCount: 1}) // BEGIN
      .mockResolvedValueOnce({rowCount: 1}) // advisory lock
      .mockResolvedValueOnce({rows: []}) // dedupe pre-check
      .mockResolvedValueOnce({rows: [{history_seq: '1'}]}) // claim
      .mockResolvedValueOnce({
        rows: [{wrapped_dek: 'wrapped', key_version: 1, provider: 'local'}],
      }) // document key
      .mockResolvedValueOnce({rows: [{id: '5'}]}); // INSERT
    mocks.connect.mockResolvedValue(client);
    try {
      vi.setSystemTime(new Date('2026-03-04T05:06:07.000Z'));
      const versionId = await insertVersion(
        DOCUMENT_ID,
        ACTOR,
        ACTORS,
        'Document created',
        new Uint8Array([9]),
      );
      expect(versionId).toBe(5);
      const insertCall = client.query.mock.calls.at(-2)!;
      expect(insertCall[0]).toContain('INSERT INTO document_versions');
      expect(insertCall[1][10]).toEqual(new Date('2026-03-04T05:06:07.000Z'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('getLatestVersion', () => {
  it('returns null when the document has no versions', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});
    expect(await getLatestVersion(DOCUMENT_ID)).toBeNull();
    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(sql).toContain('ORDER BY v.version_seq DESC, v.id DESC');
    expect(sql).toContain('LIMIT 1');
    expect(params).toEqual([DOCUMENT_ID]);
  });

  it('returns the latest id with its decrypted state', async () => {
    mocks.query.mockResolvedValueOnce({rows: [versionRow({id: '7'})]});
    const latest = await getLatestVersion(DOCUMENT_ID);
    expect(latest).toEqual({id: 7, state: Buffer.from('state-101')});
  });
});

describe('listVersionStates', () => {
  it('selects the latest N versions and returns them oldest first with decrypted states', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        versionRow(),
        versionRow({
          id: '102',
          summary: 'v2',
          created_at: new Date('2026-01-02T00:00:00.000Z'),
          state: Buffer.from('state-102'),
          actors: [{id: 'user_2', name: 'Grace'}],
        }),
      ],
    });

    const versions = await listVersionStates(DOCUMENT_ID, 50);

    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(sql).toContain('ORDER BY candidate.version_seq DESC, candidate.id DESC');
    expect(sql).toContain('LIMIT $2');
    expect(sql).toContain('ORDER BY v.version_seq ASC, v.id ASC');
    expect(params).toEqual([DOCUMENT_ID, 50]);
    expect(versions).toEqual([
      {
        id: 101,
        actor: {id: 'user_1', name: 'Ada Lovelace'},
        actors: [{id: 'user_1', name: 'Ada Lovelace'}],
        summary: 'v1',
        createdAt: '2026-01-01T00:00:00.000Z',
        state: Buffer.from('state-101'),
      },
      {
        id: 102,
        actor: {id: 'user_1', name: 'Ada Lovelace'},
        actors: [{id: 'user_2', name: 'Grace'}],
        summary: 'v2',
        createdAt: '2026-01-02T00:00:00.000Z',
        state: Buffer.from('state-102'),
      },
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects limit %s', async (limit) => {
    await expect(listVersionStates(DOCUMENT_ID, limit)).rejects.toThrow(
      'limit must be a positive integer',
    );
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
