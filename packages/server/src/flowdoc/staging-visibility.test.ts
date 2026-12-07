// Read-surface visibility for the FlowDoc import staging namespace
// (Task 12 addendum): every document read hides exactly the keys under
// FLOWDOC_STAGING_KEY_PREFIX until the activation transaction publishes
// the final location, while the cleanup paths the import itself needs
// (deleteDocumentRecord, bucket-delete emptiness) stay unfiltered.
//
// The predicate must be an exact prefix comparison. A LIKE filter would
// treat `_` as a single-character wildcard and also hide legitimate
// lookalike keys such as `xxflowdocAstagingyy/doc`; the disposable
// Postgres verification in the task report proves that behaviorally
// (lookalike visible, real staging key hidden), because a mocked pool
// can only assert the SQL shape.

import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({
  pool: {connect: mocks.connect, query: mocks.query},
}));

import {lookupDocument, listBucketDocuments} from '../buckets-db.js';
import {
  deleteDocumentRecord,
  documentExists,
  getDocument,
  getDocumentLocation,
  getDocumentState,
  listDocuments,
} from '../db.js';
import {FLOWDOC_STAGING_KEY_PREFIX} from './types.js';

const STAGING_PREFIX_LENGTH = FLOWDOC_STAGING_KEY_PREFIX.length;
const STAGING_FILTER = `left(key, ${STAGING_PREFIX_LENGTH}) <> '${FLOWDOC_STAGING_KEY_PREFIX}'`;
const D_STAGING_FILTER = `left(d.key, ${STAGING_PREFIX_LENGTH}) <> '${FLOWDOC_STAGING_KEY_PREFIX}'`;

// deleteDocumentRecord runs its delete inside a transaction on a pooled
// client, so the mock pool has to hand out a recording client.
const clientCalls: Array<{sql: string; params?: unknown[]}> = [];

function issuedSql(): string[] {
  return mocks.query.mock.calls.map((call) => String(call[0]));
}

beforeEach(() => {
  mocks.query.mockReset();
  mocks.connect.mockReset();
  mocks.query.mockResolvedValue({rows: [], rowCount: 0});
  clientCalls.length = 0;
  mocks.connect.mockImplementation(async () => ({
    query: async (sql: string, params?: unknown[]) => {
      clientCalls.push({sql, params});
      return {rows: [], rowCount: 0};
    },
    release: () => undefined,
  }));
});

describe('document read surfaces hide staging rows', () => {
  it('filters every document read by the exact staging prefix', async () => {
    await listDocuments();
    await getDocument('11111111-1111-4111-8111-111111111111');
    await getDocumentLocation('11111111-1111-4111-8111-111111111111');
    await documentExists('11111111-1111-4111-8111-111111111111');
    // A null-state row keeps this on the SQL path without touching crypto.
    mocks.query.mockResolvedValueOnce({
      rows: [
        {
          state: null,
          encryption: null,
          state_nonce: null,
          state_tag: null,
          wrapped_dek: null,
          key_version: null,
          provider: null,
        },
      ],
      rowCount: 1,
    });
    await getDocumentState('11111111-1111-4111-8111-111111111111');

    const statements = issuedSql();
    expect(statements).toHaveLength(5);
    for (const statement of statements) {
      // Exact prefix comparison — never a LIKE pattern, whose `_`
      // wildcard would hide lookalike keys.
      expect(statement).not.toContain('LIKE');
      expect(statement).not.toContain('__flowdoc_staging__/%');
      expect(statement).toContain(
        statement.includes('d.key') ? D_STAGING_FILTER : STAGING_FILTER,
      );
    }
    expect(statements[0]).toContain('FROM documents');
    expect(statements[1]).toContain('WHERE id = $1');
    expect(statements[3]).toContain('SELECT 1 FROM documents');
    expect(statements[4]).toContain(D_STAGING_FILTER);
  });
});

describe('bucket listings hide staging rows', () => {
  it('filters the by-key lookup and both listing batches', async () => {
    await lookupDocument('acme', 'contracts/msa');
    const scope = {bucket: 'acme', prefix: 'contracts/'};
    await listBucketDocuments(scope, 'acme', {
      prefix: 'contracts/',
      maxKeys: 10,
      sort: 'key',
    });
    await listBucketDocuments(scope, 'acme', {
      prefix: 'contracts/',
      maxKeys: 10,
      sort: 'updated',
    });

    const statements = issuedSql();
    expect(statements).toHaveLength(3);
    for (const statement of statements) {
      expect(statement).toContain(STAGING_FILTER);
      expect(statement).not.toContain("NOT LIKE '__flowdoc_staging__");
    }
    expect(statements[0]).toContain('WHERE bucket = $1 AND key = $2');
    expect(statements[1]).toContain('ORDER BY key ASC');
    expect(statements[2]).toContain('ORDER BY updated_at DESC, id DESC');
  });
});

describe('cleanup paths stay unfiltered', () => {
  it('does not filter deleteDocumentRecord (the import rollback needs it)', async () => {
    await deleteDocumentRecord('11111111-1111-4111-8111-111111111111');
    const deleteCall = clientCalls.find(({sql}) =>
      sql.includes('DELETE FROM documents'),
    );
    expect(deleteCall).toBeDefined();
    expect(deleteCall!.sql).toContain('DELETE FROM documents WHERE id = $1');
    expect(deleteCall!.sql).not.toContain(FLOWDOC_STAGING_KEY_PREFIX);
    expect(deleteCall!.params).toEqual([
      '11111111-1111-4111-8111-111111111111',
    ]);
  });

  it('keeps the bucket-delete emptiness check unfiltered', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: [{ '?column?': 1 }], rowCount: 1})
      .mockResolvedValueOnce({rows: [], rowCount: 0})
      .mockResolvedValueOnce({rows: [], rowCount: 1});
    const {deleteBucket} = await import('../buckets-db.js');
    await deleteBucket('acme');
    const deleteSql = String(mocks.query.mock.calls[2]![0]);
    expect(deleteSql).toContain('NOT EXISTS');
    expect(deleteSql).not.toContain(FLOWDOC_STAGING_KEY_PREFIX);
  });
});
