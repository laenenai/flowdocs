/**
 * Owner-facing reads over recorded tree history.
 *
 * History is the snapshot list, newest first — not an event replay. Every
 * row is the frozen structure of one version, so the oldest snapshot is the
 * baseline and pre-baseline events are never shown. These functions only
 * read; the routes that expose them in later tasks gate on the owner role.
 */

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {resolveTreeAuthoring} from '../templates/tree-policy.js';
import {loadExactTreeTemplate} from '../templates/tree-loader.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {
  buildTreeSnapshot,
  diffTreeSnapshots,
  parseTreeSnapshot,
  type TreeDiff,
  type TreeSnapshotState,
} from './snapshot.js';
import {loadTreeRows, type Queryable} from './tree-db.js';
import type {TreeEvent, TreeEventType} from './types.js';
import type {TreeSnapshotSource} from './version-writer.js';
import {isTreeContentErased} from './activity-store.js';

/** Page size when the caller does not ask for one; routes clamp to 1–100. */
const DEFAULT_HISTORY_LIMIT = 50;

/** Label for an event whose node is missing from the target snapshot. */
const FALLBACK_NODE_LABEL = 'A section';

export type TreeHistoryVersion = {
  treeVersion: number;
  contentStatus?: 'erased';
  source: TreeSnapshotSource;
  actor: Actor | null;
  createdAt: string;
  summary: string;
  eventType: TreeEventType | null;
  nodeId: string | null;
};

export type TreeHistoryPage = {
  versions: TreeHistoryVersion[];
  nextBeforeVersion: number | null;
};

export type TreeVersionDetail = {
  treeVersion: number;
  contentStatus?: 'erased';
  source: TreeSnapshotSource;
  actor: Actor | null;
  createdAt: string;
  snapshot: TreeSnapshotState;
  diff: TreeDiff;
};

function snapshotLabel(
  snapshot: TreeSnapshotState,
  nodeId: string | undefined,
): string {
  if (nodeId !== undefined) {
    const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
    if (node !== undefined) {
      return node.label;
    }
  }
  return FALLBACK_NODE_LABEL;
}

function payloadLabel(payload: TreeEvent | null): string {
  return typeof payload?.label === 'string' && payload.label.length > 0
    ? payload.label
    : FALLBACK_NODE_LABEL;
}

/**
 * One line describing what produced a version, for the history list. The
 * target snapshot supplies the labels of nodes it still contains; events
 * about deleted nodes carry their label in the payload.
 */
export function summarizeTreeVersion(input: {
  source: TreeSnapshotSource;
  eventType: TreeEventType | null;
  payload: TreeEvent | null;
  snapshot: TreeSnapshotState;
}): string {
  // The backfill row is the baseline: the oldest structure history can show.
  // Any event at that version predates recorded history and is not replayed.
  if (input.source === 'backfill') {
    return 'Baseline snapshot';
  }

  const {eventType, payload, snapshot} = input;
  switch (eventType) {
    case 'tree.restored':
      return payload?.restoredFrom !== undefined
        ? `Restored structure from version ${payload.restoredFrom}`
        : 'Changed the tree';
    case 'tree.node.moved':
      return `Moved “${snapshotLabel(snapshot, payload?.nodeId)}”`;
    case 'tree.node.created':
      return `Added “${snapshotLabel(snapshot, payload?.nodeId)}”`;
    case 'tree.node.renamed':
      // The payload carries the label the node lost; the snapshot has the
      // label it now wears.
      return `Renamed “${payloadLabel(payload)}” to “${snapshotLabel(snapshot, payload?.nodeId)}”`;
    case 'tree.node.deleted':
      return `Removed “${payloadLabel(payload)}”`;
    case 'tree.node.visibility':
      return `Changed visibility of “${snapshotLabel(snapshot, payload?.nodeId)}”`;
    case 'tree.node.acl':
      return `Changed permissions of “${snapshotLabel(snapshot, payload?.nodeId)}”`;
    default:
      // Unknown event types, and snapshots with no recorded event.
      return 'Changed the tree';
  }
}

type SnapshotRow = {
  tree_version: string | number;
  source: TreeSnapshotSource;
  actor_id: string | null;
  actor_name: string | null;
  created_at: Date | string;
  snapshot: unknown;
};

type HistoryRow = SnapshotRow & {
  event_type: TreeEventType | null;
  payload: TreeEvent | null;
};

/** Postgres bigint ids and versions arrive as strings; the API serves numbers. */
function toActor(actorId: string | null, actorName: string | null): Actor | null {
  return actorId === null ? null : {id: actorId, name: actorName ?? ''};
}

/**
 * The recorded versions of one tree, newest first. Each row joins the
 * version's event only to describe it; the snapshot stays the record.
 */
export async function listTreeHistory(input: {
  documentId: string;
  limit?: number;
  beforeVersion?: number;
  db?: Queryable;
}): Promise<TreeHistoryPage> {
  const db = input.db ?? pool;
  const limit = input.limit ?? DEFAULT_HISTORY_LIMIT;
  const result = await db.query<HistoryRow>(
    `SELECT s.tree_version, s.source, s.actor_id, s.actor_name, s.created_at,
           s.snapshot, e.type AS event_type, e.payload
      FROM document_tree_snapshots s
      LEFT JOIN document_tree_events e
        ON e.document_id = s.document_id AND e.tree_version = s.tree_version
     WHERE s.document_id = $1
       AND ($2::bigint IS NULL OR s.tree_version < $2)
     ORDER BY s.tree_version DESC
     LIMIT $3`,
    [input.documentId, input.beforeVersion ?? null, limit + 1],
  );

  // The extra row, when present, only says another page exists.
  const rows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  const erasedRows = await db.query<{document_id: string}>(
    'SELECT document_id FROM tree_tombstones WHERE tree_document_id=$1 AND document_id IS NOT NULL',
    [input.documentId],
  ).catch((error: unknown) => {
    if ((error as {code?: string}).code === '42P01') return {rows: []};
    throw error;
  });
  const erased = new Set(erasedRows.rows.map((row) => row.document_id));
  return {
    versions: rows.map((row) => {
      const rowErased = parseTreeSnapshot(row.snapshot).nodes.some(
        (node) => node.contentDocumentId !== null && erased.has(node.contentDocumentId),
      );
      return {
        treeVersion: Number(row.tree_version),
        source: row.source,
        actor: toActor(row.actor_id, row.actor_name),
        createdAt: new Date(row.created_at).toISOString(),
        summary: rowErased ? 'Content erased' : summarizeTreeVersion({
          source: row.source,
          eventType: row.event_type,
          payload: row.payload,
          snapshot: parseTreeSnapshot(row.snapshot),
        }),
        eventType: row.event_type,
        nodeId: row.payload?.nodeId ?? null,
        ...(rowErased ? {contentStatus: 'erased' as const} : {}),
      };
    }),
    nextBeforeVersion:
      hasMore && rows.length > 0
        ? Number(rows[rows.length - 1]!.tree_version)
        : null,
  };
}

async function currentAudit(input: {
  documentId: string;
  target: TreeSnapshotState;
  db: Queryable;
}): Promise<{target: TreeSnapshotState; current: TreeSnapshotState}> {
  const selected = await input.db.query<{
    bucket: string; template_id: string | null; template_version: string | null;
    template_manifest_hash: string | null;
  }>(
    `SELECT d.bucket, t.template_id, t.template_version, t.template_manifest_hash
       FROM document_trees t JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1`,
    [input.documentId],
  );
  const row = selected.rows[0];
  if (row === undefined) throw new Error('Document tree not found');
  const rows = await loadTreeRows(input.documentId, input.db);
  if (row.template_id === null) {
    return {target: input.target, current: buildTreeSnapshot(rows)};
  }
  const pin: TreeTemplatePin = {
    id: row.template_id, version: row.template_version!, manifestHash: row.template_manifest_hash!,
  };
  const {manifest} = await loadExactTreeTemplate({
    pin, bucket: row.bucket, db: input.db, selection: 'existing-pin',
  });
  const current = buildTreeSnapshot(rows, {source: 'mutation', template: pin, manifest});
  if (input.target.schema !== 2) return {target: input.target, current};
  const target: TreeSnapshotState = {
    ...input.target,
    template: pin,
    nodes: input.target.nodes.map((node) => {
      // Retired historical types remain readable audit entries. For every
      // currently resolvable node the displayed authority is recomputed from
      // the live manifest, never accepted from the historical row.
      try {
        return {
          ...node,
          authoring: resolveTreeAuthoring(manifest, node),
          acl: selectExactNodeAcl(manifest, node),
        };
      } catch {
        return node;
      }
    }),
  };
  return {target, current};
}

/**
 * One recorded version: its exact frozen snapshot and the structural
 * difference from the current tree to that target. Unknown versions — and
 * documents without recorded history — return null.
 */
export async function loadTreeVersionDetail(input: {
  documentId: string;
  version: number;
  db?: Queryable;
}): Promise<TreeVersionDetail | null> {
  const db = input.db ?? pool;
  const result = await db.query<SnapshotRow>(
    `SELECT tree_version, source, actor_id, actor_name, created_at, snapshot
       FROM document_tree_snapshots
      WHERE document_id = $1 AND tree_version = $2
      LIMIT 1`,
    [input.documentId, input.version],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }

  const target = parseTreeSnapshot(row.snapshot);
  const audit = await currentAudit({documentId: input.documentId, target, db});
  let erased = false;
  for (const node of target.nodes) {
    if (node.contentDocumentId !== null && await isTreeContentErased(node.contentDocumentId,db)) { erased = true; break; }
  }
  return {
    treeVersion: Number(row.tree_version),
    ...(erased ? {contentStatus: 'erased' as const} : {}),
    source: row.source,
    actor: toActor(row.actor_id, row.actor_name),
    createdAt: new Date(row.created_at).toISOString(),
    snapshot: audit.target,
    diff: diffTreeSnapshots(audit.current, audit.target),
  };
}
