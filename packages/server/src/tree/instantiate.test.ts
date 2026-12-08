import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  clearDocumentKeyCache: vi.fn(),
  connect: vi.fn(),
  createDocumentKey: vi.fn(),
  encryptWithKey: vi.fn(),
  getExactTemplate: vi.fn(),
  insertVersionAt: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({pool: {connect: mocks.connect}}));
vi.mock('../crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../crypto.js')>();
  return {
    ...actual,
    clearDocumentKeyCache: mocks.clearDocumentKeyCache,
    createDocumentKey: mocks.createDocumentKey,
    encryptWithKey: mocks.encryptWithKey,
  };
});
vi.mock('../history-db.js', () => ({insertVersionAt: mocks.insertVersionAt}));
vi.mock('../templates/db.js', () => ({getExactTemplate: mocks.getExactTemplate}));

import {parseTreeTemplateManifest, type TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {templateManifestHash} from '../templates/validate.js';
import type {TreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const TREE_ID = '11111111-1111-4111-8111-111111111111';
const owner = {id: 'owner-1', name: 'Tree Owner'};
const actor = {id: 'caller-1', name: 'Actual Caller'};

function manifest(content?: TreeTemplateManifest['sectionTypes'][string]['content']): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 3,
    kind: 'tree',
    id: 'acme/tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Tree',
    acl: {owner: {label: 'Owner', capabilities: [...OWNER]}},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'none',
      minChildren: 0, maxChildren: null, renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {
      document: {label: 'Document', content: content ?? {kind: 'document'}},
    },
    tree: {
      root: {
        key: 'root', type: 'document', label: 'Root',
        authoring: {
          presence: 'required', removal: 'forbid', addChildren: 'none',
          minChildren: 0, maxChildren: null, renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [],
      },
    },
  });
}

function record(value = manifest()): TemplateRecord {
  return {
    templateId: value.id,
    version: value.version,
    scope: 'deployment',
    bucket: null,
    status: 'published',
    label: value.label,
    manifest: value,
    manifestHash: templateManifestHash(value),
    schemaVersion: 3,
    createdBy: 'ops',
    createdAt: '2026-12-07T00:00:00.000Z',
    publishedAt: '2026-12-07T00:00:00.000Z',
  };
}

function makeClient(onQuery?: (sql: string) => void) {
  const statements: Array<{sql: string; params: unknown[]}> = [];
  const client = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({sql, params});
      onQuery?.(sql);
      if (sql.startsWith('INSERT INTO documents')) {
        const now = new Date('2026-12-08T00:00:00.000Z');
        return {rowCount: 1, rows: [{
          id: params[0], bucket: params[1], key: params[2], title: params[3],
          created_at: now, updated_at: now,
        }]};
      }
      if (sql.includes('INSERT INTO document_tree_events')) {
        return {rowCount: 1, rows: [{event_seq: '41', created_at: new Date('2026-12-08T00:00:00.000Z')}]};
      }
      return {rowCount: 1, rows: []};
    }),
    release: vi.fn(),
  };
  return {client, statements};
}

function bus(): TreeEventBus & {publish: ReturnType<typeof vi.fn>} {
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
    publish: vi.fn(async () => undefined),
  };
}

function input(template: TemplateRecord, eventBus: TreeEventBus) {
  return {
    id: TREE_ID,
    bucket: 'acme',
    key: 'trees/project',
    title: 'Project',
    owner,
    actor,
    template,
    bus: eventBus,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createDocumentKey.mockResolvedValue({
    dek: Buffer.alloc(32, 4),
    wrapped: {wrapped: 'wrapped', keyVersion: 1, provider: 'local'},
  });
  mocks.encryptWithKey.mockReturnValue({
    ciphertext: Buffer.from('ciphertext'), nonce: Buffer.from('nonce'), tag: Buffer.from('tag'),
  });
  mocks.insertVersionAt.mockResolvedValue(1);
  mocks.getExactTemplate.mockImplementation(async () => record());
});

describe('instantiateTree', () => {
  it('writes owner-owned documents, caller history, one instantiate version, and publishes after commit', async () => {
    const {client, statements} = makeClient();
    mocks.connect.mockResolvedValue(client);
    const eventBus = bus();

    const result = await instantiateTree(input(record(), eventBus));

    expect(result.treeVersion).toBe(1);
    expect(result.rootId).toBe(result.placementMap.root);
    expect(result.template).toEqual({
      id: 'acme/tree', version: '1.0.0', manifestHash: record().manifestHash,
    });
    expect(mocks.getExactTemplate).toHaveBeenCalledWith('acme/tree', '1.0.0', {
      bucket: 'acme', statuses: ['published'], db: client,
    });
    expect(mocks.insertVersionAt).toHaveBeenCalledTimes(2);
    for (const call of mocks.insertVersionAt.mock.calls) {
      expect(call.slice(0, 4)).toEqual([
        expect.any(String), actor, [actor], 'Document created',
      ]);
      expect(call[6]).toBeUndefined();
      expect(call[7]).toBe(client);
    }
    const documents = statements.filter(({sql}) => sql.startsWith('INSERT INTO documents'));
    expect(documents).toHaveLength(2);
    expect(documents[0]?.params.slice(0, 4)).toEqual([
      TREE_ID, 'acme', 'trees/project', 'Project',
    ]);
    expect(documents[1]?.params[2]).toMatch(/^\.flowdoc-tree\//);
    const treeInsert = statements.find(({sql}) => sql.includes('INSERT INTO document_trees'));
    expect(treeInsert?.params).toEqual([
      TREE_ID, 'acme/tree', '1.0.0', record().manifestHash, 'complete',
    ]);
    const snapshots = statements.filter(({sql}) => sql.includes('INSERT INTO document_tree_snapshots'));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.params[2]).toBe('instantiate');
    expect(statements.at(-1)?.sql).toBe('COMMIT');
    expect(eventBus.publish).toHaveBeenCalledWith({documentId: TREE_ID, eventSeq: 41, treeVersion: 1});
    expect(eventBus.publish.mock.invocationCallOrder[0]).toBeGreaterThan(
      client.query.mock.invocationCallOrder[statements.length - 1]!,
    );
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rejects schema-3 nested content before writes', async () => {
    const tree = record(manifest({
      kind: 'document', template: {id: 'acme/nested', version: '1.0.0'},
    }));
    mocks.getExactTemplate
      .mockResolvedValueOnce(tree)
      .mockResolvedValueOnce(record(manifest()));
    const {client, statements} = makeClient();
    mocks.connect.mockResolvedValue(client);

    await expect(instantiateTree(input(tree, bus()))).rejects.toThrow(/nested|document template|schema-3/i);

    expect(statements.some(({sql}) => sql.startsWith('INSERT INTO documents'))).toBe(false);
    expect(statements.at(-1)?.sql).toBe('ROLLBACK');
    expect(mocks.insertVersionAt).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back and does not publish when node insertion fails', async () => {
    const {client, statements} = makeClient((sql) => {
      if (sql.includes('INSERT INTO document_nodes')) throw new Error('node failed');
    });
    mocks.connect.mockResolvedValue(client);
    const eventBus = bus();

    await expect(instantiateTree(input(record(), eventBus))).rejects.toThrow('node failed');

    expect(statements.some(({sql}) => sql === 'ROLLBACK')).toBe(true);
    expect(statements.some(({sql}) => sql === 'COMMIT')).toBe(false);
    expect(eventBus.publish).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
