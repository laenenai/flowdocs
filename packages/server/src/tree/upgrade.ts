import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import type {PoolClient} from 'pg';

import {createDocumentRecord} from '../db.js';
import {pool} from '../db-pool.js';
import {operationalError} from '../observability.js';
import {insertVersionAt} from '../history-db.js';
import {createInitialState} from '../seed.js';
import {buildSectionContent, type SectionSeedBlock} from './section-content.js';
import {getExactTemplate, type Queryable} from '../templates/db.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreePlacement,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {assertValidTreeGraph} from '../templates/tree-policy.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import type {TemplateRecord} from '../templates/types.js';
import type {TemplateBlock} from '../templates/types.js';
import {templateManifestHash} from '../templates/validate.js';
import {HttpError} from '../types.js';
import {assertTreeAuthoringOwner, type AuthoringInput} from './authoring.js';
import {invalidateTreeAfterCommit} from './connection-invalidator.js';
import {
  invalidateSectionAcceptance,
  invalidateTreeAcceptance,
} from './review-invalidation.js';
import {buildTreeSnapshot} from './snapshot.js';
import {
  buildTreeTemplateUpgradePlan,
  sealTreeTemplateUpgradePlan,
  treeTemplateUpgradePlanHasChanges,
  type TreeTemplateUpgradePlan,
} from './template-upgrade.js';
import {loadTreeRows} from './tree-db.js';
import type {TreeNodeRow} from './types.js';
import {writeNextTreeVersion} from './version-writer.js';

type UpgradeInput = {
  documentId: string;
  templateVersion: string;
  /** Internal defense-in-depth assertion; public callers select only a version. */
  targetTemplateId?: string;
  claims: AuthoringInput['claims'];
  hostRegistry?: TreeHostRegistry;
  db?: Queryable;
};

type State = {
  treeVersion: number;
  bucket: string;
  pin: TreeTemplatePin;
  owner: {id: string; name: string};
};

type Loaded = {pin: TreeTemplatePin; manifest: TreeTemplateManifest; record: TemplateRecord};

function unavailable(): never {
  throw new HttpError(409, 'The exact tree or nested template pin is unavailable', 'TreeTemplateUnavailable');
}

function conflict(details?: Record<string, unknown>): never {
  throw new HttpError(409, 'The template upgrade has conflicts', 'TreeTemplateUpgradeConflict', details);
}

function requireVersion(version: string): void {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new HttpError(422, 'templateVersion must be exact SemVer', 'TreeTemplateReferenceInvalid');
  }
}

async function currentState(documentId: string, db: Queryable, lock: boolean): Promise<State> {
  const result = await db.query<{
    tree_version: string | number; bucket: string;
    template_id: string | null; template_version: string | null; template_manifest_hash: string | null;
    created_by: string | null; created_by_name: string | null;
  }>(
    `SELECT t.tree_version, d.bucket, t.template_id, t.template_version, t.template_manifest_hash,
            d.created_by, d.created_by_name
       FROM document_trees t JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1${lock ? ' FOR UPDATE OF t' : ''}`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  if (row.template_id === null || row.template_version === null || row.template_manifest_hash === null) unavailable();
  return {
    treeVersion: Number(row.tree_version), bucket: row.bucket,
    pin: {id: row.template_id, version: row.template_version, manifestHash: row.template_manifest_hash},
    owner: {id: row.created_by ?? '', name: row.created_by_name ?? ''},
  };
}

async function loadManifest(input: {
  db: Queryable; bucket: string; pin: TreeTemplatePin;
  selection: 'existing-pin' | 'new-instance'; hostRegistry: TreeHostRegistry;
}): Promise<Loaded> {
  try {
    const record = await getExactTemplate(input.pin.id, input.pin.version, {
      bucket: input.bucket,
      statuses: input.selection === 'new-instance' ? ['published'] : ['published', 'deprecated'],
      db: input.db,
    });
    if (
      record === null || record.templateId !== input.pin.id || record.version !== input.pin.version ||
      record.manifestHash !== input.pin.manifestHash || templateManifestHash(record.manifest) !== record.manifestHash
    ) unavailable();
    const manifest = parseTreeTemplateManifest(record.manifest, input.hostRegistry);
    if (manifest.id !== input.pin.id || manifest.version !== input.pin.version) unavailable();
    return {pin: input.pin, record, manifest};
  } catch (error) {
    if (error instanceof HttpError && error.code === 'TreeTemplateUnavailable') throw error;
    unavailable();
  }
}

function recordPin(record: TemplateRecord): TreeTemplatePin {
  return {id: record.templateId, version: record.version, manifestHash: record.manifestHash};
}

async function selectTarget(input: UpgradeInput, state: State, db: Queryable): Promise<Loaded> {
  requireVersion(input.templateVersion);
  const id = input.targetTemplateId ?? state.pin.id;
  if (id !== state.pin.id) conflict({reason: 'cross-id'});
  const reference = await getExactTemplate(id, input.templateVersion, {
    bucket: state.bucket, statuses: ['published'], db,
  }).catch(() => null);
  if (reference === null) unavailable();
  return loadManifest({
    db, bucket: state.bucket, pin: recordPin(reference), selection: 'new-instance',
    hostRegistry: input.hostRegistry ?? DENY_ALL_TREE_HOSTS,
  });
}

async function prepare(input: UpgradeInput, lock: boolean, provided?: {client?: PoolClient}) {
  assertTreeAuthoringOwner(input.claims);
  const db = provided?.client ?? input.db ?? pool;
  const state = await currentState(input.documentId, db, lock);
  const current = await loadManifest({
    db, bucket: state.bucket, pin: state.pin, selection: 'existing-pin',
    hostRegistry: input.hostRegistry ?? DENY_ALL_TREE_HOSTS,
  });
  const target = await selectTarget(input, state, db);
  const rows = await loadTreeRows(input.documentId, db);
  const built = buildTreeTemplateUpgradePlan({
    currentManifest: current.manifest, targetManifest: target.manifest, currentRows: rows,
  });
  const plan: TreeTemplateUpgradePlan & {target: TreeTemplatePin} = sealTreeTemplateUpgradePlan({
    ...built,
    target: target.pin,
  });
  return {state, current, target, rows, plan, db};
}

async function completePlan(
  prepared: Awaited<ReturnType<typeof prepare>>,
): Promise<TreeTemplateUpgradePlan & {target: TreeTemplatePin}> {
  if (prepared.plan.conflicts.length === 0 && treeTemplateUpgradePlanHasChanges(prepared.plan)) {
    try {
      await validatePlannedGraph(prepared);
    } catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'TreeTemplateUpgradeConflict') throw error;
      if (!prepared.plan.conflicts.some((entry) => entry.code === 'invalid-graph')) {
        prepared.plan.conflicts.push({code: 'invalid-graph'});
        prepared.plan.conflicts.sort((left, right) =>
          JSON.stringify(left).localeCompare(JSON.stringify(right)),
        );
      }
    }
  }
  return sealTreeTemplateUpgradePlan(prepared.plan);
}

export async function previewTreeTemplate(input: UpgradeInput): Promise<TreeTemplateUpgradePlan & {target: TreeTemplatePin}> {
  const prepared = await prepare(input, false);
  if (prepared.plan.conflicts.length > 0) return sealTreeTemplateUpgradePlan(prepared.plan);
  if (!treeTemplateUpgradePlanHasChanges(prepared.plan)) {
    throw new HttpError(409, 'The template upgrade plan is empty', 'TreeTemplateUpgradeEmpty');
  }
  return completePlan(prepared);
}

function placementIndex(manifest: TreeTemplateManifest): Map<string, {placement: TreePlacement; parentKey: string | null; position: number}> {
  const result = new Map<string, {placement: TreePlacement; parentKey: string | null; position: number}>([
    [manifest.tree.root.key, {placement: manifest.tree.root, parentKey: null, position: 0}],
  ]);
  const visit = (parent: TreePlacement): void => {
    parent.children.forEach((child, position) => {
      result.set(child.key, {placement: child, parentKey: parent.key, position});
      visit(child);
    });
  };
  visit(manifest.tree.root);
  return result;
}

async function targetBond(
  prepared: Awaited<ReturnType<typeof prepare>>,
  placement: TreePlacement,
  _cache: Map<string, never>,
): Promise<TreeContentBond> {
  const type = prepared.target.manifest.sectionTypes[placement.type]!;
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

async function plannedRows(prepared: Awaited<ReturnType<typeof prepare>>, freshIds: boolean): Promise<TreeNodeRow[]> {
  const targetIndex = placementIndex(prepared.target.manifest);
  const retainedIds = new Set(prepared.plan.operations.filter((entry) => entry.kind === 'retain').map((entry) => entry.nodeId!));
  const addedKeys = new Set(prepared.plan.operations.filter((entry) => entry.kind === 'add').map((entry) => entry.placementKey!));
  const result: TreeNodeRow[] = [];
  const idsByPlacement = new Map<string, string>();
  const cache = new Map<string, never>();
  const byId = new Map(prepared.rows.map((row) => [row.id, row]));

  const additions: Array<{key: string; parentId: string | null}> = [];
  for (const row of prepared.rows) {
    if (!retainedIds.has(row.id)) continue;
    if (row.placementKey != null) idsByPlacement.set(row.placementKey, row.id);
  }
  for (const key of addedKeys) {
    idsByPlacement.set(key, freshIds ? randomUUID() : `__add-${key}`);
  }
  for (const row of prepared.rows) {
    if (!retainedIds.has(row.id)) continue;
    if (row.placementKey == null) {
      result.push({...row, acl: selectExactNodeAcl(prepared.target.manifest, {placementKey: null, sectionTypeKey: row.sectionTypeKey!})});
      continue;
    }
    const target = targetIndex.get(row.placementKey)!;
    const content = await targetBond(prepared, target.placement, cache);
    if (!isDeepStrictEqual(row.content, content)) conflict({reason: 'content-bond', nodeId: row.id});
    const parentId = target.parentKey === null ? null : idsByPlacement.get(target.parentKey) ?? row.parentId;
    result.push({
      ...row, parentId, position: target.position, content: row.content!,
      placementKey: row.placementKey, sectionTypeKey: target.placement.type,
      acl: selectExactNodeAcl(prepared.target.manifest, {placementKey: row.placementKey, sectionTypeKey: target.placement.type}),
    });
  }

  for (const key of [...addedKeys].sort()) {
    const entry = targetIndex.get(key)!;
    additions.push({key, parentId: entry.parentKey === null ? null : idsByPlacement.get(entry.parentKey) ?? null});
  }
  for (const addition of additions) {
    const entry = targetIndex.get(addition.key)!;
    const content = await targetBond(prepared, entry.placement, cache);
    result.push({
      id: idsByPlacement.get(addition.key)!, documentId: prepared.rows[0]?.documentId ?? '',
      parentId: addition.parentId, position: entry.position, kind: 'section',
      label: typeof entry.placement.label === 'string' ? entry.placement.label : entry.placement.label.en ?? entry.placement.label.ar ?? '',
      contentDocumentId: content.kind === 'document' ? (freshIds ? randomUUID() : `__content-${addition.key}`) : null,
      content, placementKey: addition.key, sectionTypeKey: entry.placement.type,
      blocks: [], acl: selectExactNodeAcl(prepared.target.manifest, {placementKey: addition.key, sectionTypeKey: entry.placement.type}),
    });
  }

  // Static target order wins. Dynamic survivors follow in their previous order
  // within their surviving parent, with deterministic zero-based positions.
  const groups = new Map<string, TreeNodeRow[]>();
  for (const node of result) {
    if (node.parentId === null) continue;
    const key = node.parentId;
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  for (const siblings of groups.values()) {
    siblings.sort((left, right) => {
      if ((left.placementKey === null) !== (right.placementKey === null)) return left.placementKey === null ? 1 : -1;
      if (left.placementKey !== null && right.placementKey !== null) return left.position - right.position || left.id.localeCompare(right.id);
      return left.position - right.position || left.id.localeCompare(right.id);
    });
    siblings.forEach((node, position) => { node.position = position; });
  }
  for (const node of result) node.documentId = prepared.rows[0]?.documentId ?? byId.get(node.id)?.documentId ?? '';
  return result;
}

async function validatePlannedGraph(prepared: Awaited<ReturnType<typeof prepare>>): Promise<TreeNodeRow[]> {
  const rows = await plannedRows(prepared, false);
  try {
    assertValidTreeGraph(prepared.target.manifest, rows.map((row) => ({
      id: row.id, parentId: row.parentId, position: row.position,
      placementKey: row.placementKey ?? null, sectionTypeKey: row.sectionTypeKey!, content: row.content!,
    })));
  } catch (error) {
    conflict({reason: error instanceof HttpError ? error.code : 'invalid-graph'});
  }
  return rows;
}

async function createAdditionDocuments(
  client: PoolClient,
  input: AuthoringInput & {templateVersion: string; planHash: string},
  prepared: Awaited<ReturnType<typeof prepare>>,
  finalRows: TreeNodeRow[],
): Promise<Map<string, SectionSeedBlock[]>> {
  const currentIds = new Set(prepared.rows.map((row) => row.id));
  const seeded = new Map<string, SectionSeedBlock[]>();
  for (const node of finalRows) {
    if (currentIds.has(node.id) || node.content?.kind !== 'document' || node.contentDocumentId === null) continue;
    const sectionType = prepared.target.manifest.sectionTypes[node.sectionTypeKey!]!;
    const built = buildSectionContent({
      sectionType,
      locale: prepared.target.manifest.defaultLocale,
      createBlockId: () => randomUUID(),
    });
    await createDocumentRecord(
      node.contentDocumentId, prepared.state.bucket, `.flowdoc-tree/${input.documentId}/${node.id}`,
      node.label, built.state, {client, createdBy: prepared.state.owner.id || input.actor.id, createdByName: prepared.state.owner.name || input.actor.name},
    );
    const history = await insertVersionAt(
      node.contentDocumentId, input.actor, [input.actor], 'Document created', built.state, new Date(), undefined, client,
    );
    if (history === null) throw new Error('Could not create upgrade content history');
    await client.query(
      `INSERT INTO document_tree_content (content_document_id, tree_document_id) VALUES ($1, $2)`,
      [node.contentDocumentId, input.documentId],
    );
    node.blocks = built.blocks;
    seeded.set(node.id, built.blocks);
  }
  return seeded;
}

function planSectionBlocks(input: {
  targetBlocks: readonly TemplateBlock[];
  existingBlocks: readonly SectionSeedBlock[];
  createBlockId: () => string;
}): SectionSeedBlock[] {
  const existingByKey = new Map(
    input.existingBlocks.map((block) => [block.blockKey, block]),
  );
  return input.targetBlocks.map((target, ordinal) => {
    const existing = existingByKey.get(target.key);
    return {
      blockId: existing?.blockId ?? input.createBlockId(),
      blockKey: target.key,
      blockType: target.type,
      ordinal,
      label: target.label,
      instructions: target.instructions ?? null,
      required: target.required,
      readonly: target.readonly ?? false,
      locked: target.readonly ?? false,
    };
  });
}

export async function applyTreeTemplate(input: AuthoringInput & {
  templateVersion: string;
  planHash: string;
}): Promise<{treeVersion: number; template: TreeTemplatePin}> {
  assertTreeAuthoringOwner(input.claims);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prepared = await prepare({...input}, true, {client});
    if (prepared.state.treeVersion !== input.baseVersion) {
      throw new HttpError(409, 'The document tree changed since it was read', 'TreeVersionConflict', {currentVersion: prepared.state.treeVersion});
    }
    if (!treeTemplateUpgradePlanHasChanges(prepared.plan)) {
      throw new HttpError(409, 'The template upgrade plan is empty', 'TreeTemplateUpgradeEmpty');
    }
    const reviewed = await completePlan(prepared);
    if (reviewed.planHash !== input.planHash) {
      throw new HttpError(409, 'The reviewed template upgrade plan has changed', 'TreeTemplateUpgradePlanConflict', {currentPlanHash: reviewed.planHash});
    }
    if (reviewed.conflicts.length > 0) conflict({conflicts: reviewed.conflicts});
    await validatePlannedGraph(prepared);
    const finalRows = await plannedRows(prepared, true);

    // Recompute once more after ID allocation so the actual final graph, not an
    // optimistic preview sketch, is what enters storage.
    assertValidTreeGraph(prepared.target.manifest, finalRows.map((row) => ({
      id: row.id, parentId: row.parentId, position: row.position,
      placementKey: row.placementKey ?? null, sectionTypeKey: row.sectionTypeKey!, content: row.content!,
    })));
    const finalIds = new Set(finalRows.map((row) => row.id));
    const removedIds = prepared.rows.filter((row) => !finalIds.has(row.id)).map((row) => row.id);
    for (const removedId of removedIds) {
      await invalidateSectionAcceptance(client, {
        documentId: input.documentId,
        nodeId: removedId,
        actor: input.actor,
        reason: 'Section removed by template upgrade',
      });
    }
    if (removedIds.length > 0) {
      await client.query(`DELETE FROM document_nodes WHERE document_id = $1 AND id = ANY($2::text[])`, [input.documentId, removedIds]);
    }
    await client.query(`UPDATE document_nodes SET position = position + 1000000 WHERE document_id = $1`, [input.documentId]);
    const seededBlocks = await createAdditionDocuments(client, input, prepared, finalRows);
    const currentById = new Map(prepared.rows.map((row) => [row.id, row]));
    for (const node of finalRows) {
      await client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label, content_document_id,
           content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb, $8, $9, $10::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           parent_id = EXCLUDED.parent_id, position = EXCLUDED.position, label = EXCLUDED.label,
           content = EXCLUDED.content, placement_key = EXCLUDED.placement_key,
           section_type_key = EXCLUDED.section_type_key, acl = EXCLUDED.acl, updated_at = now()`,
        [node.id, input.documentId, node.parentId, node.position, node.label,
          node.contentDocumentId, JSON.stringify(node.content), node.placementKey,
          node.sectionTypeKey, JSON.stringify(node.acl)],
      );
      const targetType = prepared.target.manifest.sectionTypes[node.sectionTypeKey!]!;
      const blocks = seededBlocks.get(node.id) ?? planSectionBlocks({
        targetBlocks: targetType.blocks ?? [],
        existingBlocks: currentById.get(node.id)?.blocks ?? [],
        createBlockId: () => randomUUID(),
      });
      node.blocks = blocks;
      await client.query(
        `DELETE FROM tree_section_blocks
          WHERE tree_document_id = $1 AND node_id = $2
            AND block_key <> ALL($3::text[])`,
        [input.documentId, node.id, blocks.map((block) => block.blockKey)],
      );
      for (const block of blocks) {
        await client.query(
          `INSERT INTO tree_section_blocks
             (tree_document_id, node_id, block_id, block_key, block_type, ordinal,
              required, readonly, locked, label, instructions, placement,
              section_type_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13)
           ON CONFLICT (node_id, block_key) DO UPDATE SET
             block_type = EXCLUDED.block_type, ordinal = EXCLUDED.ordinal,
             required = EXCLUDED.required, readonly = EXCLUDED.readonly,
             locked = EXCLUDED.locked, label = EXCLUDED.label,
             instructions = EXCLUDED.instructions, placement = EXCLUDED.placement,
             section_type_key = EXCLUDED.section_type_key`,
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
    for (const change of reviewed.sectionChanges) {
      if (!finalIds.has(change.nodeId)) continue;
      if (
        change.blocksAdded.length > 0 ||
        change.blocksRemoved.length > 0 ||
        change.blocksUpdated.length > 0 ||
        change.blocksLockedChanged.length > 0 ||
        change.checksChanged ||
        change.reviewChanged ||
        change.workflowChanged ||
        change.structureChanged
      ) {
        await invalidateSectionAcceptance(client, {
          documentId: input.documentId,
          nodeId: change.nodeId,
          actor: input.actor,
          reason: 'Template upgraded',
        });
      }
    }
    if (
      reviewed.sectionChanges.length > 0 ||
      removedIds.length > 0 ||
      reviewed.diff.added.length > 0 ||
      reviewed.diff.moved.length > 0
    ) {
      await invalidateTreeAcceptance(client, {
        documentId: input.documentId,
        actor: input.actor,
        reason: 'Template upgraded',
        force: true,
      });
    }
    await client.query(
      `UPDATE document_trees SET template_id = $2, template_version = $3, template_manifest_hash = $4
        WHERE document_id = $1`,
      [input.documentId, prepared.target.pin.id, prepared.target.pin.version, prepared.target.pin.manifestHash],
    );
    const snapshot = buildTreeSnapshot(finalRows, {
      source: 'mutation', template: prepared.target.pin, manifest: prepared.target.manifest,
    });
    const written = await writeNextTreeVersion(client, {
      documentId: input.documentId, currentVersion: prepared.state.treeVersion,
      source: 'mutation', actor: input.actor,
      event: {type: 'tree.template.applied', target: prepared.target.pin, planHash: reviewed.planHash},
      snapshot,
    });
    await client.query('COMMIT');
    await invalidateTreeAfterCommit(input.documentId, written.eventSeq, input.invalidator);
    try {
      await input.bus.publish({documentId: input.documentId, eventSeq: written.eventSeq, treeVersion: written.treeVersion});
    } catch (error) {
      operationalError('TreePublishFailed','/api/documents/:id/tree');
    }
    return {treeVersion: written.treeVersion, template: prepared.target.pin};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
