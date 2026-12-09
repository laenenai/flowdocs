/**
 * Transaction-local writer for tree versions.
 *
 * Every mutation that bumps `tree_version` must freeze the resulting
 * structure in the same transaction: one immutable snapshot row and one
 * audit event per version, so committed history can never lag the tree it
 * describes. Nothing here commits or publishes — the caller owns the
 * transaction boundary and the bus wake-up.
 */

import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {loadExactTreeTemplate} from '../templates/tree-loader.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import {
  buildTreeSnapshot,
  validateTreeSnapshot,
  type TreeSnapshotSource,
  type TreeSnapshotState,
} from './snapshot.js';
import {loadTreeRows} from './tree-db.js';
import {appendSecurityLedgerEntry} from './activity-store.js';
import type {TreeEvent} from './types.js';

export type {TreeSnapshotSource} from './snapshot.js';

/** Builds the snapshot of current rows, resolving any live pin/policy afresh. */
export async function buildCurrentTreeSnapshot(
  client: PoolClient,
  documentId: string,
  current?: {
    source?: TreeSnapshotSource;
    template?: TreeTemplatePin;
    manifest?: TreeTemplateManifest;
  },
): Promise<TreeSnapshotState> {
  let template = current?.template;
  let manifest = current?.manifest;
  if (template === undefined || manifest === undefined) {
    const selected = await client.query<{
      bucket: string;
      template_id: string | null;
      template_version: string | null;
      template_manifest_hash: string | null;
    }>(
      `SELECT d.bucket, t.template_id, t.template_version, t.template_manifest_hash
         FROM document_trees t JOIN documents d ON d.id = t.document_id
        WHERE t.document_id = $1`,
      [documentId],
    );
    const row = selected.rows[0];
    if (row === undefined) throw new Error('Document tree not found');
    if (row.template_id !== null) {
      template = {
        id: row.template_id,
        version: row.template_version!,
        manifestHash: row.template_manifest_hash!,
      };
      if (manifest === undefined) {
        manifest = (await loadExactTreeTemplate({
          pin: template, bucket: row.bucket, db: client, selection: 'existing-pin',
        })).manifest;
      }
    }
  }
  if (template === undefined || manifest === undefined) {
    throw new Error('A tree snapshot requires its exact pinned template');
  }
  const rows = await loadTreeRows(documentId, client);
  return buildTreeSnapshot(rows, {
    source: current?.source ?? 'mutation',
    template,
    manifest,
  });
}

async function insertTreeSnapshot(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    source: TreeSnapshotSource;
    snapshot: TreeSnapshotState;
    actor?: Actor;
  },
): Promise<void> {
  validateTreeSnapshot(input.snapshot);
  await client.query(
    `INSERT INTO document_tree_snapshots
        (document_id, tree_version, source, snapshot, actor_id, actor_name)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     ON CONFLICT (document_id, tree_version) DO NOTHING`,
    [
      input.documentId,
      input.treeVersion,
      input.source,
      JSON.stringify(input.snapshot),
      input.actor?.id ?? null,
      input.actor?.name ?? null,
    ],
  );
}

/**
 * Freezes the current structure as the snapshot of one version. The
 * conflict clause keeps the first writer authoritative: an existing
 * snapshot is never overwritten.
 */
export async function writeCurrentTreeSnapshot(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    source: TreeSnapshotSource;
    actor?: Actor;
  },
): Promise<TreeSnapshotState> {
  const snapshot = await buildCurrentTreeSnapshot(client, input.documentId, {source: input.source});
  await insertTreeSnapshot(client, {...input, snapshot});
  return snapshot;
}

/**
 * Creates the snapshot for a version that predates the snapshot writer
 * (the migration backfill or an already-existing tree). A no-op when
 * the version already has one.
 */
export async function ensureTreeSnapshot(
  client: PoolClient,
  input: {documentId: string; treeVersion: number},
): Promise<TreeSnapshotState> {
  return writeCurrentTreeSnapshot(client, {...input, source: 'mutation'});
}

/**
 * Appends the audit event and freezes the snapshot for one new version,
 * in the caller's transaction. Returns the global event cursor and the
 * event row's DB timestamp as an ISO string; publishing stays with the
 * caller.
 */
export type NextTreeVersionResult = {
  treeVersion: number;
  eventSeq: number;
  event: TreeEvent;
};

/**
 * Advances exactly one locked tree version and writes its one event/snapshot.
 * The optimistic version predicate is retained even though callers hold the
 * row lock, making an accidental unlocked second writer fail closed.
 */
export async function writeNextTreeVersion(
  client: PoolClient,
  input: {
    documentId: string;
    currentVersion: number;
    source: TreeSnapshotSource;
    actor: Actor;
    event: Omit<TreeEvent, 'treeVersion' | 'at'> & {at?: string};
    snapshot: TreeSnapshotState;
  },
): Promise<NextTreeVersionResult> {
  const updated = await client.query<{tree_version: string | number}>(
    `UPDATE document_trees
        SET tree_version = tree_version + 1, updated_at = now()
      WHERE document_id = $1 AND tree_version = $2
      RETURNING tree_version`,
    [input.documentId, input.currentVersion],
  );
  const row = updated.rows[0];
  if (row === undefined) {
    throw new Error('The locked document tree version could not be advanced exactly once');
  }
  const treeVersion = Number(row.tree_version);
  if (treeVersion !== input.currentVersion + 1) {
    throw new Error('The document tree version advanced by more than one');
  }
  const audit = await writeTreeVersion(client, {
    documentId: input.documentId,
    treeVersion,
    source: input.source,
    actor: input.actor,
    event: {
      ...input.event,
      treeVersion,
      at: input.event.at ?? new Date().toISOString(),
    },
    snapshot: input.snapshot,
  });
  return {
    treeVersion,
    eventSeq: audit.eventSeq,
    event: {
      ...input.event,
      treeVersion,
      at: audit.createdAt,
    },
  };
}

/**
 * Appends one stream-only event without advancing tree_version. Review and
 * lock transitions use this so SSE subscribers receive durable evidence and a
 * replay cursor while editing rooms and optimistic concurrency stay stable.
 */
export async function writeTreeStreamEvent(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    event: TreeEvent;
    actor: Actor;
    reviewOnly?: boolean;
  },
): Promise<{eventSeq: number; createdAt: string}> {
  const inserted = await client.query<{
    event_seq: string | number;
    created_at: Date | string;
  }>(
    `INSERT INTO document_tree_events
        (id, document_id, tree_version, type, node_id, parent_id, position,
         payload, actor_id, actor_name, review_only)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)
     RETURNING event_seq, created_at`,
    [
      randomUUID(),
      input.documentId,
      input.treeVersion,
      input.event.type,
      input.event.nodeId ?? null,
      input.event.parentId ?? null,
      input.event.position ?? null,
      JSON.stringify(input.event),
      input.actor.id,
      input.actor.name,
      input.reviewOnly === true,
    ],
  );
  const row = inserted.rows[0]!;
  return {
    eventSeq: Number(row.event_seq),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function writeTreeVersion(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    source: TreeSnapshotSource;
    actor: Actor;
    event: TreeEvent;
    snapshot: TreeSnapshotState;
  },
): Promise<{eventSeq: number; createdAt: string}> {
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
      input.treeVersion,
      input.event.type,
      input.event.nodeId ?? null,
      input.event.parentId ?? null,
      input.event.position ?? null,
      JSON.stringify(input.event),
      input.actor.id,
      input.actor.name,
    ],
  );
  const row = inserted.rows[0]!;
  const securityEvent = input.event.type === 'tree.node.acl' ? 'tree.acl.changed'
    : input.event.type === 'tree.node.visibility' ? 'tree.policy.changed' : null;
  if (securityEvent !== null) {
    await appendSecurityLedgerEntry({
      eventType: securityEvent,treeDocumentId: input.documentId,
      documentId: input.documentId,actorId: input.actor.id,
      occurredAt: new Date(row.created_at),
      payload: {
        ...(input.event.planHash === undefined ? {} : {planHash: input.event.planHash}),
        ...(input.event.target?.manifestHash === undefined ? {} : {manifestHash: input.event.target.manifestHash}),
        status: 'complete',
      },
    },client);
  }
  await insertTreeSnapshot(client, {
    documentId: input.documentId,
    treeVersion: input.treeVersion,
    source: input.source,
    snapshot: input.snapshot,
    actor: input.actor,
  });
  return {
    eventSeq: Number(row.event_seq),
    createdAt: new Date(row.created_at).toISOString(),
  };
}
