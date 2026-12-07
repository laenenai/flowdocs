// Real-Postgres coverage for the document-tree control plane.
//
// The unit suite pins the visibility projection; this file proves the schema,
// the ACL storage, and the filtered snapshot against real JSONB rows.
//
// Gating: the suite only runs with TEST_DATABASE_URL set — CI's scripts/ci.mjs
// starts a disposable container and applies the migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {
  createTree,
  insertNode,
  isTreeContentDocument,
  loadFilteredTree,
  loadTreeRows,
  loadTreeVersion,
} from './tree-db.js';
import type {NodeAcl} from './types.js';

const READ_EDIT: NodeAcl = {viewer: ['read'], editor: ['read', 'edit']};

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-test/${id}`, title],
  );
}

describe.skipIf(!TEST_DATABASE_URL)('document tree rows', () => {
  beforeAll(async () => {
    const tables = await pool.query<{table_name: string}>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = current_schema()
          AND table_name IN ('document_trees', 'document_nodes',
                             'document_tree_events')
        ORDER BY table_name`,
    );
    expect(
      tables.rows.map((row) => row.table_name),
      'TEST_DATABASE_URL is set but migration 0013 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['document_nodes', 'document_tree_events', 'document_trees']);
  });

  afterAll(async () => {
    // The pool is process-local (vitest isolates test files).
    await pool.end();
  });

  it('filters hidden subtrees and reindexes visible siblings', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentFinance = randomUUID();
    const contentLegal = randomUUID();
    const contentLegalChild = randomUUID();
    const contentAppendix = randomUUID();
    const rootId = randomUUID();
    const financeId = randomUUID();
    const legalId = randomUUID();
    const legalChildId = randomUUID();
    const appendixId = randomUUID();
    const documentIds = [
      documentId,
      contentRoot,
      contentFinance,
      contentLegal,
      contentLegalChild,
      contentAppendix,
    ];

    try {
      await insertDocument(documentId, 'Agreement');
      await insertDocument(contentRoot, 'Agreement content');
      await insertDocument(contentFinance, 'Finance content');
      await insertDocument(contentLegal, 'Legal content');
      await insertDocument(contentLegalChild, 'Legal child content');
      await insertDocument(contentAppendix, 'Appendix content');

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: READ_EDIT,
        },
      });
      await insertNode({
        id: financeId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'Finance',
        contentDocumentId: contentFinance,
        acl: {viewer: [], editor: ['read', 'edit']},
      });
      await insertNode({
        id: legalId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'Legal',
        contentDocumentId: contentLegal,
        acl: {viewer: [], editor: []},
      });
      await insertNode({
        id: legalChildId,
        documentId,
        parentId: legalId,
        position: 0,
        label: 'Legal child',
        contentDocumentId: contentLegalChild,
        acl: {viewer: ['read'], editor: ['read']},
      });
      await insertNode({
        id: appendixId,
        documentId,
        parentId: rootId,
        position: 2,
        label: 'Appendix',
        contentDocumentId: contentAppendix,
        acl: {viewer: ['read'], editor: ['read']},
      });

      expect(await loadTreeVersion(documentId)).toBe(1);
      expect(await loadTreeRows(documentId)).toHaveLength(5);
      expect(await isTreeContentDocument(contentLegal)).toBe(true);
      expect(await isTreeContentDocument(documentId)).toBe(false);

      const viewer = await loadFilteredTree({
        documentId,
        claims: {role: 'viewer'},
      });
      expect(viewer?.rootId).toBe(rootId);
      expect(viewer?.nodes.map((node) => node.id)).toEqual([
        rootId,
        appendixId,
      ]);
      expect(viewer?.nodes.map((node) => node.position)).toEqual([0, 0]);
      expect(JSON.stringify(viewer)).not.toContain(legalId);
      expect(JSON.stringify(viewer)).not.toContain(legalChildId);
      expect(JSON.stringify(viewer)).not.toContain('Legal');

      const editor = await loadFilteredTree({
        documentId,
        claims: {role: 'editor'},
      });
      expect(editor?.nodes.map((node) => node.id)).toEqual([
        rootId,
        financeId,
        appendixId,
      ]);
      expect(editor?.nodes.map((node) => node.position)).toEqual([0, 0, 1]);
      expect(JSON.stringify(editor)).not.toContain(legalChildId);

      const owner = await loadFilteredTree({
        documentId,
        claims: {role: 'owner'},
      });
      expect(owner?.nodes.map((node) => node.id)).toEqual([
        rootId,
        financeId,
        legalId,
        legalChildId,
        appendixId,
      ]);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
        documentIds,
      ]);
    }
  });
});
