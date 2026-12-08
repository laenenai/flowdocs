import {readFileSync} from 'node:fs';

import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({
  pool: {query: mocks.query},
}));

import {splitSqlStatements} from '../migrations.js';
import {recordFlowdocTransfer} from './audit-db.js';

const MIGRATION_PATH = new URL(
  '../../../../migrations/0004_flowdoc_transfers.sql',
  import.meta.url,
);

beforeEach(() => {
  mocks.query.mockReset();
});

describe('recordFlowdocTransfer', () => {
  it('inserts one parameterized row with every audit column', async () => {
    await recordFlowdocTransfer({
      requestId: 'req-1',
      direction: 'export',
      status: 'success',
      documentId: 'doc-1',
      bucket: 'contracts',
      key: 'contract.flowdoc',
      actorId: 'user_1',
      profile: 'archive',
      includeHistory: true,
      formatVersion: 1,
      sourceRevision: 7,
      archiveSha256: 'abc123',
      byteSize: 1234,
      errorCode: null,
      warnings: ['history truncated at export; older versions absent'],
    });

    expect(mocks.query).toHaveBeenCalledTimes(2);
    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(sql).toContain('INSERT INTO flowdoc_transfers');
    for (const column of [
      'request_id',
      'direction',
      'status',
      'error_code',
      'document_id',
      'bucket',
      'key',
      'actor_id',
      'profile',
      'include_history',
      'format_version',
      'source_revision',
      'archive_sha256',
      'byte_size',
      'warnings',
    ]) {
      expect(sql).toContain(column);
    }
    expect((sql.match(/\$\d+/g) ?? []).length).toBe(15);
    expect(params).toEqual([
      'req-1',
      'export',
      'success',
      null,
      'doc-1',
      'contracts',
      'contract.flowdoc',
      'user_1',
      'archive',
      true,
      1,
      7,
      'abc123',
      1234,
      JSON.stringify(['history truncated at export; older versions absent']),
    ]);
    // Parameterized only: no value is ever interpolated into the SQL text.
    expect(sql).not.toContain('req-1');
    expect(sql).not.toContain('contracts');
    const [registrationSql,registrationParams] = mocks.query.mock.calls[1]!;
    expect(registrationSql).toContain('tree_register_artifact');
    expect(registrationParams).toEqual([
      // External exports block content destruction until backups retention
      // retires them; internal version/comment copies never do.
      'export-abc123','export','doc-1','backups','doc-1',true,expect.any(Date),
    ]);
  });

  it('accepts null where the schema allows it and serializes warnings', async () => {
    await recordFlowdocTransfer({
      requestId: 'req-2',
      direction: 'import',
      status: 'denied',
      documentId: null,
      bucket: 'contracts',
      key: null,
      actorId: 'user_2',
      profile: 'content',
      includeHistory: false,
      formatVersion: 1,
      sourceRevision: null,
      archiveSha256: null,
      byteSize: null,
      errorCode: 'AccessDenied',
      warnings: [],
    });

    const [, params] = mocks.query.mock.calls[0]!;
    expect(params).toEqual([
      'req-2',
      'import',
      'denied',
      'AccessDenied',
      null,
      'contracts',
      null,
      'user_2',
      'content',
      false,
      1,
      null,
      null,
      null,
      JSON.stringify([]),
    ]);
  });

  it('propagates database errors instead of swallowing them', async () => {
    mocks.query.mockRejectedValueOnce(new Error('audit insert failed'));
    await expect(
      recordFlowdocTransfer({
        requestId: 'req-3',
        direction: 'import',
        status: 'failure',
        documentId: null,
        bucket: 'contracts',
        key: 'k.flowdoc',
        actorId: 'user_1',
        profile: 'content',
        includeHistory: false,
        formatVersion: 1,
        sourceRevision: null,
        archiveSha256: 'def456',
        byteSize: 10,
        errorCode: 'InvalidManifest',
        warnings: [],
      }),
    ).rejects.toThrow('audit insert failed');
  });
});

describe('migrations/0004_flowdoc_transfers.sql', () => {
  const sql = readFileSync(MIGRATION_PATH, 'utf8');
  const statements = splitSqlStatements(sql);

  it('creates flowdoc_transfers with every audit column and CHECKs', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS flowdoc_transfers');
    for (const column of [
      'id',
      'request_id',
      'direction',
      'status',
      'error_code',
      'document_id',
      'bucket',
      'key',
      'actor_id',
      'profile',
      'include_history',
      'format_version',
      'source_revision',
      'archive_sha256',
      'byte_size',
      'warnings',
      'created_at',
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("direction IN ('export','import')");
    expect(sql).toContain("status IN ('success','failure','denied')");
    // Audit rows must survive document deletion: no foreign keys anywhere.
    expect(sql).not.toContain('REFERENCES');
  });

  it('creates flowdoc_imports with the columns Task 12 needs', () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS flowdoc_imports');
    for (const column of [
      'id',
      'actor_id',
      'idempotency_key',
      'bucket',
      'key',
      'document_id',
      'title',
      'profile',
      'include_history',
      'source_revision',
      'archive_sha256',
      'status',
      'error_code',
      'warnings',
      'created_at',
      'updated_at',
    ]) {
      expect(sql).toContain(column);
    }
    expect(sql).toContain("profile IN ('content','archive')");
    expect(sql).toContain("status IN ('staging','ready','failed')");
    expect(sql).toMatch(/title\s+text NOT NULL/);
    expect(sql).toMatch(/warnings\s+jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
  });

  it('creates the investigation, janitor, and idempotency indexes', () => {
    expect(sql).toContain('flowdoc_transfers_document_idx');
    expect(sql).toContain('(document_id, created_at DESC)');
    expect(sql).toContain('flowdoc_transfers_actor_idx');
    expect(sql).toContain('(actor_id, created_at DESC)');
    expect(sql).toContain('flowdoc_transfers_object_idx');
    expect(sql).toContain('(bucket, key, created_at DESC)');
    expect(sql).toContain('flowdoc_imports_status_idx');
    expect(sql).toContain('(status, updated_at)');
    expect(sql).toContain('flowdoc_imports_idempotency_idx');
    expect(sql).toContain('ON flowdoc_imports (actor_id, idempotency_key)');
    expect(sql).toContain('WHERE idempotency_key IS NOT NULL');
  });

  it('keeps every DDL statement idempotent for the versioned runner', () => {
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      if (/^CREATE\s+(TABLE|UNIQUE\s+INDEX|INDEX)\b/i.test(statement)) {
        expect(statement).toContain('IF NOT EXISTS');
      }
    }
  });
});
