import {describe, expect, it} from 'vitest';

import {
  assertTreeMigrationReady,
  setTreeMigrationErrorHeaders,
  TreeMigrationRequired,
  TreeMigrationUnrepresentable,
} from './migration-gate.js';
import type {Queryable} from './tree-db.js';
import {allowTreeEventForRecipient} from './event-stream.js';

function db(migrationState: string | null, pin = false): Queryable {
  return {
    query: async () => ({
      rows: [{
        migration_state: migrationState,
        template_id: pin ? 'flowdoc/default-tree' : null,
      }],
      rowCount: 1,
      command: 'SELECT', oid: 0, fields: [],
    }),
  } as Queryable;
}

describe('tree migration gate', () => {
  it('allows only pre-cutover null and a complete tree with a selected pin', async () => {
    await expect(assertTreeMigrationReady('tree', db(null))).resolves.toBeUndefined();
    await expect(assertTreeMigrationReady('tree', db('complete', true))).resolves.toBeUndefined();
  });

  it.each(['pending', 'running', 'failed'])('returns retryable 503 for %s', async (state) => {
    const error = await assertTreeMigrationReady('tree', db(state)).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TreeMigrationRequired);
    expect(error).toMatchObject({status: 503, code: 'TreeMigrationRequired', retryAfter: 30});
    const headers = new Map<string, string>();
    setTreeMigrationErrorHeaders(error, (name, value) => headers.set(name, value));
    expect(headers.get('Retry-After')).toBe('30');
  });

  it('returns non-retryable 503 for unrepresentable evidence without a pin', async () => {
    const error = await assertTreeMigrationReady('tree', db('unrepresentable')).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TreeMigrationUnrepresentable);
    expect(error).toMatchObject({status: 503, code: 'TreeMigrationUnrepresentable'});
    expect((error as TreeMigrationUnrepresentable).message).toMatch(/service repair/i);
    const headers = new Map<string, string>();
    setTreeMigrationErrorHeaders(error, (name, value) => headers.set(name, value));
    expect(headers.size).toBe(0);
  });

  it('fails closed on a partial complete pin and never exposes migration details', async () => {
    const error = await assertTreeMigrationReady('tree', db('complete', false)).catch((reason: unknown) => reason);
    expect(error).toMatchObject({status: 503, code: 'TreeMigrationRequired'});
    expect((error as Error).message).not.toContain('template');
    expect((error as Error).message).not.toContain('principal');
  });

  it('withholds migration audit events and diff hashes from every non-owner', () => {
    const documentId = '11111111-1111-4111-8111-111111111111';
    const otherTree = '22222222-2222-4222-8222-222222222222';
    const migrationAudit = {
      type: 'event', eventSeq: 1, documentId, treeVersion: 2,
      event: {type: 'tree.migration.applied', treeVersion: 2, diffHash: 'secret-diff', at: '2026-12-08T00:00:00.000Z'},
    } as never;
    const access = {
      role: 'owner' as const, bucket: 'default', prefix: '', actor: {id: 'document-owner', name: 'Document Owner'},
    };
    expect(allowTreeEventForRecipient(migrationAudit, access, documentId)).toBe(false);
    expect(allowTreeEventForRecipient(migrationAudit, {
      ...access, treeGrants: [{treeId: documentId, bucket: 'default', prefix: '', role: 'viewer' as const}],
    }, documentId)).toBe(false);
    expect(allowTreeEventForRecipient(migrationAudit, {
      ...access, treeGrants: [{treeId: otherTree, bucket: 'default', prefix: '', role: 'owner' as const}],
    }, documentId)).toBe(false);
    expect(allowTreeEventForRecipient(migrationAudit, {
      ...access, treeGrants: [{treeId: documentId, bucket: 'default', prefix: '', role: 'owner' as const}],
    }, documentId)).toBe(true);
    expect(allowTreeEventForRecipient(migrationAudit, {...access, wildcard: true as const}, documentId)).toBe(true);
    expect(allowTreeEventForRecipient({
      type: 'event', eventSeq: 2, documentId, treeVersion: 3,
      event: {type: 'tree.changed', treeVersion: 3, at: '2026-12-08T00:00:00.000Z'},
    }, access, documentId)).toBe(true);
  });

  it('returns no-tree to the caller without treating an absent tree as migrated', async () => {
    const absent = {
      query: async () => ({rows: [], rowCount: 0}),
    } as unknown as Queryable;
    await expect(assertTreeMigrationReady('missing', absent)).resolves.toBeUndefined();
  });
});
