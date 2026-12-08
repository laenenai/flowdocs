import type {Pool, PoolClient} from 'pg';

import {pool} from '../db-pool.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {
  TREE_CAPABILITIES,
  type NodeAcl,
  type TreeCapability,
  type TreeClaims,
  type TreeEvent,
  type TreeEventRow,
  type TreeNodeRow,
  type TreeSnapshot,
} from './types.js';
import {filterTree} from './visibility.js';

type Db = Pick<Pool, 'query'>;

/** Anything that can run a query: the shared pool or a transaction client. */
export type Queryable = Pick<PoolClient, 'query'>;

type NodeRow = {
  id: string;
  document_id: string;
  parent_id: string | null;
  position: number;
  kind: string;
  label: string;
  content_document_id: string | null;
  content?: unknown;
  placement_key?: string | null;
  section_type_key?: string | null;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseContentBond(value: unknown): TreeContentBond | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) throw new Error('Unsupported document node content bond');
  if (value.kind === 'document') {
    let template: TreeTemplatePin | null = null;
    if (value.template !== null) {
      if (
        !isRecord(value.template) ||
        typeof value.template.id !== 'string' || value.template.id === '' ||
        typeof value.template.version !== 'string' || value.template.version === '' ||
        typeof value.template.manifestHash !== 'string' || value.template.manifestHash === ''
      ) {
        throw new Error('Invalid nested document-template provenance');
      }
      template = {
        id: value.template.id,
        version: value.template.version,
        manifestHash: value.template.manifestHash,
      };
    }
    return {kind: 'document', template};
  }
  if (
    value.kind === 'host' &&
    typeof value.hostType === 'string' &&
    isRecord(value.hostConfig)
  ) {
    const expectations = value.hostRoleExpectations;
    if (expectations !== undefined && !isRecord(expectations)) {
      throw new Error('Invalid host role expectations');
    }
    return structuredClone(value) as unknown as TreeContentBond;
  }
  throw new Error('Unsupported document node content bond');
}

function toTreeNodeRow(row: NodeRow): TreeNodeRow {
  if (row.kind !== 'section') {
    throw new Error(`Unsupported document node kind: ${row.kind}`);
  }
  const content = parseContentBond(row.content);
  if (
    (content?.kind === 'document' && row.content_document_id === null) ||
    (content?.kind === 'host' && row.content_document_id !== null)
  ) {
    throw new Error('Document node content pointer does not match its content bond');
  }
  return {
    id: row.id,
    documentId: row.document_id,
    parentId: row.parent_id,
    position: row.position,
    kind: 'section',
    label: row.label,
    contentDocumentId: row.content_document_id,
    content,
    placementKey: row.placement_key ?? null,
    sectionTypeKey: row.section_type_key ?? null,
    acl: parseNodeAcl(row.acl),
  };
}

export async function loadTreeRows(
  documentId: string,
  db: Queryable = pool,
): Promise<TreeNodeRow[]> {
  const result = await db.query<NodeRow>(
    `SELECT id, document_id, parent_id, position, kind, label,
            content_document_id, content, placement_key, section_type_key, acl
       FROM document_nodes
      WHERE document_id = $1
      ORDER BY parent_id NULLS FIRST, position ASC, id ASC`,
    [documentId],
  );
  return result.rows.map(toTreeNodeRow);
}

export async function loadTreeVersion(
  documentId: string,
  db: Queryable = pool,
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
  db?: Queryable;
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

type EventRow = {
  event_seq: string | number;
  document_id: string;
  tree_version: string | number;
  payload: TreeEvent;
};

/**
 * Reads durable events after a global cursor for a set of documents. The limit
 * is a page, never an unbounded read: a subscriber flushes again while a full
 * page still leaves rows behind.
 */
export async function loadTreeEvents(
  input: {documentIds: string[]; afterEventSeq: number; limit: number},
  db: Db = pool,
): Promise<TreeEventRow[]> {
  const result = await db.query<EventRow>(
    `SELECT event_seq, document_id, tree_version, payload
       FROM document_tree_events
      WHERE document_id = ANY($1::text[])
        AND event_seq > $2
      ORDER BY event_seq ASC
      LIMIT $3`,
    [input.documentIds, input.afterEventSeq, input.limit],
  );
  return result.rows.map((row) => ({
    eventSeq: Number(row.event_seq),
    documentId: row.document_id,
    treeVersion: Number(row.tree_version),
    event: row.payload,
  }));
}

/** The newest global cursor for the requested documents, or 0. */
export async function loadTreeEventHead(
  documentIds: string[],
  db: Db = pool,
): Promise<number> {
  const result = await db.query<{head: string | number}>(
    `SELECT COALESCE(MAX(event_seq), 0)::text AS head
       FROM document_tree_events
      WHERE document_id = ANY($1::text[])`,
    [documentIds],
  );
  return Number(result.rows[0]?.head ?? 0);
}

/**
 * The oldest event still retained for the requested documents, or 0 when the
 * set has no events. A subscriber whose cursor is older than this floor may
 * have missed deleted rows and must receive a fresh filtered snapshot.
 */
export async function loadTreeEventFloor(
  documentIds: string[],
  db: Db = pool,
): Promise<number> {
  const result = await db.query<{floor: string | number}>(
    `SELECT COALESCE(MIN(event_seq), 0)::text AS floor
       FROM document_tree_events
      WHERE document_id = ANY($1::text[])`,
    [documentIds],
  );
  return Number(result.rows[0]?.floor ?? 0);
}

/** True when the document is the container of a tree structure. */
export async function isTreeContainer(
  documentId: string,
  db: Queryable = pool,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM document_trees
      WHERE document_id = $1
      LIMIT 1`,
    [documentId],
  );
  return (result.rowCount ?? 0) > 0;
}

/** True when the document is the content document of a tree section. */
export async function isTreeContentDocument(
  documentId: string,
  db: Db = pool,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
       FROM document_nodes
      WHERE content_document_id = $1
      LIMIT 1`,
    [documentId],
  );
  return (result.rowCount ?? 0) > 0;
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
