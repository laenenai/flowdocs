import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  clearDocumentKeyCache: vi.fn(),
  connect: vi.fn(),
  createDocumentKey: vi.fn(),
  encryptWithKey: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({
  pool: {connect: mocks.connect, query: mocks.query},
}));

vi.mock('../crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../crypto.js')>();
  return {
    ...actual,
    clearDocumentKeyCache: mocks.clearDocumentKeyCache,
    createDocumentKey: mocks.createDocumentKey,
    encryptWithKey: mocks.encryptWithKey,
  };
});

import {createDocumentFromTemplate} from '../db.js';
import {KeyAlreadyExistsError} from '../types.js';
import {buildTemplateState} from './instantiate.js';
import type {TemplateManifest, TemplateRecord} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const DEK = Buffer.alloc(32, 7);
const BLOB = {
  ciphertext: Buffer.from('ciphertext'),
  nonce: Buffer.from('nonce'),
  tag: Buffer.from('tag'),
};
const CREATED_AT = new Date('2026-12-06T10:00:00.000Z');

const MANIFEST: TemplateManifest = {
  schema: 1,
  id: 'controlled-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {
      key: 'purpose',
      type: 'heading',
      level: 1,
      label: {en: 'Purpose'},
      required: true,
      instructions: {en: 'State why this policy exists.'},
    },
    {
      key: 'scope',
      type: 'paragraph',
      label: {en: 'Scope'},
      required: true,
    },
  ],
  checks: [],
};

function template(): TemplateRecord {
  return {
    templateId: MANIFEST.id,
    version: MANIFEST.version,
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: MANIFEST.label,
    manifest: MANIFEST,
    manifestHash: 'hash',
    schemaVersion: 1,
    createdBy: 'ops',
    createdAt: '2026-12-06T09:00:00.000Z',
    publishedAt: '2026-12-06T09:00:00.000Z',
  };
}

function documentRow() {
  return {
    id: DOCUMENT_ID,
    bucket: 'acme',
    key: 'policies/controlled',
    title: 'Controlled policy',
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  };
}

function makeClient(
  onQuery?: (sql: string, params: unknown[]) => void,
) {
  const statements: Array<{sql: string; params: unknown[]}> = [];
  const client = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({sql, params});
      onQuery?.(sql, params);
      if (sql.startsWith('INSERT INTO documents')) {
        return {rowCount: 1, rows: [documentRow()]};
      }
      return {rowCount: 1, rows: []};
    }),
    release: vi.fn(),
  };
  return {client, statements};
}

function callCreate(blocksAndState = buildTemplateState(MANIFEST)) {
  return createDocumentFromTemplate({
    id: DOCUMENT_ID,
    bucket: 'acme',
    key: 'policies/controlled',
    title: 'Controlled policy',
    template: template(),
    blocks: blocksAndState.blocks,
    state: blocksAndState.state,
    createdBy: 'user_123',
    createdByName: 'Ada Lovelace',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createDocumentKey.mockResolvedValue({
    dek: DEK,
    wrapped: {wrapped: 'wrapped-dek', keyVersion: 3, provider: 'local'},
  });
  mocks.encryptWithKey.mockReturnValue(BLOB);
});

describe('createDocumentFromTemplate', () => {
  it('inserts the document and every block row in one transaction', async () => {
    const {blocks, sections, state} = buildTemplateState(MANIFEST);
    const {client, statements} = makeClient();
    mocks.connect.mockResolvedValue(client);

    const document = await callCreate({blocks, sections, state});

    expect(document).toEqual({
      address: 'acme/policies/controlled',
      bucket: 'acme',
      createdAt: '2026-12-06T10:00:00.000Z',
      id: DOCUMENT_ID,
      key: 'policies/controlled',
      title: 'Controlled policy',
      updatedAt: '2026-12-06T10:00:00.000Z',
    });
    expect(mocks.createDocumentKey).toHaveBeenCalledWith(DOCUMENT_ID);
    expect(mocks.encryptWithKey).toHaveBeenCalledWith(
      DEK,
      Buffer.from(state),
      expect.any(Buffer),
    );

    expect(statements[0]?.sql).toBe('BEGIN');
    const documentInsert = statements[1]!;
    expect(documentInsert.sql).toContain('INSERT INTO documents');
    expect(documentInsert.sql).toContain('template_id');
    expect(documentInsert.sql).toContain('template_version');
    expect(documentInsert.sql).toContain('created_by');
    expect(documentInsert.params).toEqual([
      DOCUMENT_ID,
      'acme',
      'policies/controlled',
      'Controlled policy',
      BLOB.ciphertext,
      expect.any(String),
      BLOB.nonce,
      BLOB.tag,
      'controlled-policy',
      '1.0.0',
      'user_123',
      'Ada Lovelace',
    ]);

    expect(statements[2]?.sql).toContain('INSERT INTO document_keys');
    expect(statements[2]?.params).toEqual([
      DOCUMENT_ID,
      'wrapped-dek',
      3,
      'local',
    ]);

    const blockInserts = statements.filter((statement) =>
      statement.sql.includes('INSERT INTO document_blocks'),
    );
    expect(blockInserts).toHaveLength(blocks.length);
    expect(blockInserts.map((statement) => statement.params)).toEqual(
      blocks.map((block) => [
        DOCUMENT_ID,
        block.blockId,
        block.positionKey,
        block.blockType,
        block.ordinal,
        block.required,
        JSON.stringify(block.label),
        block.instructions === null
          ? null
          : JSON.stringify(block.instructions),
      ]),
    );

    expect(statements.at(-1)?.sql).toBe('COMMIT');
    expect(
      statements.some((statement) => statement.sql === 'ROLLBACK'),
    ).toBe(false);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back the whole insert when a block row fails', async () => {
    let blockInserts = 0;
    const {client, statements} = makeClient((sql) => {
      if (sql.includes('INSERT INTO document_blocks')) {
        blockInserts += 1;
        if (blockInserts === 2) {
          throw new Error('block insert failed');
        }
      }
    });
    mocks.connect.mockResolvedValue(client);

    await expect(callCreate()).rejects.toThrow('block insert failed');

    expect(
      statements.some(
        (statement) => statement.sql.startsWith('INSERT INTO documents'),
      ),
    ).toBe(true);
    expect(
      statements.some((statement) => statement.sql === 'ROLLBACK'),
    ).toBe(true);
    expect(
      statements.some((statement) => statement.sql === 'COMMIT'),
    ).toBe(false);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('maps a bucket/key collision to KeyAlreadyExistsError', async () => {
    const {client, statements} = makeClient((sql) => {
      if (sql.startsWith('INSERT INTO documents')) {
        throw Object.assign(new Error('duplicate key'), {
          code: '23505',
          constraint: 'documents_bucket_key_idx',
        });
      }
    });
    mocks.connect.mockResolvedValue(client);

    await expect(callCreate()).rejects.toBeInstanceOf(KeyAlreadyExistsError);

    expect(
      statements.some((statement) => statement.sql === 'ROLLBACK'),
    ).toBe(true);
    expect(
      statements.some(
        (statement) => statement.sql.includes('INSERT INTO document_blocks'),
      ),
    ).toBe(false);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
