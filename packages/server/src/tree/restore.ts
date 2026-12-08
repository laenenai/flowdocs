import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import {
  orderSnapshotNodes,
  parseTreeSnapshot,
  validateTreeSnapshot,
  type SnapshotNode,
  type TreeSnapshotState,
} from './snapshot.js';
import {loadTreeRows} from './tree-db.js';
import type {TreeClaims, TreeEvent} from './types.js';
import {writeTreeVersion} from './version-writer.js';
import {assertTreeMigrationReady} from './migration-gate.js';

export type RestoreTreeInput = {
  documentId: string;
  version: number;
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
};

export type RestoreTreeResult = {
  treeVersion: number;
  restoredFrom: number;
  noop: boolean;
};

type TreeVersionRow = {tree_version: string | number};

function assertOwner(claims: TreeClaims): void {
  if (claims.role !== 'owner') {
    throw new HttpError(
      403,
      'Only the document owner can restore the tree',
      'TreeForbidden',
    );
  }
}

function invalidSnapshot(): HttpError {
  return new HttpError(
    409,
    'The recorded tree snapshot is invalid',
    'TreeSnapshotInvalid',
  );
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

/**
 * Replaces the live structure with a recorded target while retaining current
 * ACLs for surviving nodes. Validation finishes before the first write; the
 * version, restore event, and applied snapshot commit in the same transaction.
 */
export async function restoreTreeVersion(
  input: RestoreTreeInput,
): Promise<RestoreTreeResult> {
  assertOwner(input.claims);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const currentVersion = await loadTreeVersionForUpdate(
      client,
      input.documentId,
    );
    await assertTreeMigrationReady(input.documentId, client);
    if (currentVersion !== input.baseVersion) {
      throw new HttpError(
        409,
        'The document tree changed since it was read',
        'TreeVersionConflict',
        {currentVersion},
      );
    }
    if (input.version === currentVersion) {
      await client.query('COMMIT');
      return {
        treeVersion: currentVersion,
        restoredFrom: input.version,
        noop: true,
      };
    }

    const recorded = await client.query<{snapshot: unknown}>(
      `SELECT snapshot
         FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = $2`,
      [input.documentId, input.version],
    );
    if (recorded.rows[0] === undefined) {
      throw new HttpError(
        404,
        `Tree version not found: ${input.version}`,
        'TreeVersionNotFound',
      );
    }
    const target = parseTreeSnapshot(recorded.rows[0].snapshot);
    validateTreeSnapshot(target);

    const currentRows = await loadTreeRows(input.documentId, client);
    const currentById = new Map(currentRows.map((row) => [row.id, row]));
    for (const node of target.nodes) {
      const current = currentById.get(node.id);
      if (
        current !== undefined &&
        current.contentDocumentId !== node.contentDocumentId
      ) {
        throw invalidSnapshot();
      }
    }

    const targetIds = target.nodes.map((node) => node.id);
    // Host nodes have no document to validate. Never put their null pointers in
    // pg array parameters or report them as missing content.
    const contentDocumentIds = target.nodes
      .map((node) => node.contentDocumentId)
      .filter((id): id is string => id !== null);
    const crossTreeRows = await client.query<{id: string}>(
      `SELECT id
         FROM document_nodes
        WHERE document_id <> $1
          AND (id = ANY($2::text[]) OR content_document_id = ANY($3::text[]))
        LIMIT 1`,
      [input.documentId, targetIds, contentDocumentIds],
    );
    if (crossTreeRows.rows.length > 0) {
      throw invalidSnapshot();
    }

    const existingDocumentIds = new Set<string>();
    if (contentDocumentIds.length > 0) {
      const existingDocuments = await client.query<{id: string}>(
        `SELECT id FROM documents WHERE id = ANY($1::text[])`,
        [contentDocumentIds],
      );
      for (const row of existingDocuments.rows) existingDocumentIds.add(row.id);
    }
    const missingContentDocumentIds = contentDocumentIds
      .filter((id) => !existingDocumentIds.has(id))
      .sort();
    if (missingContentDocumentIds.length > 0) {
      throw new HttpError(
        409,
        'Some section content no longer exists',
        'TreeRestoreMissingContent',
        {missingContentDocumentIds},
      );
    }

    await client.query(`DELETE FROM document_nodes WHERE document_id = $1`, [
      input.documentId,
    ]);

    const appliedNodes: SnapshotNode[] = [];
    for (const node of orderSnapshotNodes(target)) {
      const acl = currentById.get(node.id)?.acl ?? {};
      await client.query(
        `INSERT INTO document_nodes
           (id, document_id, parent_id, position, kind, label,
            content_document_id, content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb, $8, $9, $10::jsonb)`,
        [
          node.id,
          input.documentId,
          node.parentId,
          node.position,
          node.label,
          node.contentDocumentId,
          node.content === undefined ? null : JSON.stringify(node.content),
          node.placementKey ?? null,
          node.sectionTypeKey ?? null,
          JSON.stringify(acl),
        ],
      );
      appliedNodes.push({...node, acl});
    }

    const version = await client.query<TreeVersionRow>(
      `UPDATE document_trees
          SET tree_version = tree_version + 1, updated_at = now()
        WHERE document_id = $1
        RETURNING tree_version`,
      [input.documentId],
    );
    const treeVersion = Number(version.rows[0]!.tree_version);
    const event: TreeEvent = {
      type: 'tree.restored',
      treeVersion,
      restoredFrom: input.version,
      at: new Date().toISOString(),
    };
    const snapshot: TreeSnapshotState = {
      schema: 1,
      rootId: target.rootId,
      nodes: appliedNodes,
    };
    const {eventSeq} = await writeTreeVersion(client, {
      documentId: input.documentId,
      treeVersion,
      source: 'restore',
      actor: input.actor,
      event,
      snapshot,
    });

    await client.query('COMMIT');

    // The event row is durable. A missed wake-up is repaired by event catch-up.
    try {
      await input.bus.publish({
        documentId: input.documentId,
        eventSeq,
        treeVersion,
      });
    } catch (error) {
      console.error('tree events: publish failed; catch-up will repair', error);
    }

    return {treeVersion, restoredFrom: input.version, noop: false};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
