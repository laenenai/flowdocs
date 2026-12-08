import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {createDocumentFromTemplate, createDocumentRecord} from '../db.js';
import {pool} from '../db-pool.js';
import {operationalError} from '../observability.js';
import {insertVersionAt} from '../history-db.js';
import {treeAuthoringMutations} from '../metrics.js';
import {createInitialState} from '../seed.js';
import {getExactTemplate} from '../templates/db.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {buildTemplateState} from '../templates/instantiate.js';
import type {CompiledTreeNode, TreeContentBond} from '../templates/tree-compile.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreePlacement,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {
  assertValidTreeGraph,
  planTreeMutation,
  type TreeMutationCommand,
  type TreePolicyNode,
} from '../templates/tree-policy.js';
import {
  assertDocumentTemplateManifest,
  type DocumentTemplateManifest,
  type LocalizedText,
  type TemplateRecord,
} from '../templates/types.js';
import {parseTemplateManifest, templateManifestHash} from '../templates/validate.js';
import {HttpError} from '../types.js';
import {isReservedTreeOwner} from './claims.js';
import type {TreeEventBus} from './event-bus.js';
import {invalidateTreeAfterCommit, type TreeRoomInvalidator} from './connection-invalidator.js';
import {assertTreeMigrationReady} from './migration-gate.js';
import {loadTreeRows} from './tree-db.js';
import type {TreeClaims, TreeEvent, TreeNodeRow, VisibleTreeNode} from './types.js';
import {
  buildCurrentTreeSnapshot,
  ensureTreeSnapshot,
  writeNextTreeVersion,
} from './version-writer.js';

const POSITION_OFFSET = 1_000_000;

export type AuthoringInput = {
  documentId: string;
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
  invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
  hostRegistry?: TreeHostRegistry;
};

type LockedTree = {
  currentVersion: number;
  bucket: string;
  owner: Actor;
  pin: TreeTemplatePin;
  manifest: TreeTemplateManifest;
  rows: TreeNodeRow[];
};

type PendingEvent = Omit<TreeEvent, 'treeVersion' | 'at'> & {at?: string};

type TransactionResult<T> = {
  value: T;
  event?: PendingEvent;
};

type VersionedResult<T> = T & {treeVersion: number};

export function assertTreeAuthoringOwner(claims: TreeClaims): void {
  if (
    claims.scope === undefined || claims.binding === undefined ||
    !isReservedTreeOwner({...claims, scope: claims.scope, binding: claims.binding})
  ) {
    throw new HttpError(403, 'Only the unbound tree-wide owner may edit tree structure', 'TreeForbidden');
  }
}

function pinUnavailable(): never {
  throw new HttpError(409, 'The pinned tree or nested template is unavailable', 'TreeTemplateUnavailable');
}

function validExactRecord(record: TemplateRecord, pin: {id: string; version: string; manifestHash?: string}): boolean {
  return record.templateId === pin.id && record.version === pin.version &&
    (pin.manifestHash === undefined || record.manifestHash === pin.manifestHash) &&
    templateManifestHash(record.manifest) === record.manifestHash;
}

async function lockedState(client: PoolClient, documentId: string, baseVersion: number) {
  const result = await client.query<{
    tree_version: string | number;
    bucket: string;
    key: string;
    template_id: string | null;
    template_version: string | null;
    template_manifest_hash: string | null;
    created_by: string | null;
    created_by_name: string | null;
  }>(
    `SELECT t.tree_version, d.bucket, d.key, t.template_id, t.template_version,
            t.template_manifest_hash, d.created_by, d.created_by_name
       FROM document_trees t
       JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1
      FOR UPDATE OF t`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  const currentVersion = Number(row.tree_version);
  if (currentVersion !== baseVersion) {
    throw new HttpError(409, 'The document tree changed since it was read', 'TreeVersionConflict', {currentVersion});
  }
  await assertTreeMigrationReady(documentId, client);
  if (row.template_id === null || row.template_version === null || row.template_manifest_hash === null) {
    return {
      currentVersion, bucket: row.bucket, pin: null,
      createdBy: row.created_by, createdByName: row.created_by_name,
    };
  }
  return {
    currentVersion,
    bucket: row.bucket,
    pin: {id: row.template_id, version: row.template_version, manifestHash: row.template_manifest_hash},
    createdBy: row.created_by,
    createdByName: row.created_by_name,
  };
}

async function loadCurrentManifest(
  client: PoolClient,
  bucket: string,
  pin: TreeTemplatePin | null,
  hostRegistry: TreeHostRegistry,
): Promise<TreeTemplateManifest> {
  if (pin === null) pinUnavailable();
  let record: TemplateRecord | null;
  try {
    record = await getExactTemplate(pin.id, pin.version, {
      bucket, statuses: ['published', 'deprecated'], db: client,
    });
  } catch {
    pinUnavailable();
  }
  if (record === null || record.schemaVersion !== 3 || !validExactRecord(record, pin)) pinUnavailable();
  try {
    const manifest = parseTreeTemplateManifest(record.manifest, hostRegistry);
    if (manifest.id !== pin.id || manifest.version !== pin.version || record.manifest.schema !== 3 || record.manifest.kind !== 'tree') {
      pinUnavailable();
    }
    return manifest;
  } catch {
    pinUnavailable();
  }
}

async function loadLockedTree(
  client: PoolClient,
  input: AuthoringInput,
): Promise<LockedTree> {
  // The command's owner authority and optimistic version are rechecked only
  // after the exclusive tree row lock; no reference or policy work precedes it.
  assertTreeAuthoringOwner(input.claims);
  const state = await lockedState(client, input.documentId, input.baseVersion);
  assertTreeAuthoringOwner(input.claims);
  const manifest = await loadCurrentManifest(
    client, state.bucket, state.pin, input.hostRegistry ?? DENY_ALL_TREE_HOSTS,
  );
  const rows = await loadTreeRows(input.documentId, client);
  return {
    currentVersion: state.currentVersion,
    bucket: state.bucket,
    owner: {
      id: state.createdBy ?? input.actor.id,
      name: state.createdByName ?? input.actor.name,
    },
    pin: state.pin!,
    manifest,
    rows,
  };
}

function policyNodes(rows: readonly TreeNodeRow[]): TreePolicyNode[] {
  return rows.map((row) => {
    if (row.content === null || row.content === undefined || row.sectionTypeKey === null || row.sectionTypeKey === undefined) {
      throw new HttpError(409, 'Pinned tree node provenance is incomplete', 'TreeTemplateUnavailable');
    }
    return {
      id: row.id, parentId: row.parentId, position: row.position,
      placementKey: row.placementKey ?? null, sectionTypeKey: row.sectionTypeKey,
      content: row.content,
    };
  });
}

function visible(row: {
  id: string;
  parentId: string | null;
  position: number;
  label: string;
  contentDocumentId: string | null;
  content: TreeContentBond;
  placementKey: string | null;
  sectionTypeKey: string;
}): VisibleTreeNode {
  return {
    id: row.id, parentId: row.parentId, position: row.position, kind: 'section',
    label: row.label, contentDocumentId: row.contentDocumentId,
    content: row.content, placementKey: row.placementKey, sectionTypeKey: row.sectionTypeKey,
  };
}

export function toVisibleTreeNode(row: TreeNodeRow): VisibleTreeNode {
  if (row.content === null || row.content === undefined || row.sectionTypeKey === null || row.sectionTypeKey === undefined) {
    throw new HttpError(409, 'Pinned tree node provenance is incomplete', 'TreeTemplateUnavailable');
  }
  return visible({
    ...row, content: row.content, placementKey: row.placementKey ?? null,
    sectionTypeKey: row.sectionTypeKey,
  });
}

async function verifyExistingNestedPins(
  client: PoolClient,
  locked: LockedTree,
): Promise<void> {
  const checked = new Map<string, Promise<void>>();
  for (const row of locked.rows) {
    if (row.content?.kind !== 'document' || row.content.template === null) continue;
    const pin = row.content.template;
    // Deduplicate lookups per exact immutable pin, never merely id/version:
    // every distinct stored manifestHash must independently match the registry.
    const key = `${pin.id}@${pin.version}@${pin.manifestHash}`;
    if (checked.has(key)) continue;
    checked.set(key, (async () => {
      let record: TemplateRecord | null;
      try {
        record = await getExactTemplate(pin.id, pin.version, {
          bucket: locked.bucket, statuses: ['published', 'deprecated'], db: client,
        });
      } catch {
        pinUnavailable();
      }
      if (record === null || record.schemaVersion === 3 || !validExactRecord(record, pin)) pinUnavailable();
    })());
  }
  await Promise.all(checked.values());
}

async function transact<CommandResult>(
  input: AuthoringInput,
  operation: 'add' | 'rename' | 'remove' | 'move',
  handler: (
    client: PoolClient,
    locked: LockedTree,
    reserveHistory: () => Promise<void>,
  ) => Promise<TransactionResult<CommandResult>>,
): Promise<{value: VersionedResult<CommandResult>; event?: TreeEvent; eventSeq?: number}> {
  assertTreeAuthoringOwner(input.claims);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await loadLockedTree(client, input);
    await verifyExistingNestedPins(client, locked);
    const reserveHistory = async (): Promise<void> => {
      await ensureTreeSnapshot(client, {
        documentId: input.documentId, treeVersion: locked.currentVersion,
      });
    };
    const pending = await handler(client, locked, reserveHistory);
    if (pending.event === undefined) {
      await client.query('COMMIT');
      return {value: {...pending.value, treeVersion: locked.currentVersion}};
    }
    const snapshot = await buildCurrentTreeSnapshot(client, input.documentId, {
      source: 'mutation', template: locked.pin, manifest: locked.manifest,
    });
    const written = await writeNextTreeVersion(client, {
      documentId: input.documentId,
      currentVersion: locked.currentVersion,
      source: 'mutation',
      actor: input.actor,
      event: pending.event,
      snapshot,
    });
    await client.query('COMMIT');
    treeAuthoringMutations.inc({operation, outcome: 'success'});
    return {
      value: {...pending.value, treeVersion: written.treeVersion},
      event: written.event,
      eventSeq: written.eventSeq,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function publishAfterCommit(
  input: AuthoringInput,
  treeVersion: number,
  eventSeq: number | undefined,
): Promise<void> {
  if (eventSeq === undefined) return;
  await invalidateTreeAfterCommit(input.documentId, eventSeq, input.invalidator);
  try {
    await input.bus.publish({documentId: input.documentId, eventSeq, treeVersion});
  } catch (error) {
    operationalError('TreeAuthoringFailed','/api/documents/:id/tree');
  }
}

function templateKey(id: string, version: string): string {
  return `${id}@${version}`;
}

function resolveText(value: LocalizedText, defaultLocale: string): string {
  if (typeof value === 'string') return value;
  return value[defaultLocale as 'en' | 'ar'] ?? value.en ?? value.ar ?? '';
}

type Nested = {record: TemplateRecord; manifest: DocumentTemplateManifest};

async function loadNestedForAdd(
  client: PoolClient,
  bucket: string,
  ref: {id: string; version: string},
  cache: Map<string, Nested>,
): Promise<Nested> {
  const key = templateKey(ref.id, ref.version);
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  let record: TemplateRecord | null;
  try {
    record = await getExactTemplate(ref.id, ref.version, {
      bucket, statuses: ['published'], db: client,
    });
    if (record === null || record.schemaVersion === 3 || !validExactRecord(record, ref)) pinUnavailable();
    const manifest = assertDocumentTemplateManifest(parseTemplateManifest(record.manifest));
    if (manifest.id !== ref.id || manifest.version !== ref.version) pinUnavailable();
    const loaded = {record, manifest};
    cache.set(key, loaded);
    return loaded;
  } catch {
    pinUnavailable();
  }
}

function descriptor(
  manifest: TreeTemplateManifest,
  placement: TreePlacement | null,
  sectionTypeKey: string,
) {
  const type = manifest.sectionTypes[sectionTypeKey]!;
  return placement?.content ?? type.content;
}

async function bondForAdd(
  client: PoolClient,
  locked: LockedTree,
  content: ReturnType<typeof descriptor>,
  nested: Map<string, Nested>,
): Promise<TreeContentBond> {
  if (content.kind === 'host') {
    return structuredClone({
      kind: 'host', hostType: content.hostType, hostConfig: content.hostConfig,
      ...(content.hostRoleExpectations === undefined
        ? {}
        : {hostRoleExpectations: content.hostRoleExpectations}),
    });
  }
  if (content.template === undefined) return {kind: 'document', template: null};
  const selected = await loadNestedForAdd(client, locked.bucket, content.template, nested);
  return {
    kind: 'document',
    template: {
      id: selected.record.templateId, version: selected.record.version,
      manifestHash: selected.record.manifestHash,
    },
  };
}

async function createContentDocument(
  client: PoolClient,
  input: AuthoringInput,
  locked: LockedTree,
  node: CompiledTreeNode,
  nested: Map<string, Nested>,
): Promise<void> {
  if (node.content.kind !== 'document' || node.contentDocumentId === null) return;
  const key = `.flowdoc-tree/${input.documentId}/${node.id}`;
  const pin = node.content.template;
  let state: Uint8Array;
  if (pin === null) {
    state = createInitialState();
    await createDocumentRecord(
      node.contentDocumentId, locked.bucket, key, node.label, state,
      {client, createdBy: locked.owner.id, createdByName: locked.owner.name},
    );
  } else {
    const selected = await loadNestedForAdd(client, locked.bucket, pin, nested);
    const built = buildTemplateState(selected.manifest, locked.manifest.defaultLocale);
    state = built.state;
    await createDocumentFromTemplate({
      id: node.contentDocumentId, bucket: locked.bucket, key, title: node.label,
      state, template: selected.record, sections: built.sections, blocks: built.blocks,
      createdBy: locked.owner.id, createdByName: locked.owner.name, client,
    });
  }
  const inserted = await insertVersionAt(
    node.contentDocumentId, input.actor, [input.actor], 'Document created', state,
    new Date(), undefined, client,
  );
  if (inserted === null) throw new Error(`Could not record creation history for ${node.contentDocumentId}`);
  await client.query(
    `INSERT INTO document_tree_content (content_document_id, tree_document_id)
     VALUES ($1, $2)`,
    [node.contentDocumentId, input.documentId],
  );
}

async function insertCompiledNode(
  client: PoolClient,
  input: AuthoringInput,
  locked: LockedTree,
  node: CompiledTreeNode,
): Promise<void> {
  const acl = selectExactNodeAcl(locked.manifest, {
    sectionTypeKey: node.sectionTypeKey, placementKey: node.placementKey,
  });
  await client.query(
    `INSERT INTO document_nodes
       (id, document_id, parent_id, position, kind, label, content_document_id,
        content, placement_key, section_type_key, acl)
     VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb, $8, $9, $10::jsonb)`,
    [
      node.id, input.documentId, node.parentId, node.position, node.label,
      node.contentDocumentId, JSON.stringify(node.content), node.placementKey,
      node.sectionTypeKey, JSON.stringify(acl),
    ],
  );
}

async function applyParentPositions(
  client: PoolClient,
  documentId: string,
  parentId: string | null,
  nodes: readonly TreePolicyNode[],
): Promise<void> {
  if (parentId === null) return;
  const siblings = nodes.filter((node) => node.parentId === parentId)
    .sort((left, right) => left.position - right.position);
  await client.query(
    `UPDATE document_nodes SET position = position + $3, updated_at = now()
      WHERE document_id = $1 AND parent_id = $2`,
    [documentId, parentId, POSITION_OFFSET],
  );
  if (siblings.length === 0) return;
  const parameters: unknown[] = [documentId, parentId];
  const clauses: string[] = [];
  siblings.forEach((node, index) => {
    parameters.push(node.id, index);
    clauses.push(`WHEN $${parameters.length - 1} THEN $${parameters.length}`);
  });
  await client.query(
    `UPDATE document_nodes
        SET position = CASE id ${clauses.join(' ')} ELSE position END,
            updated_at = now()
      WHERE document_id = $1 AND parent_id = $2`,
    parameters,
  );
}

function findPlacement(manifest: TreeTemplateManifest, placementKey: string): TreePlacement {
  const pending = [manifest.tree.root];
  while (pending.length > 0) {
    const placement = pending.shift()!;
    if (placement.key === placementKey) return placement;
    pending.push(...placement.children);
  }
  throw new HttpError(422, 'Placement is not declared by the pinned template', 'TreeTemplateReferenceInvalid');
}

async function compileAdditions(
  client: PoolClient,
  input: AuthoringInput & {parentId: string; sectionTypeKey: string; placementKey: string | null; position: number; label?: string},
  locked: LockedTree,
  normalizedPosition: number,
): Promise<CompiledTreeNode[]> {
  const rootPlacement = input.placementKey === null ? null : findPlacement(locked.manifest, input.placementKey);
  const nested = new Map<string, Nested>();
  const result: CompiledTreeNode[] = [];
  const visit = async (
    placement: TreePlacement | null,
    sectionTypeKey: string,
    parentId: string,
    position: number,
    customLabel?: string,
  ): Promise<void> => {
    const id = randomUUID();
    const content = await bondForAdd(client, locked, descriptor(locked.manifest, placement, sectionTypeKey), nested);
    const type = locked.manifest.sectionTypes[sectionTypeKey]!;
    const defaultLabel = resolveText(placement?.label ?? type.label, locked.manifest.defaultLocale);
    const node: CompiledTreeNode = {
      id, parentId, position, kind: 'section', label: customLabel ?? defaultLabel,
      contentDocumentId: content.kind === 'document' ? randomUUID() : null,
      content, placementKey: placement?.key ?? null, sectionTypeKey,
    };
    result.push(node);
    const children = placement?.children.filter((child) => child.authoring?.initial === undefined || child.authoring.initial === 'included') ?? [];
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      await visit(child, child.type, id, index);
    }
  };
  await visit(rootPlacement, input.sectionTypeKey, input.parentId, normalizedPosition, input.label);
  return result;
}

export async function addTreeNode(
  input: AuthoringInput & {
    parentId: string;
    sectionTypeKey: string;
    placementKey: string | null;
    position: number;
    label?: string;
  },
): Promise<{treeVersion: number; node: VisibleTreeNode; nodes: VisibleTreeNode[]; placementMap?: Record<string, string>}> {
  const command: TreeMutationCommand = {
    kind: 'add', parentId: input.parentId, sectionTypeKey: input.sectionTypeKey,
    placementKey: input.placementKey, position: input.position,
    ...(input.label === undefined ? {} : {label: input.label}),
  };
  const completion = await transact(input, 'add', async (client, locked, reserveHistory) => {
    const current = policyNodes(locked.rows);
    const plan = planTreeMutation(locked.manifest, current, command);
    const additions = await compileAdditions(client, input, locked, plan.normalizedPosition!);
    const high = await client.query<{max: string | null}>(
      `SELECT max(position)::text AS max FROM document_nodes
        WHERE document_id = $1 AND parent_id = $2`,
      [input.documentId, input.parentId],
    );
    const temporaryRootPosition = Number(high.rows[0]?.max ?? -1) + 2 * POSITION_OFFSET;
    const insertionRows = additions.map((node, index) => index === 0
      ? {...node, position: temporaryRootPosition}
      : node);
    const actualRows = [
      ...locked.rows.map((row) => ({...row})),
      ...additions.map((node) => ({
        id: node.id, documentId: input.documentId, parentId: node.parentId,
        position: node.id === additions[0]!.id ? plan.normalizedPosition! : node.position,
        kind: 'section' as const, label: node.label, contentDocumentId: node.contentDocumentId,
        content: node.content, placementKey: node.placementKey, sectionTypeKey: node.sectionTypeKey,
        acl: {},
      })),
    ];
    const preShiftSiblings = actualRows.filter((node) => node.parentId === input.parentId && !additions.some((added) => added.id === node.id) && node.position >= plan.normalizedPosition!);
    for (const sibling of preShiftSiblings) sibling.position += 1;
    assertValidTreeGraph(locked.manifest, policyNodes(actualRows));
    await reserveHistory();
    for (const node of additions) await createContentDocument(client, input, locked, node, new Map());
    for (const node of insertionRows) await insertCompiledNode(client, input, locked, node);
    await applyParentPositions(client, input.documentId, input.parentId, policyNodes(actualRows));
    const nodes = additions.map(visible);
    return {
      value: {
        node: nodes[0]!, nodes,
        ...(input.placementKey === null ? {} : {
          placementMap: Object.fromEntries(additions.map((node) => [node.placementKey!, node.id])),
        }),
      },
      event: {
        type: 'tree.node.created' as const, nodeId: additions[0]!.id,
        parentId: input.parentId, position: plan.normalizedPosition!,
      },
    };
  });
  await publishAfterCommit(input, completion.value.treeVersion, completion.eventSeq);
  return completion.value;
}

export async function renameTreeNode(
  input: AuthoringInput & {nodeId: string; label: string},
): Promise<{treeVersion: number; node: VisibleTreeNode}> {
  const completion = await transact(input, 'rename', async (client, locked, reserveHistory) => {
    const current = policyNodes(locked.rows);
    planTreeMutation(locked.manifest, current, {kind: 'rename', nodeId: input.nodeId, label: input.label});
    const row = locked.rows.find((entry) => entry.id === input.nodeId)!;
    if (row.label === input.label) return {value: {node: toVisibleTreeNode(row)}};
    await reserveHistory();
    await client.query(
      `UPDATE document_nodes SET label = $3, updated_at = now()
        WHERE document_id = $1 AND id = $2`,
      [input.documentId, input.nodeId, input.label],
    );
    return {
      value: {node: visible({...row, label: input.label, content: row.content!, placementKey: row.placementKey ?? null, sectionTypeKey: row.sectionTypeKey!})},
      event: {
        type: 'tree.node.renamed' as const, nodeId: input.nodeId,
        parentId: row.parentId, position: row.position, label: input.label,
        previousLabel: row.label,
      },
    };
  });
  await publishAfterCommit(input, completion.value.treeVersion, completion.eventSeq);
  return completion.value;
}

export async function removeTreeNode(
  input: AuthoringInput & {nodeId: string},
): Promise<{
  treeVersion: number;
  removal: 'subtree' | 'promote';
  removedNodeIds: string[];
  promotedNodeIds: string[];
  retainedContentDocumentIds: string[];
}> {
  const completion = await transact(input, 'remove', async (client, locked, reserveHistory) => {
    const current = policyNodes(locked.rows);
    const plan = planTreeMutation(locked.manifest, current, {kind: 'remove', nodeId: input.nodeId});
    const removed = new Set(plan.removedNodeIds!);
    const removedRows = locked.rows.filter((row) => removed.has(row.id));
    const retainedContentDocumentIds = removedRows.map((row) => row.contentDocumentId)
      .filter((id): id is string => id !== null);
    const original = locked.rows.find((row) => row.id === input.nodeId)!;
    await reserveHistory();
    if (plan.removal === 'promote') {
      const max = await client.query<{max: string | null}>(
        `SELECT max(position)::text AS max FROM document_nodes
          WHERE document_id = $1 AND parent_id = $2`,
        [input.documentId, original.parentId],
      );
      const base = Number(max.rows[0]?.max ?? -1) + 2 * POSITION_OFFSET;
      const promoted = plan.promotedNodeIds!;
      for (let index = 0; index < promoted.length; index += 1) {
        await client.query(
          `UPDATE document_nodes SET parent_id = $3, position = $4, updated_at = now()
            WHERE document_id = $1 AND id = $2`,
          [input.documentId, promoted[index], original.parentId, base + index],
        );
      }
    }
    await client.query(
      `DELETE FROM document_nodes WHERE document_id = $1 AND id = ANY($2::text[])`,
      [input.documentId, plan.removedNodeIds],
    );
    await applyParentPositions(client, input.documentId, original.parentId, plan.nodes);
    return {
      value: {
        removal: plan.removal!, removedNodeIds: plan.removedNodeIds!,
        promotedNodeIds: plan.promotedNodeIds!, retainedContentDocumentIds,
      },
      event: {
        type: 'tree.node.deleted' as const, nodeId: input.nodeId,
        parentId: original.parentId, position: original.position,
        removal: plan.removal!, removedNodeIds: plan.removedNodeIds!,
        promotedNodeIds: plan.promotedNodeIds!, retainedContentDocumentIds,
      },
    };
  });
  await publishAfterCommit(input, completion.value.treeVersion, completion.eventSeq);
  return completion.value;
}

export async function transactTreeMove(
  input: AuthoringInput & {nodeId: string; parentId: string | null; position: number},
): Promise<{
  treeVersion: number;
  node: VisibleTreeNode;
  from: {parentId: string | null; position: number};
  to: {parentId: string | null; position: number};
  event?: TreeEvent;
  eventSeq?: number;
}> {
  const completion = await transact(input, 'move', async (client, locked, reserveHistory) => {
    const current = policyNodes(locked.rows);
    const plan = planTreeMutation(locked.manifest, current, {
      kind: 'move', nodeId: input.nodeId, parentId: input.parentId, position: input.position,
    });
    const original = locked.rows.find((row) => row.id === input.nodeId)!;
    const from = {parentId: original.parentId, position: original.position};
    const to = {parentId: input.parentId, position: plan.normalizedPosition!};
    const updated = locked.rows.map((row) => ({...row}));
    const final = plan.nodes.find((node) => node.id === input.nodeId)!;
    Object.assign(updated.find((row) => row.id === input.nodeId)!, {parentId: final.parentId, position: final.position});
    const finalNode = updated.find((row) => row.id === input.nodeId)!;
    if (original.parentId === input.parentId && original.position === plan.normalizedPosition) {
      return {value: {node: toVisibleTreeNode(original), from, to: from}};
    }
    await reserveHistory();
    const targetHigh = await client.query<{max: string | null}>(
      `SELECT max(position)::text AS max FROM document_nodes
        WHERE document_id = $1 AND parent_id = $2`,
      [input.documentId, input.parentId],
    );
    await client.query(
      `UPDATE document_nodes SET parent_id = $3, position = $4, updated_at = now()
        WHERE document_id = $1 AND id = $2`,
      [input.documentId, input.nodeId, input.parentId,
        Number(targetHigh.rows[0]?.max ?? -1) + 2 * POSITION_OFFSET],
    );
    const parents = original.parentId === input.parentId
      ? [input.parentId]
      : [original.parentId!, input.parentId!];
    for (const parentId of parents) await applyParentPositions(client, input.documentId, parentId, plan.nodes);
    return {
      value: {node: toVisibleTreeNode(finalNode), from, to},
      event: {
        type: 'tree.node.moved' as const, nodeId: input.nodeId,
        parentId: input.parentId, position: plan.normalizedPosition!,
        from, to,
      },
    };
  });
  await publishAfterCommit(input, completion.value.treeVersion, completion.eventSeq);
  return {
    ...completion.value,
    ...(completion.event === undefined ? {} : {event: completion.event}),
    ...(completion.eventSeq === undefined ? {} : {eventSeq: completion.eventSeq}),
  };
}
