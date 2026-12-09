import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {operationalError} from '../observability.js';
import {getExactTemplate} from '../templates/db.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreePlacement,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {assertValidTreeGraph, resolveTreeAuthoring, type TreePolicyNode} from '../templates/tree-policy.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import type {TemplateRecord} from '../templates/types.js';
import {templateManifestHash} from '../templates/validate.js';
import {HttpError} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import {invalidateTreeAfterCommit, type TreeRoomInvalidator} from './connection-invalidator.js';
import {
  buildTreeSnapshot,
  orderSnapshotNodes,
  parseTreeSnapshot,
  validateTreeSnapshot,
  type TreeSnapshotState,
} from './snapshot.js';
import {loadTreeRows} from './tree-db.js';
import type {TreeClaims, TreeEvent, TreeNodeRow} from './types.js';
import {writeNextTreeVersion} from './version-writer.js';
import {isTreeContentErased} from './activity-store.js';
import {readLifecycleDays} from './lifecycle.js';
import {rekeyStoredBlockIds} from './section-content.js';
import {
  invalidateSectionAcceptance,
  invalidateTreeAcceptance,
} from './review-invalidation.js';

export type RestoreTreeInput = {
  documentId: string;
  version: number;
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
  invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
  hostRegistry?: TreeHostRegistry;
  /** Task 11 supplies the durable ledger; Task 9 deliberately defaults to empty. */
  isContentErased?: (contentDocumentId: string) => Promise<boolean>;
};

export type RestoreTreeResult = {
  treeVersion: number;
  restoredFrom: number;
  noop: boolean;
};

type TreeVersionRow = {tree_version: string | number};
type CurrentState = {
  currentVersion: number;
  bucket: string;
  pin: TreeTemplatePin;
};

function assertOwner(claims: TreeClaims): void {
  if (claims.role !== 'owner') {
    throw new HttpError(403, 'Only the document owner can restore the tree', 'TreeForbidden');
  }
}

function policyConflict(reason: string, details?: Record<string, unknown>): never {
  throw new HttpError(409, 'The target structure conflicts with the current tree policy', 'TreeRestorePolicyConflict', {
    reason,
    ...details,
  });
}

function bondConflict(nodeId: string): never {
  throw new HttpError(409, 'A restored content bond does not match the current contract', 'TreeRestoreContentBondConflict', {nodeId});
}

function pinUnavailable(): never {
  throw new HttpError(409, 'The current tree or nested template pin is unavailable', 'TreeRestoreTemplateUnavailable');
}

function invalidSnapshot(): HttpError {
  return new HttpError(409, 'The recorded tree snapshot is invalid', 'TreeSnapshotInvalid');
}

async function lockedCurrentState(client: PoolClient, documentId: string): Promise<CurrentState> {
  const result = await client.query<{
    tree_version: string | number;
    bucket: string;
    template_id: string | null;
    template_version: string | null;
    template_manifest_hash: string | null;
  }>(
    `SELECT t.tree_version, d.bucket, t.template_id, t.template_version, t.template_manifest_hash
       FROM document_trees t JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1
      FOR UPDATE OF t`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  if (
    row.template_id === null || row.template_version === null || row.template_manifest_hash === null
  ) pinUnavailable();
  return {
    currentVersion: Number(row.tree_version),
    bucket: row.bucket,
    pin: {id: row.template_id, version: row.template_version, manifestHash: row.template_manifest_hash},
  };
}

function validExactRecord(record: TemplateRecord, pin: TreeTemplatePin): boolean {
  return record.templateId === pin.id && record.version === pin.version &&
    record.manifestHash === pin.manifestHash &&
    templateManifestHash(record.manifest) === record.manifestHash;
}

async function loadCurrentManifest(
  client: PoolClient,
  state: CurrentState,
  hostRegistry: TreeHostRegistry,
): Promise<TreeTemplateManifest> {
  try {
    const record = await getExactTemplate(state.pin.id, state.pin.version, {
      bucket: state.bucket, statuses: ['published', 'deprecated'], db: client,
    });
    if (record === null || !validExactRecord(record, state.pin)) pinUnavailable();
    const manifest = parseTreeTemplateManifest(record.manifest, hostRegistry);
    if (manifest.id !== state.pin.id || manifest.version !== state.pin.version) pinUnavailable();
    return manifest;
  } catch (error) {
    if (error instanceof HttpError && error.code === 'TreeRestoreTemplateUnavailable') throw error;
    pinUnavailable();
  }
}

function placements(manifest: TreeTemplateManifest): Map<string, TreePlacement> {
  const result = new Map<string, TreePlacement>();
  const pending = [manifest.tree.root];
  while (pending.length > 0) {
    const placement = pending.shift()!;
    result.set(placement.key, placement);
    pending.push(...placement.children);
  }
  return result;
}

async function expectedBond(
  _client: PoolClient,
  _state: CurrentState,
  manifest: TreeTemplateManifest,
  _index: ReadonlyMap<string, TreePlacement>,
  node: Pick<TreePolicyNode, 'placementKey' | 'sectionTypeKey'>,
  _cache: Map<string, TreeTemplatePin>,
): Promise<TreeContentBond> {
  const type = manifest.sectionTypes[node.sectionTypeKey];
  if (type === undefined) {
    policyConflict('unknown-placement-or-type', {sectionTypeKey: node.sectionTypeKey});
  }
  if (type.content.kind === 'host') {
    return structuredClone({
      kind: 'host', hostType: type.content.hostType, hostConfig: type.content.hostConfig,
      ...(type.content.hostRoleExpectations === undefined
        ? {}
        : {hostRoleExpectations: type.content.hostRoleExpectations}),
    });
  }
  return {kind: 'document'};
}

function policyNode(node: {
  id: string; parentId: string | null; position: number;
  placementKey: string | null; sectionTypeKey: string; content: TreeContentBond;
}): TreePolicyNode {
  return {
    id: node.id, parentId: node.parentId, position: node.position,
    placementKey: node.placementKey, sectionTypeKey: node.sectionTypeKey, content: node.content,
  };
}

/** Replaces structure (re-keying only missing block ids in section bodies); pin, permissions, and host state stay current. */
export async function restoreTreeVersion(input: RestoreTreeInput): Promise<RestoreTreeResult> {
  assertOwner(input.claims);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const state = await lockedCurrentState(client, input.documentId);
    if (state.currentVersion !== input.baseVersion) {
      throw new HttpError(409, 'The document tree changed since it was read', 'TreeVersionConflict', {
        currentVersion: state.currentVersion,
      });
    }

    const recorded = await client.query<{snapshot: unknown;created_at: Date | string}>(
      `SELECT snapshot,created_at FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = $2`,
      [input.documentId, input.version],
    );
    if (recorded.rows[0] === undefined) {
      throw new HttpError(404, `Tree version not found: ${input.version}`, 'TreeVersionNotFound');
    }
    const activityDays = readLifecycleDays(process.env).activity;
    if (new Date(recorded.rows[0].created_at).getTime() + activityDays * 86_400_000 <= Date.now()) {
      throw new HttpError(409,'The recorded tree activity has expired','TreeHistoryExpired');
    }
    const target = parseTreeSnapshot(recorded.rows[0].snapshot);
    validateTreeSnapshot(target);
    const manifest = await loadCurrentManifest(client, state, input.hostRegistry ?? DENY_ALL_TREE_HOSTS);
    if (input.version === state.currentVersion) {
      await client.query('COMMIT');
      return {treeVersion: state.currentVersion, restoredFrom: input.version, noop: true};
    }

    const currentRows = await loadTreeRows(input.documentId, client);
    const currentById = new Map(currentRows.map((row) => [row.id, row]));
    const currentRoot = currentRows.find((row) => row.parentId === null);
    const targetRoot = target.nodes.find((row) => row.parentId === null);
    if (currentRoot === undefined || targetRoot === undefined) throw invalidSnapshot();
    if (currentRoot.id !== target.rootId || target.rootId !== targetRoot.id) {
      policyConflict('root-identity');
    }
    if (
      currentRoot.contentDocumentId !== targetRoot.contentDocumentId ||
      !isDeepStrictEqual(currentRoot.content, targetRoot.content)
    ) bondConflict(targetRoot.id);

    for (const node of target.nodes) {
      const current = currentById.get(node.id);
      if (current !== undefined && (
        current.contentDocumentId !== node.contentDocumentId ||
        !isDeepStrictEqual(current.content, node.content)
      )) bondConflict(node.id);
    }

    const targetIds = target.nodes.map((node) => node.id);
    const targetIdSet = new Set(targetIds);
    for (const current of currentRows) {
      if (targetIdSet.has(current.id)) continue;
      if (current.content === null || current.content === undefined || current.sectionTypeKey == null) {
        policyConflict('current-provenance', {nodeId: current.id});
      }
      const policy = resolveTreeAuthoring(manifest, policyNode({
        id: current.id, parentId: current.parentId, position: current.position,
        placementKey: current.placementKey ?? null, sectionTypeKey: current.sectionTypeKey,
        content: current.content,
      }));
      if (policy.removal === 'forbid') policyConflict('removal-forbid-omission', {nodeId: current.id});
    }

    const index = placements(manifest);
    const nested = new Map<string, TreeTemplatePin>();
    const targetPolicyNodes: TreePolicyNode[] = [];
    for (const node of target.nodes) {
      const expected = await expectedBond(client, state, manifest, index, node, nested);
      if (!isDeepStrictEqual(node.content, expected)) bondConflict(node.id);
      targetPolicyNodes.push(policyNode(node));
    }
    try {
      assertValidTreeGraph(manifest, targetPolicyNodes);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'TreeRestoreContentBondConflict') throw error;
      policyConflict(error instanceof HttpError && error.code !== undefined ? error.code : 'invalid-final-graph');
    }

    const contentDocumentIds = [...new Set(target.nodes.map((node) => node.contentDocumentId)
      .filter((id): id is string => id !== null))].sort();
    const erased = input.isContentErased ?? isTreeContentErased;
    const erasedIds: string[] = [];
    for (const id of contentDocumentIds) {
      if (await erased(id)) erasedIds.push(id);
    }
    if (erasedIds.length > 0) {
      throw new HttpError(409, 'Some restore content has been erased', 'TreeRestoreContentErased', {
        erasedContentCount: erasedIds.length,
      });
    }

    const crossTreeRows = await client.query<{id: string}>(
      `SELECT id FROM document_nodes
        WHERE document_id <> $1 AND (id = ANY($2::text[]) OR content_document_id = ANY($3::text[])) LIMIT 1`,
      [input.documentId, targetIds, contentDocumentIds],
    );
    if (crossTreeRows.rows.length > 0) throw invalidSnapshot();

    const documents = contentDocumentIds.length === 0 ? {rows: []} : await client.query<{
      id: string; bucket: string;
    }>(
      `SELECT id, bucket FROM documents
        WHERE id = ANY($1::text[]) FOR SHARE`,
      [contentDocumentIds],
    );
    const documentById = new Map(documents.rows.map((row) => [row.id, row]));
    const missingContentDocumentIds = contentDocumentIds.filter((id) => !documentById.has(id));
    if (missingContentDocumentIds.length > 0) {
      throw new HttpError(409, 'Some section content no longer exists', 'TreeRestoreMissingContent', {
        missingContentDocumentIds,
      });
    }
    for (const row of documents.rows) {
      if (row.bucket !== state.bucket) bondConflict(row.id);
    }

    if (contentDocumentIds.length > 0) {
      const markers = await client.query<{content_document_id: string; tree_document_id: string}>(
        `SELECT content_document_id, tree_document_id FROM document_tree_content
          WHERE content_document_id = ANY($1::text[]) FOR KEY SHARE`,
        [contentDocumentIds],
      );
      const retainedByThisTree = new Set<string>();
      for (const marker of markers.rows) {
        if (marker.tree_document_id !== input.documentId) bondConflict(marker.content_document_id);
        retainedByThisTree.add(marker.content_document_id);
      }
      const unretained = contentDocumentIds.filter((id) => !retainedByThisTree.has(id));
      if (unretained.length > 0) {
        policyConflict('content-not-retained-by-tree', {contentDocumentIds: unretained});
      }
    }

    const liveBlockIds = new Map<string, string>();
    for (const row of currentRows) {
      for (const block of row.blocks) {
        liveBlockIds.set(`${row.id}\u0000${block.blockKey}`, block.blockId);
      }
    }
    const rekeys = new Map<string, Map<string, string>>();
    const appliedRows: TreeNodeRow[] = orderSnapshotNodes(target).map((node) => {
      const blocks = node.blocks.map((block) => {
        const liveBlockId = liveBlockIds.get(`${node.id}\u0000${block.blockKey}`);
        if (liveBlockId !== undefined) {
          return {...block, blockId: liveBlockId};
        }
        const freshBlockId = randomUUID();
        if (
          node.contentDocumentId !== null &&
          block.blockId !== freshBlockId
        ) {
          const replacements =
            rekeys.get(node.contentDocumentId) ?? new Map<string, string>();
          replacements.set(block.blockId, freshBlockId);
          rekeys.set(node.contentDocumentId, replacements);
        }
        return {...block, blockId: freshBlockId};
      });
      return {
        id: node.id, documentId: input.documentId, parentId: node.parentId, position: node.position,
        kind: 'section', label: node.label, contentDocumentId: node.contentDocumentId,
        content: structuredClone(node.content), placementKey: node.placementKey,
        sectionTypeKey: node.sectionTypeKey,
        blocks,
        acl: selectExactNodeAcl(manifest, node),
      };
    });
    const changedNodes = appliedRows.filter((node) => {
      const current = currentById.get(node.id);
      return current === undefined ||
        current.parentId !== node.parentId ||
        current.position !== node.position ||
        current.placementKey !== node.placementKey ||
        current.sectionTypeKey !== node.sectionTypeKey ||
        current.label !== node.label ||
        !isDeepStrictEqual(current.blocks, node.blocks);
    });

    for (const removed of currentRows.filter((row) => !targetIdSet.has(row.id))) {
      await invalidateSectionAcceptance(client, {
        documentId: input.documentId,
        nodeId: removed.id,
        actor: input.actor,
        reason: 'Section removed by tree restore',
      });
    }

    for (const [contentDocumentId, replacements] of rekeys) {
      await rekeyStoredBlockIds({
        documentId: contentDocumentId,
        replacements,
        client,
      });
    }

    // All validation is complete. Node rows are replaced and a re-seeded block
    // id is mirrored into its content body; nested history, retained markers,
    // and the current pin are left untouched.
    await client.query(`DELETE FROM document_nodes WHERE document_id = $1`, [input.documentId]);
    for (const node of appliedRows) {
      await client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label, content_document_id,
           content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb, $8, $9, $10::jsonb)`,
        [node.id, input.documentId, node.parentId, node.position, node.label,
          node.contentDocumentId, JSON.stringify(node.content), node.placementKey,
          node.sectionTypeKey, JSON.stringify(node.acl)],
      );
      for (const block of node.blocks) {
        await client.query(
          `INSERT INTO tree_section_blocks
             (tree_document_id, node_id, block_id, block_key, block_type, ordinal,
              required, readonly, locked, label, instructions, placement,
              section_type_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13)`,
          [
            input.documentId, node.id, block.blockId, block.blockKey, block.blockType,
            block.ordinal, block.required, block.readonly, block.locked,
            JSON.stringify(block.label),
            block.instructions === null ? null : JSON.stringify(block.instructions),
            node.placementKey, node.sectionTypeKey,
          ],
        );
      }
    }

    for (const node of changedNodes) {
      await invalidateSectionAcceptance(client, {
        documentId: input.documentId,
        nodeId: node.id,
        actor: input.actor,
        reason: 'Tree restored',
      });
    }
    await invalidateTreeAcceptance(client, {
      documentId: input.documentId,
      actor: input.actor,
      reason: 'Tree restored',
      force: true,
    });

    const snapshot = buildTreeSnapshot(appliedRows, {
      source: 'restore', template: state.pin, manifest,
    });
    const event: Omit<TreeEvent, 'treeVersion' | 'at'> = {
      type: 'tree.restored', restoredFrom: input.version,
    };
    const written = await writeNextTreeVersion(client, {
      documentId: input.documentId, currentVersion: state.currentVersion,
      source: 'restore', actor: input.actor, event, snapshot,
    });
    await client.query('COMMIT');
    await invalidateTreeAfterCommit(input.documentId, written.eventSeq, input.invalidator);
    try {
      await input.bus.publish({
        documentId: input.documentId, eventSeq: written.eventSeq, treeVersion: written.treeVersion,
      });
    } catch (error) {
      operationalError('TreeRestoreFailed','/api/documents/:id/tree');
    }
    return {treeVersion: written.treeVersion, restoredFrom: input.version, noop: false};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
