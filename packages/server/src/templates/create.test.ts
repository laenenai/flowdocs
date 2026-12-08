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
import type {
  DocumentTemplateManifest,
  Schema1DocumentTemplateManifest,
  Schema2DocumentTemplateManifest,
  TemplateRecord,
} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const DEK = Buffer.alloc(32, 7);
const BLOB = {
  ciphertext: Buffer.from('ciphertext'),
  nonce: Buffer.from('nonce'),
  tag: Buffer.from('tag'),
};
const CREATED_AT = new Date('2026-12-06T10:00:00.000Z');

const MANIFEST: Schema1DocumentTemplateManifest = {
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

// Raw schema-2 fixture: ACL capabilities use the authoring vocabulary
// (`edit`); `parseTemplateManifest` normalizes them to `write`.
const SCHEMA2_MANIFEST: Schema2DocumentTemplateManifest = {
  schema: 2,
  id: 'controlled-policy',
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget, assumptions, and financial risks.'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {
      key: 'legal',
      label: {en: 'Legal'},
      instructions: {en: 'Jurisdiction, obligations, and approvals.'},
    },
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['edit']},
    },
    'legal-person': {
      label: {en: 'Legal counsel'},
      sections: {legal: ['edit']},
    },
  },
  blocks: [
    {
      key: 'budget',
      section: 'finance',
      type: 'table',
      required: true,
      readonly: true,
      label: {en: 'Budget'},
      instructions: {en: 'One row per cost centre.'},
      table: {columns: ['Cost centre', 'Amount']},
    },
    {
      key: 'assumptions',
      section: 'finance',
      type: 'paragraph',
      required: false,
      label: {en: 'Assumptions'},
      initialText: {en: 'Modeling notes'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      label: {en: 'Jurisdiction'},
      initialText: {en: 'Governing law'},
    },
  ],
  checks: [],
} as unknown as Schema2DocumentTemplateManifest;

function template(manifest: DocumentTemplateManifest = MANIFEST): TemplateRecord {
  return {
    templateId: manifest.id,
    version: manifest.version,
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: manifest.label,
    manifest,
    manifestHash: 'hash',
    schemaVersion: manifest.schema,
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

function callCreate(
  blocksAndState = buildTemplateState(MANIFEST),
  record: TemplateRecord = template(),
  client?: Parameters<typeof createDocumentFromTemplate>[0]['client'],
) {
  return createDocumentFromTemplate({
    id: DOCUMENT_ID,
    bucket: 'acme',
    key: 'policies/controlled',
    title: 'Controlled policy',
    template: record,
    sections: blocksAndState.sections,
    blocks: blocksAndState.blocks,
    state: blocksAndState.state,
    createdBy: 'user_123',
    createdByName: 'Ada Lovelace',
    client,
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
    expect(documentInsert.sql).toContain('template_schema_version');
    expect(documentInsert.sql).toContain('workflow_id');
    expect(documentInsert.sql).toContain('workflow_version');
    expect(documentInsert.sql).toContain('digest_version');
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
      1,
      null,
      null,
      1,
    ]);

    expect(statements[2]?.sql).toContain('INSERT INTO document_keys');
    expect(statements[2]?.params).toEqual([
      DOCUMENT_ID,
      'wrapped-dek',
      3,
      'local',
    ]);

    // A schema-1 document stays flat: no section rows at all.
    expect(
      statements.filter((statement) =>
        statement.sql.includes('INSERT INTO document_sections'),
      ),
    ).toEqual([]);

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
        null,
        false,
        false,
      ]),
    );

    expect(statements.at(-1)?.sql).toBe('COMMIT');
    expect(
      statements.some((statement) => statement.sql === 'ROLLBACK'),
    ).toBe(false);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('joins a caller-owned transaction without committing or releasing the client', async () => {
    const {client, statements} = makeClient();

    await callCreate(buildTemplateState(MANIFEST), template(), client as never);

    expect(mocks.connect).not.toHaveBeenCalled();
    expect(statements.some(({sql}) => sql === 'BEGIN')).toBe(false);
    expect(statements.some(({sql}) => sql === 'COMMIT')).toBe(false);
    expect(statements.some(({sql}) => sql.includes('INSERT INTO documents'))).toBe(true);
    expect(client.release).not.toHaveBeenCalled();
  });

  it('persists sections and block lock columns for a schema-2 template', async () => {
    const built = buildTemplateState(SCHEMA2_MANIFEST);
    const {client, statements} = makeClient();
    mocks.connect.mockResolvedValue(client);

    await callCreate(built, template(SCHEMA2_MANIFEST));

    const documentInsert = statements.find((statement) =>
      statement.sql.startsWith('INSERT INTO documents'),
    )!;
    // template_schema_version, workflow_id, workflow_version, digest_version
    expect(documentInsert.params.slice(12)).toEqual([
      2,
      'flowdoc/single-review',
      1,
      2,
    ]);

    const sectionInserts = statements.filter((statement) =>
      statement.sql.includes('INSERT INTO document_sections'),
    );
    expect(sectionInserts.map((statement) => statement.params)).toEqual(
      built.sections.map((section) => [
        DOCUMENT_ID,
        section.key,
        section.ordinal,
        JSON.stringify(section.label),
        section.instructions === null
          ? null
          : JSON.stringify(section.instructions),
        section.lockOverrideRoles === null
          ? null
          : JSON.stringify(section.lockOverrideRoles),
      ]),
    );
    expect(sectionInserts.map((statement) => statement.params.slice(1, 3))).toEqual(
      [
        ['finance', 0],
        ['legal', 1],
      ],
    );

    const blockInserts = statements.filter((statement) =>
      statement.sql.includes('INSERT INTO document_blocks'),
    );
    expect(blockInserts).toHaveLength(built.blocks.length);
    // section_key, readonly, locked: the lone readonly block starts locked.
    expect(blockInserts.map((statement) => statement.params.slice(8))).toEqual([
      ['finance', true, true],
      ['finance', false, false],
      ['legal', false, false],
    ]);
    // Per-section ordinals from instantiation are preserved on the rows.
    expect(blockInserts.map((statement) => statement.params[4])).toEqual([
      0, 1, 0,
    ]);
  });

  it('refuses a schema-2 template without a workflow before writing anything', async () => {
    const broken = template({
      ...SCHEMA2_MANIFEST,
      workflow: undefined,
    } as unknown as DocumentTemplateManifest);

    await expect(
      callCreate(buildTemplateState(SCHEMA2_MANIFEST), broken),
    ).rejects.toThrow(/workflow/i);
    expect(mocks.createDocumentKey).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('refuses schema-3 records before document persistence effects', async () => {
    const tree = template({
      ...MANIFEST,
      schema: 3,
      kind: 'tree',
    } as unknown as DocumentTemplateManifest);

    await expect(callCreate(buildTemplateState(MANIFEST), tree)).rejects.toThrow(
      /not document templates/i,
    );
    expect(mocks.createDocumentKey).not.toHaveBeenCalled();
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it('rolls back the whole insert when a section row fails', async () => {
    let sectionInserts = 0;
    const {client, statements} = makeClient((sql) => {
      if (sql.includes('INSERT INTO document_sections')) {
        sectionInserts += 1;
        if (sectionInserts === 2) {
          throw new Error('section insert failed');
        }
      }
    });
    mocks.connect.mockResolvedValue(client);

    await expect(
      callCreate(buildTemplateState(SCHEMA2_MANIFEST), template(SCHEMA2_MANIFEST)),
    ).rejects.toThrow('section insert failed');

    expect(
      statements.some((statement) => statement.sql === 'ROLLBACK'),
    ).toBe(true);
    expect(
      statements.some((statement) => statement.sql === 'COMMIT'),
    ).toBe(false);
    expect(
      statements.some((statement) =>
        statement.sql.includes('INSERT INTO document_blocks'),
      ),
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
