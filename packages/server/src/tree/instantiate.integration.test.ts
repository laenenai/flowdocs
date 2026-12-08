// Must stay first: it selects the disposable test DB and local encryption key
// before any module initializes the shared environment or pool.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {signDevToken} from '../auth-dev.js';
import {listDocuments, pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import {
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus, type TreeNotification} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadTreeRows} from './tree-db.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const owner = {id: 'tree-owner', name: 'Tree Owner'};
const actor = {id: 'actual-caller', name: 'Actual Caller'};
const run = randomUUID();
const hosts: TreeHostRegistry = {
  has: (type) => type === 'tasks',
  validateConfig: () => undefined,
};
let nested: TemplateRecord;
let selected: TemplateRecord;
let emptyTree: TemplateRecord;
const treeIds: string[] = [];

function emptyManifest(id = `test/empty-${run}`): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 3,
    kind: 'tree',
    id,
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Empty tree',
    acl: {owner: {label: 'Owner', capabilities: [...OWNER]}},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'none',
      minChildren: 0, maxChildren: null, renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {kind: 'document'}}},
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

function richManifest(): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    ...emptyManifest(`test/rich-${run}`),
    sectionTypes: {
      document: {
        label: 'Document',
        content: {kind: 'document', template: {id: nested.templateId, version: nested.version}},
      },
      work: {
        label: 'Work',
        content: {
          kind: 'host', hostType: 'tasks', hostConfig: {view: 'board'},
          hostRoleExpectations: {read: ['member']},
        },
        hostTypes: ['tasks'],
      },
    },
    tree: {
      root: {
        ...emptyManifest().tree.root,
        children: [{
          key: 'work', type: 'work', label: {en: 'Work', ar: 'عمل'},
          authoring: {presence: 'required'}, children: [],
        }],
      },
    },
  }, hosts);
}

async function startedBus() {
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const notifications: TreeNotification[] = [];
  bus.subscribe((entry) => notifications.push(entry));
  return {bus, notifications};
}

async function createRichTree(id = randomUUID()) {
  const {bus, notifications} = await startedBus();
  const result = await instantiateTree({
    id, bucket: 'default', key: `tree-integration/${run}/${id}`,
    title: 'Rich project', owner, actor, template: selected,
    hostRegistry: hosts, bus,
  });
  treeIds.push(id);
  return {result, notifications};
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  nested = await publishTemplate({
    manifest: {
      schema: 1,
      id: `test/nested-${run}`,
      version: '2.1.0',
      defaultLocale: 'en',
      label: 'Nested narrative',
      approval: {mode: 'single', role: 'reviewer'},
      blocks: [{
        key: 'body', type: 'paragraph', label: 'Body', required: true,
        instructions: 'Add the narrative.',
      }],
      checks: [],
    },
    scope: 'deployment',
  });
  selected = await publishTemplate({manifest: richManifest(), scope: 'deployment'});
  emptyTree = await publishTemplate({manifest: emptyManifest(), scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    const documentPattern = treeIds.map((id) => `.flowdoc-tree/${id}/%`);
    await pool.query(
      `DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])`,
      [treeIds],
    );
    await pool.query(
      `DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])`,
      [treeIds],
    );
    await pool.query(
      `DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])`,
      [treeIds],
    );
    await pool.query(
      `DELETE FROM document_nodes WHERE document_id = ANY($1::text[])`,
      [treeIds],
    );
    await pool.query(
      `DELETE FROM document_trees WHERE document_id = ANY($1::text[])`,
      [treeIds],
    );
    await pool.query(
      `DELETE FROM documents
        WHERE id = ANY($1::text[])
           OR (key LIKE ANY($2::text[]) AND bucket = 'default')`,
      [treeIds, documentPattern],
    );
    await pool.query('DELETE FROM templates WHERE template_id LIKE $1', [`test/%${run}`]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('instantiateTree integration', () => {
  it('creates exact nested content and host descriptors in one durable version', async () => {
    const {result, notifications} = await createRichTree();

    expect(result).toMatchObject({
      treeVersion: 1,
      template: {
        id: selected.templateId, version: selected.version,
        manifestHash: selected.manifestHash,
      },
    });
    expect(Object.keys(result.placementMap).sort()).toEqual(['root', 'work']);
    const rows = await loadTreeRows(result.document.id);
    expect(rows.map((row) => row.placementKey)).toEqual(['root', 'work']);
    expect(rows[0]?.position).toBe(0);
    expect(rows[1]?.position).toBe(0);
    expect(rows[0]?.content).toEqual({
      kind: 'document',
      template: {
        id: nested.templateId, version: nested.version,
        manifestHash: nested.manifestHash,
      },
    });
    expect(rows[1]?.contentDocumentId).toBeNull();
    expect(rows[1]?.content).toEqual({
      kind: 'host', hostType: 'tasks', hostConfig: {view: 'board'},
      hostRoleExpectations: {read: ['member']},
    });

    const documents = await pool.query<{
      id: string; key: string; title: string; created_by: string;
      template_id: string | null; template_version: string | null;
    }>(
      `SELECT id, key, title, created_by, template_id, template_version
         FROM documents WHERE id = ANY($1::text[]) ORDER BY key`,
      [[result.document.id, rows[0]!.contentDocumentId]],
    );
    expect(documents.rows).toHaveLength(2);
    const content = documents.rows.find((row) => row.id === rows[0]?.contentDocumentId);
    expect(content).toMatchObject({
      key: `.flowdoc-tree/${result.document.id}/${rows[0]?.id}`,
      title: 'Root', created_by: owner.id,
      template_id: nested.templateId, template_version: nested.version,
    });
    expect(result.document.title).toBe('Rich project');

    const history = await pool.query<{document_id: string; actor_id: string; summary: string}>(
      `SELECT document_id, actor_id, summary FROM document_versions
        WHERE document_id = ANY($1::text[])`,
      [[result.document.id, rows[0]!.contentDocumentId]],
    );
    expect(history.rows).toHaveLength(2);
    expect(history.rows.every((row) => row.actor_id === actor.id)).toBe(true);

    const audit = await pool.query<{
      type: string; actor_id: string; source: string; snapshot: {schema: number};
    }>(
      `SELECT e.type, e.actor_id, s.source, s.snapshot
         FROM document_tree_events e
         JOIN document_tree_snapshots s
           ON s.document_id = e.document_id AND s.tree_version = e.tree_version
        WHERE e.document_id = $1`,
      [result.document.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      type: 'tree.instantiated', actor_id: actor.id, source: 'instantiate',
      snapshot: {schema: 2, source: 'instantiate', policySource: 'pinned-template'},
    });
    expect(notifications).toEqual([{
      documentId: result.document.id, eventSeq: expect.any(Number), treeVersion: 1,
    }]);

    const markers = await pool.query(
      `SELECT 1 FROM document_tree_content WHERE tree_document_id = $1`,
      [result.document.id],
    );
    expect(markers.rowCount).toBe(1);
    const ordinary = await listDocuments();
    expect(ordinary.some((entry) => entry.id === result.document.id)).toBe(true);
    expect(ordinary.some((entry) => entry.id === rows[0]?.contentDocumentId)).toBe(false);
  });

  it('creates the default selection through unmocked HTTP and the real compiler', async () => {
    const builtIns = await ensureBuiltInTreeTemplates();
    const {bus} = await startedBus();
    const app = createApi(
      {closeConnections: vi.fn()} as never,
      {recordCreated: vi.fn()} as never,
      {treeBus: bus},
    );
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    try {
      const address = server.address() as AddressInfo;
      const token = await signDevToken({
        bucket: 'default', prefix: '', role: 'owner', name: 'Tree HTTP Owner',
      });
      const response = await fetch(
        `http://127.0.0.1:${address.port}/api/buckets/default/documents`,
        {
          method: 'POST',
          headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
          body: JSON.stringify({kind: 'tree', title: `HTTP tree ${run}`}),
        },
      );
      const body = await response.json() as {
        document: {id: string};
        rootId: string;
        treeVersion: number;
        template: {id: string; version: string; manifestHash: string};
        placementMap: Record<string, string>;
      };
      expect(response.status, JSON.stringify(body)).toBe(201);
      treeIds.push(body.document.id);
      expect(body.treeVersion).toBe(1);
      expect(body.template).toEqual({
        id: builtIns.defaultTree.templateId,
        version: builtIns.defaultTree.version,
        manifestHash: builtIns.defaultTree.manifestHash,
      });
      expect(body.placementMap).toEqual({root: body.rootId});

      const rows = await loadTreeRows(body.document.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: body.rootId,
        parentId: null,
        content: {kind: 'document', template: null},
        placementKey: 'root',
        sectionTypeKey: 'document',
      });
      expect(rows[0]?.contentDocumentId).toEqual(expect.any(String));
      const content = await pool.query(
        `SELECT key, created_by FROM documents WHERE id = $1`,
        [rows[0]!.contentDocumentId],
      );
      expect(content.rows[0]).toEqual({
        key: `.flowdoc-tree/${body.document.id}/${body.rootId}`,
        created_by: 'dev:Tree HTTP Owner',
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await bus.stop();
    }
  });

  it('normalizes optional selections before any reserved-key writes', async () => {
    const id = randomUUID();
    const {bus} = await startedBus();
    await expect(instantiateTree({
      id, bucket: 'default', key: `tree-integration/${run}/${id}`,
      title: 'Invalid', owner, actor, template: emptyTree,
      includePlacements: ['unknown'], bus,
    })).rejects.toThrow(/unknown|selection/i);
    treeIds.push(id);
    const documents = await pool.query(
      `SELECT 1 FROM documents WHERE id = $1 OR key LIKE $2`,
      [id, `.flowdoc-tree/${id}/%`],
    );
    expect(documents.rows).toEqual([]);
  });

  for (const table of [
    'documents',
    'document_keys',
    'document_versions',
    'document_trees',
    'document_tree_content',
    'document_nodes',
    'document_tree_events',
    'document_tree_snapshots',
  ]) {
    it(`leaves no partial state when ${table} insertion fails`, async () => {
      const id = randomUUID();
      const functionName = `fail_instantiate_${randomUUID().replaceAll('-', '_')}`;
      const triggerName = `${functionName}_trigger`;
      const treePattern = `.flowdoc-tree/${id}/%`;
      await pool.query(
        `CREATE FUNCTION ${functionName}() RETURNS trigger AS $$
         BEGIN
           IF TG_TABLE_NAME = 'documents' THEN
             IF NEW.id = '${id}' OR NEW.key LIKE '${treePattern}' THEN
               RAISE EXCEPTION 'induced ${table} failure';
             END IF;
           ELSIF TG_TABLE_NAME = 'document_trees'
              OR TG_TABLE_NAME = 'document_nodes'
              OR TG_TABLE_NAME = 'document_tree_events'
              OR TG_TABLE_NAME = 'document_tree_snapshots' THEN
             IF NEW.document_id = '${id}' THEN
               RAISE EXCEPTION 'induced ${table} failure';
             END IF;
           ELSIF TG_TABLE_NAME = 'document_tree_content' THEN
             IF NEW.tree_document_id = '${id}' THEN
               RAISE EXCEPTION 'induced ${table} failure';
             END IF;
           ELSE
             IF EXISTS (
               SELECT 1 FROM documents d
                WHERE d.id = NEW.document_id
                  AND (d.id = '${id}' OR d.key LIKE '${treePattern}')
             ) THEN
               RAISE EXCEPTION 'induced ${table} failure';
             END IF;
           END IF;
           RETURN NEW;
         END;
         $$ LANGUAGE plpgsql`,
      );
      await pool.query(
        `CREATE TRIGGER ${triggerName} BEFORE INSERT ON ${table}
         FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
      );
      const {bus, notifications} = await startedBus();
      try {
        await expect(instantiateTree({
          id, bucket: 'default', key: `tree-integration/${run}/${id}`,
          title: 'Rollback', owner, actor, template: emptyTree, bus,
        })).rejects.toThrow(`induced ${table} failure`);

        const remaining = await pool.query(
          `SELECT
             (SELECT count(*) FROM documents
               WHERE id = '${id}' OR key LIKE '${treePattern}') AS documents,
             (SELECT count(*) FROM document_nodes WHERE document_id = '${id}') AS nodes,
             (SELECT count(*) FROM document_tree_events WHERE document_id = '${id}') AS events,
             (SELECT count(*) FROM document_tree_snapshots WHERE document_id = '${id}') AS snapshots,
             (SELECT count(*) FROM document_tree_content WHERE tree_document_id = '${id}') AS markers`,
        );
        expect(remaining.rows[0]).toEqual({
          documents: '0', nodes: '0', events: '0', snapshots: '0', markers: '0',
        });
        expect(notifications).toEqual([]);
      } finally {
        await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON ${table}`);
        await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      }
    });
  }
});
