import type {Pool} from 'pg';

import {pool} from '../db-pool.js';
import {
  TREE_CAPABILITIES,
  type NodeAcl,
  type TreeCapability,
  type TreeClaims,
  type TreeNodeRow,
  type TreeSnapshot,
} from './types.js';
import {filterTree} from './visibility.js';

type Db = Pick<Pool, 'query'>;

type NodeRow = {
  id: string;
  document_id: string;
  parent_id: string | null;
  position: number;
  kind: string;
  label: string;
  content_document_id: string;
  acl: unknown;
};

function parseNodeAcl(value: unknown): NodeAcl {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const acl: NodeAcl = {};
  for (const [role, capabilities] of Object.entries(value)) {
    if (!Array.isArray(capabilities)) {
      continue;
    }
    const valid = capabilities.filter(
      (capability): capability is TreeCapability =>
        typeof capability === 'string' &&
        (TREE_CAPABILITIES as readonly string[]).includes(capability),
    );
    acl[role] = [...new Set(valid)];
  }
  return acl;
}

function toTreeNodeRow(row: NodeRow): TreeNodeRow {
  if (row.kind !== 'section') {
    throw new Error(`Unsupported document node kind: ${row.kind}`);
  }
  return {
    id: row.id,
    documentId: row.document_id,
    parentId: row.parent_id,
    position: row.position,
    kind: 'section',
    label: row.label,
    contentDocumentId: row.content_document_id,
    acl: parseNodeAcl(row.acl),
  };
}

export async function loadTreeRows(
  documentId: string,
  db: Db = pool,
): Promise<TreeNodeRow[]> {
  const result = await db.query<NodeRow>(
    `SELECT id, document_id, parent_id, position, kind, label,
            content_document_id, acl
       FROM document_nodes
      WHERE document_id = $1
      ORDER BY parent_id NULLS FIRST, position ASC, id ASC`,
    [documentId],
  );
  return result.rows.map(toTreeNodeRow);
}

export async function loadTreeVersion(
  documentId: string,
  db: Db = pool,
): Promise<number | null> {
  const result = await db.query<{tree_version: string | number}>(
    `SELECT tree_version
       FROM document_trees
      WHERE document_id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return Number(row.tree_version);
}

export async function loadFilteredTree(input: {
  documentId: string;
  claims: TreeClaims;
  db?: Db;
}): Promise<TreeSnapshot | null> {
  const db = input.db ?? pool;
  const treeVersion = await loadTreeVersion(input.documentId, db);
  if (treeVersion === null) {
    return null;
  }
  const rows = await loadTreeRows(input.documentId, db);
  return filterTree({
    documentId: input.documentId,
    treeVersion,
    rows,
    claims: input.claims,
  });
}

export type CreateTreeInput = {
  documentId: string;
  root: {
    id: string;
    label: string;
    contentDocumentId: string;
    acl: NodeAcl;
  };
};

/** Seeds a tree with one root. Intended for tests and the spike seeder. */
export async function createTree(
  input: CreateTreeInput,
  db: Db = pool,
): Promise<void> {
  await db.query(
    `INSERT INTO document_trees (document_id)
     VALUES ($1)`,
    [input.documentId],
  );
  await db.query(
    `INSERT INTO document_nodes
       (id, document_id, parent_id, position, kind, label,
        content_document_id, acl)
     VALUES ($1, $2, NULL, 0, 'section', $3, $4, $5::jsonb)`,
    [
      input.root.id,
      input.documentId,
      input.root.label,
      input.root.contentDocumentId,
      JSON.stringify(input.root.acl),
    ],
  );
}

export type InsertNodeInput = {
  id: string;
  documentId: string;
  parentId: string;
  position: number;
  label: string;
  contentDocumentId: string;
  acl: NodeAcl;
};

/** Seeds a child node. Intended for tests and the spike seeder. */
export async function insertNode(
  input: InsertNodeInput,
  db: Db = pool,
): Promise<void> {
  await db.query(
    `INSERT INTO document_nodes
       (id, document_id, parent_id, position, kind, label,
        content_document_id, acl)
     VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb)`,
    [
      input.id,
      input.documentId,
      input.parentId,
      input.position,
      input.label,
      input.contentDocumentId,
      JSON.stringify(input.acl),
    ],
  );
}
