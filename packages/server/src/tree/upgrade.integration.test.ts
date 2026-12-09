import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';

const run = randomUUID();
const actor: Actor = {id: 'upgrade-actor', name: 'Upgrade Actor'};
const claims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const documents = new Set<string>();
const templateIds = new Set<string>();
let current: TemplateRecord;
let target: TemplateRecord;

function manifest(version: string, withAppendix: boolean): TreeTemplateManifest {
  const id = `test/upgrade-${run}`;
  templateIds.add(id);
  return {
    schema: 1,
    kind: 'tree',
    id,
    version,
    defaultLocale: 'en',
    label: 'Upgrade tree',
    acl: {
      owner: {
        label: 'Owner',
        capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
      },
    },
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {
      section: {
        label: 'Section',
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
      details: {
        label: 'Details',
        content: {kind: 'document'},
        blocks: [{
          key: 'items',
          type: 'table',
          label: 'Items',
          required: true,
          instructions: 'List the items.',
          table: {columns: ['Item', 'Owner']},
        }],
        checks: [],
        review: 'none',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'section',
        label: 'Root',
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: withAppendix ? [{
          key: 'appendix',
          type: 'details',
          label: 'Appendix',
          authoring: {presence: 'required'},
          children: [],
        }] : [],
      },
    },
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  current = await publishTemplate({
    manifest: manifest('1.0.0', false),
    scope: 'deployment',
  });
  target = await publishTemplate({
    manifest: manifest('1.1.0', true),
    scope: 'deployment',
  });
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const ids = [...documents];
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [ids],
  );
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
    [...ids, ...content.rows.map((row) => row.content_document_id)],
  ]);
  await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[...templateIds]]);
  await pool.end();
});

async function tree(): Promise<{documentId: string; rootId: string; bus: MemoryTreeEventBus}> {
  const documentId = randomUUID();
  documents.add(documentId);
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-upgrade/${documentId}`,
    title: 'Upgrade tree',
    owner: actor,
    actor,
    template: current,
    bus,
  });
  return {documentId, rootId: created.rootId, bus};
}

describe.skipIf(!TEST_DATABASE_URL)('tree template upgrade', () => {
  it('seeds section block rows for a newly added structured section', async () => {
    const {documentId, bus} = await tree();
    const preview = await previewTreeTemplate({
      documentId,
      templateVersion: target.version,
      claims,
    });
    const applied = await applyTreeTemplate({
      documentId,
      templateVersion: target.version,
      planHash: preview.planHash,
      baseVersion: 1,
      actor,
      claims,
      bus,
    });
    await bus.stop();

    expect(applied.treeVersion).toBe(2);
    const added = await pool.query<{id: string}>(
      `SELECT id FROM document_nodes
        WHERE document_id = $1 AND placement_key = 'appendix'`,
      [documentId],
    );
    expect(added.rows).toHaveLength(1);
    const blocks = await pool.query<{block_key: string}>(
      `SELECT block_key FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 ORDER BY ordinal`,
      [documentId, added.rows[0]!.id],
    );
    expect(blocks.rows.map((row) => row.block_key)).toEqual(['items']);

    const snapshot = await pool.query<{
      snapshot: {nodes: Array<{id: string; blocks: Array<{blockKey: string}>}>};
    }>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 2`,
      [documentId],
    );
    expect(snapshot.rows[0]?.snapshot.nodes.find(
      (node) => node.id === added.rows[0]!.id,
    )?.blocks.map((block) => block.blockKey)).toEqual(['items']);
  });

  it('rejects a stale plan hash without changing the tree', async () => {
    const {documentId, bus} = await tree();
    await expect(applyTreeTemplate({
      documentId,
      templateVersion: target.version,
      planHash: 'sha256:deadbeef',
      baseVersion: 1,
      actor,
      claims,
      bus,
    })).rejects.toMatchObject({code: 'TreeTemplateUpgradePlanConflict'});
    await bus.stop();
    expect(await pool.query(
      `SELECT tree_version FROM document_trees WHERE document_id = $1`,
      [documentId],
    )).toMatchObject({rows: [{tree_version: '1'}]});
  });
});
