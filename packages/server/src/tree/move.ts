import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import type {TreeClaims, TreeEvent, VisibleTreeNode} from './types.js';

const MAX_TREE_DEPTH = 16;
const POSITION_OFFSET = 1_000_000;

export type MoveNodeInput = {
  documentId: string;
  nodeId: string;
  parentId: string | null;
  position: number;
  /** The version the caller read; an `If-Match: "tree-N"` value. */
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
};

export type MoveNodeResult = {
  treeVersion: number;
  node: VisibleTreeNode;
  /** Absent for a no-op move. */
  event?: TreeEvent;
  /** The global SSE cursor; absent for a no-op move. */
  eventSeq?: number;
};

type TreeVersionRow = {tree_version: string | number};

type NodeRow = {
  id: string;
  parent_id: string | null;
  position: number;
  label: string;
  content_document_id: string;
};

function toIsoString(value: Date | string): string {
  return new Date(value).toISOString();
}

function assertOwner(claims: TreeClaims): void {
  if (claims.role !== 'owner') {
    throw new HttpError(
      403,
      'Only the document owner can move sections',
      'TreeForbidden',
    );
  }
}

function requireIntegerPosition(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new HttpError(
      422,
      'position must be a non-negative integer',
      'TreeInvalidMove',
    );
  }
  return value;
}

async function loadTreeVersionForUpdate(
  client: PoolClient,
  documentId: string,
): Promise<number> {
  const result = await client.query<TreeVersionRow>(
    `SELECT tree_version
       FROM document_trees
      WHERE document_id = $1
      FOR UPDATE`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  }
  return Number(row.tree_version);
}

async function loadNode(
  client: PoolClient,
  documentId: string,
  nodeId: string,
): Promise<NodeRow> {
  const result = await client.query<NodeRow>(
    `SELECT id, parent_id, position, label, content_document_id
       FROM document_nodes
      WHERE document_id = $1 AND id = $2`,
    [documentId, nodeId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, `Section not found: ${nodeId}`, 'TreeNotFound');
  }
  return row;
}

async function loadParentMap(
  client: PoolClient,
  documentId: string,
): Promise<Map<string, string | null>> {
  const result = await client.query<{id: string; parent_id: string | null}>(
    `SELECT id, parent_id
       FROM document_nodes
      WHERE document_id = $1`,
    [documentId],
  );
  return new Map(result.rows.map((row) => [row.id, row.parent_id]));
}

function assertNoCycle(
  nodeId: string,
  parentId: string,
  parentById: ReadonlyMap<string, string | null>,
): void {
  let cursor: string | null = parentId;
  while (cursor !== null) {
    if (cursor === nodeId) {
      throw new HttpError(
        422,
        'A section cannot be moved under itself or its descendant',
        'TreeCycle',
      );
    }
    cursor = parentById.get(cursor) ?? null;
  }
}

function movedNodeDepth(
  parentId: string,
  parentById: ReadonlyMap<string, string | null>,
): number {
  // The root is depth 1; a child of the root is depth 2.
  let depth = 1;
  let cursor: string | null = parentId;
  while (cursor !== null) {
    depth += 1;
    cursor = parentById.get(cursor) ?? null;
  }
  return depth;
}

function subtreeHeight(
  nodeId: string,
  parentById: ReadonlyMap<string, string | null>,
): number {
  const children = new Map<string, string[]>();
  for (const [id, parentId] of parentById) {
    if (parentId === null) {
      continue;
    }
    const siblings = children.get(parentId) ?? [];
    siblings.push(id);
    children.set(parentId, siblings);
  }

  let height = 0;
  const stack: Array<[string, number]> = [[nodeId, 0]];
  while (stack.length > 0) {
    const [id, distance] = stack.pop()!;
    for (const child of children.get(id) ?? []) {
      height = Math.max(height, distance + 1);
      stack.push([child, distance + 1]);
    }
  }
  return height;
}

function assertSubtreeDepth(
  parentId: string,
  nodeId: string,
  parentById: ReadonlyMap<string, string | null>,
): void {
  // The moved node's depth plus its deepest descendant must stay within the
  // limit; checking only the target parent lets a deep subtree slip through.
  const deepest = movedNodeDepth(parentId, parentById) + subtreeHeight(
    nodeId,
    parentById,
  );
  if (deepest > MAX_TREE_DEPTH) {
    throw new HttpError(
      422,
      `Section depth cannot exceed ${MAX_TREE_DEPTH}`,
      'TreeDepth',
    );
  }
}

function toVisibleNode(row: NodeRow, parentId: string, position: number): VisibleTreeNode {
  return {
    id: row.id,
    parentId,
    position,
    kind: 'section',
    label: row.label,
    contentDocumentId: row.content_document_id,
  };
}

/**
 * Moves one section node. The tree row lock serializes writers; the event
 * insert and `pg_notify` happen in the same transaction, so a rolled-back
 * move never notifies a subscriber.
 */
export async function moveNode(input: MoveNodeInput): Promise<MoveNodeResult> {
  assertOwner(input.claims);
  const requestedPosition = requireIntegerPosition(input.position);
  if (input.parentId === null) {
    throw new HttpError(
      422,
      'A section must have a parent; the root cannot be moved',
      'TreeInvalidMove',
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const currentVersion = await loadTreeVersionForUpdate(client, input.documentId);
    if (currentVersion !== input.baseVersion) {
      throw new HttpError(
        409,
        'The document tree changed since it was read',
        'TreeVersionConflict',
        {currentVersion},
      );
    }

    const node = await loadNode(client, input.documentId, input.nodeId);
    if (node.parent_id === null) {
      throw new HttpError(
        422,
        'The root section cannot be moved',
        'TreeInvalidMove',
      );
    }
    if (node.id === input.parentId) {
      throw new HttpError(
        422,
        'A section cannot be moved under itself',
        'TreeCycle',
      );
    }

    const parentById = await loadParentMap(client, input.documentId);
    if (!parentById.has(input.parentId)) {
      throw new HttpError(404, 'Target section not found', 'TreeNotFound');
    }
    assertNoCycle(input.nodeId, input.parentId, parentById);
    assertSubtreeDepth(input.parentId, input.nodeId, parentById);

    if (node.parent_id === input.parentId && node.position === requestedPosition) {
      await client.query('COMMIT');
      return {
        treeVersion: currentVersion,
        node: toVisibleNode(node, input.parentId, requestedPosition),
      };
    }

    const count = await client.query<{count: string}>(
      `SELECT count(*)::text AS count
         FROM document_nodes
        WHERE document_id = $1 AND parent_id = $2 AND id <> $3`,
      [input.documentId, input.parentId, input.nodeId],
    );
    const targetPosition = Math.min(
      requestedPosition,
      Number(count.rows[0]?.count ?? 0),
    );

    const max = await client.query<{max: string | null}>(
      `SELECT max(position)::text AS max
         FROM document_nodes
        WHERE document_id = $1 AND parent_id = $2 AND id <> $3`,
      [input.documentId, input.parentId, input.nodeId],
    );
    // Park above the offset range: the new-parent update shifts rows by
    // POSITION_OFFSET, so the parked node must not collide with the highest
    // shifted sibling.
    const temporaryPosition =
      Number(max.rows[0]?.max ?? -1) + 2 * POSITION_OFFSET;

    // Park the node outside the normal position range so the sibling
    // reindex updates cannot collide with the unique sibling-position index.
    await client.query(
      `UPDATE document_nodes
          SET parent_id = $3, position = $4, updated_at = now()
        WHERE document_id = $1 AND id = $2`,
      [input.documentId, input.nodeId, input.parentId, temporaryPosition],
    );

    // Close the gap in the old parent.
    await client.query(
      `UPDATE document_nodes
          SET position = position - 1, updated_at = now()
        WHERE document_id = $1 AND parent_id = $2 AND position > $3`,
      [input.documentId, node.parent_id, node.position],
    );

    // Open the gap in the new parent, then close the temporary offset.
    await client.query(
      `UPDATE document_nodes
          SET position = position + $4, updated_at = now()
        WHERE document_id = $1 AND parent_id = $2 AND position >= $3
          AND id <> $5`,
      [
        input.documentId,
        input.parentId,
        targetPosition,
        POSITION_OFFSET,
        input.nodeId,
      ],
    );
    await client.query(
      `UPDATE document_nodes
          SET position = position - $4 + 1, updated_at = now()
        WHERE document_id = $1 AND parent_id = $2
          AND position >= $3 AND id <> $5`,
      [
        input.documentId,
        input.parentId,
        targetPosition + POSITION_OFFSET,
        POSITION_OFFSET,
        input.nodeId,
      ],
    );
    await client.query(
      `UPDATE document_nodes
          SET position = $3, updated_at = now()
        WHERE document_id = $1 AND id = $2`,
      [input.documentId, input.nodeId, targetPosition],
    );

    const version = await client.query<TreeVersionRow>(
      `UPDATE document_trees
          SET tree_version = tree_version + 1, updated_at = now()
        WHERE document_id = $1
        RETURNING tree_version`,
      [input.documentId],
    );
    const treeVersion = Number(version.rows[0]!.tree_version);
    const event: TreeEvent = {
      type: 'tree.node.moved',
      treeVersion,
      nodeId: input.nodeId,
      parentId: input.parentId,
      position: targetPosition,
      at: new Date().toISOString(),
    };
    const inserted = await client.query<{
      event_seq: string | number;
      created_at: Date | string;
    }>(
      `INSERT INTO document_tree_events
         (id, document_id, tree_version, type, node_id, parent_id, position,
          payload, actor_id, actor_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
       RETURNING event_seq, created_at`,
      [
        randomUUID(),
        input.documentId,
        treeVersion,
        event.type,
        input.nodeId,
        input.parentId,
        targetPosition,
        JSON.stringify(event),
        input.actor.id,
        input.actor.name,
      ],
    );
    event.at = toIsoString(inserted.rows[0]!.created_at);
    const eventSeq = Number(inserted.rows[0]!.event_seq);

    await client.query('COMMIT');

    // The event row is durable. The bus wake-up is best-effort: a missed
    // wake-up is repaired by the hub's catch-up from the event table.
    try {
      await input.bus.publish({
        documentId: input.documentId,
        eventSeq,
        treeVersion,
      });
    } catch (error) {
      console.error('tree events: publish failed; catch-up will repair', error);
    }

    return {
      treeVersion,
      node: toVisibleNode(node, input.parentId, targetPosition),
      event,
      eventSeq,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
