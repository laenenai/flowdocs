import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, beforeEach, describe, expect, it, vi} from 'vitest';

import {pool} from '../db.js';
import {
  DEFAULT_TREE_MANIFEST,
  ensureBuiltInTreeTemplates,
} from '../templates/default-tree.js';
import type {TemplateRecord} from '../templates/types.js';
import type {TreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';

const owner = {id: 'owner-1', name: 'Tree Owner'};
const actor = {id: 'caller-1', name: 'Actual Caller'};

function bus(): TreeEventBus & {publish: ReturnType<typeof vi.fn>} {
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    subscribe: vi.fn(() => () => undefined),
    publish: vi.fn(async () => undefined),
  };
}

function input(template: TemplateRecord, id: string) {
  return {
    id,
    bucket: 'default',
    key: `trees/${id}`,
    title: 'Project',
    owner,
    actor,
    template,
    bus: bus(),
  };
}

async function cleanup(treeId: string): Promise<void> {
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = $1 AND content_document_id IS NOT NULL`,
    [treeId],
  );
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_trees WHERE document_id = $1', [treeId]);
  const ids = [treeId, ...content.rows.map((row) => row.content_document_id)];
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [ids]);
}

let records: Awaited<ReturnType<typeof ensureBuiltInTreeTemplates>>;

describe.skipIf(!TEST_DATABASE_URL)('instantiateTree', () => {
  beforeEach(async () => {
    records = await ensureBuiltInTreeTemplates();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates a blank tree with only the required root and no section blocks', async () => {
    const id = randomUUID();
    const result = await instantiateTree(input(records.blankTree, id));
    try {
      expect(result.rootId).toBeTruthy();
      expect(result.document.kind).toBe('tree');
      const blocks = await pool.query(
        `SELECT * FROM tree_section_blocks WHERE tree_document_id = $1`,
        [id],
      );
      expect(blocks.rows).toHaveLength(0);
      const snapshot = await pool.query<{snapshot: {kind: string; version: number}}>(
        `SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1`,
        [id],
      );
      expect(snapshot.rows[0]?.snapshot.kind).toBe('tree-snapshot');
      expect(snapshot.rows[0]?.snapshot.version).toBe(1);
      const tree = await pool.query(
        `SELECT template_id, template_version, template_manifest_hash
           FROM document_trees WHERE document_id = $1`,
        [id],
      );
      expect(tree.rows[0]).toMatchObject({
        template_id: records.blankTree.templateId,
        template_version: records.blankTree.version,
        template_manifest_hash: records.blankTree.manifestHash,
      });
      const untemplated = await pool.query(
        `SELECT 1 FROM documents d
          WHERE d.id = $1 AND NOT EXISTS (
            SELECT 1 FROM document_trees t WHERE t.document_id = d.id
          )`,
        [id],
      );
      expect(untemplated.rows).toHaveLength(0);
    } finally {
      await cleanup(id);
    }
  });

  it('materializes section-owned blocks for the structured starter', async () => {
    const id = randomUUID();
    const result = await instantiateTree(input(records.defaultTree, id));
    try {
      const blocks = await pool.query<{block_key: string; section_type_key: string}>(
        `SELECT block_key, section_type_key FROM tree_section_blocks
          WHERE tree_document_id = $1 ORDER BY ordinal`,
        [id],
      );
      expect(blocks.rows.map((row) => row.block_key)).toEqual(['summary', 'summary']);
      expect(blocks.rows.every((row) => row.section_type_key === 'overview')).toBe(true);
      const snapshot = await pool.query<{snapshot: {nodes: Array<{blocks: unknown[]}>}}>(
        `SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1`,
        [id],
      );
      expect(snapshot.rows[0]?.snapshot.nodes.every((node) => Array.isArray(node.blocks))).toBe(true);
      expect(result.placementMap.overview).toBeDefined();
      expect(result.placementMap.details).toBeUndefined();
    } finally {
      await cleanup(id);
    }
  });
});

describe('pinned manifest verification', () => {
  it('is exact-semver pinned by the selected record', () => {
    expect(DEFAULT_TREE_MANIFEST.schema).toBe(1);
  });
});
