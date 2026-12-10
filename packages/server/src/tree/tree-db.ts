import type {Pool, PoolClient} from 'pg';

import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db-pool.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import type {LocalizedText} from '../templates/types.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {loadExactTreeTemplate} from '../templates/tree-loader.js';
import {
  isReservedTreeOwner,
  toTreeClaims as selectTreeClaims,
  type TreeClaims as CanonicalTreeClaims,
} from './claims.js';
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
import {filterTree, projectOwnerAuthoringHints} from './visibility.js';
import type {SectionSeedBlock} from './section-content.js';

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
    return {kind: 'document'};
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
    blocks: [],
    acl: parseNodeAcl(row.acl),
  };
}

type BlockRow = {
  node_id: string;
  block_id: string;
  block_key: string;
  block_type: string;
  ordinal: number;
  required: boolean;
  readonly: boolean;
  locked: boolean;
  label: unknown;
  instructions: unknown;
};

export async function loadTreeRows(
  documentId: string,
  db: Queryable = pool,
): Promise<TreeNodeRow[]> {
  const [result, blocks] = await Promise.all([
    db.query<NodeRow>(
      `SELECT id, document_id, parent_id, position, kind, label,
              content_document_id, content, placement_key, section_type_key, acl
         FROM document_nodes
        WHERE document_id = $1
        ORDER BY parent_id NULLS FIRST, position ASC, id ASC`,
      [documentId],
    ),
    db.query<BlockRow>(
      `SELECT node_id, block_id, block_key, block_type, ordinal, required,
              readonly, locked, label, instructions
         FROM tree_section_blocks
        WHERE tree_document_id = $1
        ORDER BY node_id, ordinal ASC, block_id ASC`,
      [documentId],
    ),
  ]);
  const byNode = new Map<string, SectionSeedBlock[]>();
  for (const block of blocks.rows) {
    const list = byNode.get(block.node_id) ?? [];
    list.push({
      blockId: block.block_id,
      blockKey: block.block_key,
      blockType: block.block_type as SectionSeedBlock['blockType'],
      ordinal: block.ordinal,
      label: block.label as LocalizedText,
      instructions: block.instructions as LocalizedText | null,
      required: block.required,
      readonly: block.readonly,
      locked: block.locked,
    });
    byNode.set(block.node_id, list);
  }
  return result.rows.map((row) => ({
    ...toTreeNodeRow(row),
    blocks: byNode.get(row.id) ?? [],
  }));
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

type CurrentTreeState = {
  treeVersion: number;
  bucket: string;
  key: string;
  pin: TreeTemplatePin | null;
};

type CurrentTreeStateRow = {
  tree_version: string | number;
  bucket: string;
  key: string;
  template_id: string | null;
  template_version: string | null;
  template_manifest_hash: string | null;
};

async function loadCurrentTreeState(
  documentId: string,
  db: Queryable,
): Promise<CurrentTreeState | null> {
  const result = await db.query<CurrentTreeStateRow>(
    `SELECT t.tree_version, d.bucket, d.key,
            t.template_id, t.template_version, t.template_manifest_hash
       FROM document_trees t
       JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const pin =
    row.template_id === null
      ? null
      : {
          id: row.template_id,
          version: row.template_version!,
          manifestHash: row.template_manifest_hash!,
        };
  return {
    treeVersion: Number(row.tree_version),
    bucket: row.bucket,
    key: row.key,
    pin,
  };
}

async function exactClaims(input: {
  documentId: string;
  state: CurrentTreeState;
  rows: readonly TreeNodeRow[];
  claims: TreeClaims;
  accessClaims?: AccessClaims;
}): Promise<CanonicalTreeClaims | null> {
  if (input.accessClaims === undefined) {
    return input.claims.scope !== undefined && input.claims.binding !== undefined
      ? (input.claims as CanonicalTreeClaims)
      : null;
  }

  const resource = {
    treeId: input.documentId,
    bucket: input.state.bucket,
    key: input.state.key,
  };
  const treeWide = selectTreeClaims(input.accessClaims, resource);
  if (treeWide !== null) return treeWide;

  // A scoped tree response has one bound target. N-section tokens remain valid
  // for direct content access (Task 6) but cannot select a single tree response.
  const selected: CanonicalTreeClaims[] = [];
  for (const row of input.rows) {
    if (row.contentDocumentId === null) continue;
    const claims = selectTreeClaims(input.accessClaims, {
      ...resource,
      nodeId: row.id,
      documentId: row.contentDocumentId,
    });
    if (claims !== null) selected.push(claims);
    if (selected.length > 1) return null;
  }
  return selected[0] ?? null;
}

export async function loadFilteredTree(input: {
  documentId: string;
  claims: TreeClaims;
  /** Verified token grants used only when a current schema-1 pin requires them. */
  accessClaims?: AccessClaims;
  db?: Queryable;
}): Promise<TreeSnapshot | null> {
  const db = input.db ?? pool;
  const state = await loadCurrentTreeState(input.documentId, db);
  if (state === null) return null;
  const rows = await loadTreeRows(input.documentId, db);

  if (state.pin === null) {
    return filterTree({
      documentId: input.documentId,
      treeVersion: state.treeVersion,
      rows,
      claims: input.claims,
      capabilityMode: 'legacy-implied',
    });
  }

  const {manifest} = await loadExactTreeTemplate({
    pin: state.pin,
    bucket: state.bucket,
    db,
    selection: 'existing-pin',
  });
  const selectedRows = rows.map((row) => {
    if (row.sectionTypeKey === null || row.sectionTypeKey === undefined) {
      throw new Error(`Pinned tree node ${row.id} has no section type`);
    }
    return {
      ...row,
      acl: selectExactNodeAcl(manifest, {
        sectionTypeKey: row.sectionTypeKey,
        placementKey: row.placementKey ?? null,
      }),
    };
  });
  const claims = await exactClaims({...input, state, rows});
  if (claims === null) return null;
  const snapshot = filterTree({
    documentId: input.documentId,
    treeVersion: state.treeVersion,
    rows: selectedRows,
    claims,
    capabilityMode: 'template-exact',
  });
  return snapshot.scope !== 'section' && isReservedTreeOwner(claims)
    ? projectOwnerAuthoringHints({snapshot, rows: selectedRows, manifest})
    : snapshot;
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

/** The newest cursor from events that may fence editing rooms. */
export async function loadTreeRoomEventHead(
  documentIds: string[],
  db: Db = pool,
): Promise<number> {
  const result = await db.query<{head: string | number}>(
    `SELECT COALESCE(MAX(event_seq), 0)::text AS head
       FROM document_tree_events
      WHERE document_id = ANY($1::text[])
        AND review_only = false
        AND payload->>'labelOnly' IS DISTINCT FROM 'true'`,
    [documentIds],
  );
  return Number(result.rows[0]?.head ?? 0);
}

/** Whether the document has a pinned tree template (schema-1 tree). */
export async function isPinnedTree(
  documentId: string,
  db: Db = pool,
): Promise<boolean> {
  const result = await db.query<{pinned: boolean}>(
    `SELECT template_id IS NOT NULL AS pinned
       FROM document_trees
      WHERE document_id = $1`,
    [documentId],
  );
  return result.rows[0]?.pinned === true;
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

/** Every current and permanently retained collaboration room owned by a tree. */
export async function listTreeContentDocumentIds(
  treeId: string,
  db: Db = pool,
): Promise<string[]> {
  const result = await db.query<{content_document_id: string}>(
    `SELECT content_document_id
       FROM document_nodes
      WHERE document_id = $1 AND content_document_id IS NOT NULL
      UNION
      SELECT content_document_id
        FROM document_tree_content
       WHERE tree_document_id = $1
      ORDER BY 1 ASC`,
    [treeId],
  );
  return result.rows.map((row) => row.content_document_id);
}

/** True for attached or permanently retained tree content; neither may use ordinary deletion. */
export async function isTreeContentDocument(
  documentId: string,
  db: Db = pool,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM (
       SELECT 1 AS present
         FROM document_nodes
        WHERE content_document_id = $1
       UNION ALL
       SELECT 1 AS present
         FROM document_tree_content
        WHERE content_document_id = $1
     ) tree_content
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
        content_document_id, content, placement_key, section_type_key, acl)
     VALUES ($1, $2, NULL, 0, 'section', $3, $4, '{"kind":"document"}'::jsonb,
             'root', 'section', $5::jsonb)`,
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
        content_document_id, content, placement_key, section_type_key, acl)
     VALUES ($1, $2, $3, $4, 'section', $5, $6, '{"kind":"document"}'::jsonb,
             NULL, 'section', $7::jsonb)`,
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
