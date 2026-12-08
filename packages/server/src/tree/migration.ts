import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {isInternalOperationContext} from '../auth-request.js';
import {pool} from '../db-pool.js';
import {TREE_EVENT_CHANNEL} from './event-bus.js';
import {invalidateTreeAfterCommit} from './connection-invalidator.js';
import {loadTreeEventHead} from './tree-db.js';
import {getExactTemplate} from '../templates/db.js';
import {
  DEFAULT_TREE_MANIFEST,
  OWNER_ONLY_MIGRATION_TREE_MANIFEST,
  type TreeTemplatePin,
} from '../templates/default-tree.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import {templateManifestHash} from '../templates/validate.js';
import {treeMigrations} from '../metrics.js';
import {
  planLegacyMigration,
  TreeMigrationEvidenceError,
  TreeMigrationUnrepresentableError,
  type SignedLegacyMigrationEvidence,
} from './migration-policy.js';
import {buildTreeSnapshot} from './snapshot.js';
import type {TreeEvent, TreeNodeRow} from './types.js';
import {writeTreeVersion} from './version-writer.js';

type TreeRow = {
  document_id: string;
  tree_version: string | number;
  migration_state: string | null;
  template_id: string | null;
  bucket: string;
};

type RawNodeRow = {
  id: string;
  document_id: string;
  parent_id: string | null;
  position: number;
  kind: string;
  label: string;
  content_document_id: string | null;
  content: unknown;
  placement_key: string | null;
  section_type_key: string | null;
  acl: unknown;
};

function authenticatedMigrationService(actor: Actor): void {
  if (actor.id !== 'service-account' || !isInternalOperationContext({user: actor})) {
    throw new Error('Authenticated internal migration service required');
  }
}

function legacyRows(treeId: string, raw: readonly RawNodeRow[]): TreeNodeRow[] {
  return raw.map((row) => {
    if (row.document_id !== treeId || row.content_document_id === null) {
      throw new TreeMigrationUnrepresentableError('Legacy migration requires one owned document bond per node');
    }
    if (row.content !== null && row.content !== undefined) {
      if (typeof row.content !== 'object' || Array.isArray(row.content) || (row.content as {kind?: unknown}).kind !== 'document') {
        throw new TreeMigrationUnrepresentableError('Unknown legacy content kind');
      }
      const template = (row.content as {template?: unknown}).template;
      if (template !== null && template !== undefined) {
        throw new TreeMigrationUnrepresentableError('Nested provenance requires explicit migration repair');
      }
    }
    if (row.placement_key !== null || row.section_type_key !== null) {
      throw new TreeMigrationUnrepresentableError('Partial legacy provenance');
    }
    return {
      id: row.id,
      documentId: row.document_id,
      parentId: row.parent_id,
      position: row.position,
      kind: 'section',
      label: row.label,
      contentDocumentId: row.content_document_id,
      content: null,
      placementKey: null,
      sectionTypeKey: null,
      acl: row.acl as TreeNodeRow['acl'],
    };
  });
}

async function validateAttachments(
  client: PoolClient,
  tree: TreeRow,
  rows: readonly TreeNodeRow[],
): Promise<void> {
  const ids = rows.map((row) => row.contentDocumentId!);
  const documents = await client.query<{id: string; bucket: string}>(
    'SELECT id, bucket FROM documents WHERE id = ANY($1::text[]) FOR SHARE',
    [ids],
  );
  if (
    documents.rows.length !== ids.length ||
    documents.rows.some((row) => row.bucket !== tree.bucket)
  ) {
    throw new TreeMigrationUnrepresentableError('Cross-bucket or missing legacy attachment');
  }
  const foreign = await client.query(
    `SELECT 1 FROM document_nodes
      WHERE document_id <> $1 AND content_document_id = ANY($2::text[]) LIMIT 1`,
    [tree.document_id, ids],
  );
  if (foreign.rows.length > 0) {
    throw new TreeMigrationUnrepresentableError('Cross-tree legacy attachment');
  }
  const markers = await client.query<{content_document_id: string; tree_document_id: string}>(
    'SELECT content_document_id, tree_document_id FROM document_tree_content WHERE content_document_id = ANY($1::text[]) FOR KEY SHARE',
    [ids],
  );
  if (markers.rows.some((row) => row.tree_document_id !== tree.document_id)) {
    throw new TreeMigrationUnrepresentableError('Conflicting retained content marker');
  }
}

async function verifyRegistryPin(
  client: PoolClient,
  bucket: string,
  target: TreeTemplatePin,
  manifest: TreeTemplateManifest,
): Promise<void> {
  const record = await getExactTemplate(target.id, target.version, {
    bucket,
    statuses: ['published'],
    db: client,
  });
  if (
    record === null || record.scope !== 'deployment' || record.manifestHash !== target.manifestHash ||
    record.schemaVersion !== 3 || record.manifest.schema !== 3 || record.manifest.kind !== 'tree' ||
    templateManifestHash(record.manifest) !== record.manifestHash ||
    target.manifestHash !== templateManifestHash(manifest) ||
    manifest.id !== target.id || manifest.version !== target.version
  ) {
    throw new Error('The exact migration template registry pin is unavailable');
  }
}

function auditRows(rows: readonly TreeNodeRow[], manifest: TreeTemplateManifest): TreeNodeRow[] {
  return rows.map((row) => {
    const placementKey = row.parentId === null ? manifest.legacyMigration!.rootPlacement : null;
    const sectionTypeKey = manifest.legacyMigration!.sectionType;
    return {
      ...row,
      content: {kind: 'document', template: null},
      placementKey,
      sectionTypeKey,
      acl: selectExactNodeAcl(manifest, {placementKey, sectionTypeKey}),
    };
  });
}


async function publish(documentId: string, eventSeq: number, treeVersion: number): Promise<void> {
  await pool.query('SELECT pg_notify($1, $2)', [
    TREE_EVENT_CHANNEL,
    JSON.stringify({documentId, eventSeq, treeVersion}),
  ]).catch(() => undefined);
}

async function markFailure(
  documentId: string,
  state: 'failed' | 'unrepresentable',
): Promise<void> {
  await pool.query(
    `UPDATE document_trees
        SET migration_state = $2,
            template_id = NULL, template_version = NULL, template_manifest_hash = NULL,
            migration_diff = NULL, migration_diff_hash = NULL, updated_at = now()
      WHERE document_id = $1
        AND (migration_state IS NULL OR migration_state <> 'complete')`,
    [documentId, state],
  );
}

async function suspendTree(
  candidate: TreeRow,
  allowUnrepresentableRetry: boolean,
): Promise<'ready' | 'alreadyComplete' | 'unrepresentable'> {
  const client = await pool.connect();
  let contentDocumentIds: string[];
  try {
    await client.query('BEGIN');
    const locked = await client.query<TreeRow>(
      `SELECT t.document_id, t.tree_version, t.migration_state, t.template_id, d.bucket
         FROM document_trees t JOIN documents d ON d.id = t.document_id
        WHERE t.document_id = $1 FOR UPDATE OF t`,
      [candidate.document_id],
    );
    const current = locked.rows[0];
    if (current === undefined) throw new Error('Tree disappeared during migration');
    if (current.migration_state === 'complete' && current.template_id !== null) {
      await client.query('COMMIT');
      return 'alreadyComplete';
    }
    if (current.migration_state === 'unrepresentable' && !allowUnrepresentableRetry) {
      await client.query('COMMIT');
      return 'unrepresentable';
    }
    await client.query(
      "UPDATE document_trees SET migration_state = 'running', updated_at = now() WHERE document_id = $1",
      [current.document_id],
    );
    const ids = await client.query<{content_document_id: string | null}>(
      'SELECT content_document_id FROM document_nodes WHERE document_id = $1',
      [current.document_id],
    );
    contentDocumentIds = ids.rows.map((row) => row.content_document_id).filter((id): id is string => id !== null);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const {closeTreeRoomsForMigration} = await import('../collab.js');
  await closeTreeRoomsForMigration(candidate.document_id, contentDocumentIds);
  await invalidateTreeAfterCommit(
    candidate.document_id,
    await loadTreeEventHead([candidate.document_id]),
  );
  return 'ready';
}

async function migrateOne(input: {
  row: TreeRow;
  actor: Actor;
  externalEvidence?: SignedLegacyMigrationEvidence;
  allowUnrepresentableRetry: boolean;
}): Promise<'equivalent' | 'ownerOnly' | 'alreadyComplete' | 'unrepresentable'> {
  const {row: candidate} = input;
  if (candidate.migration_state === 'complete' && candidate.template_id !== null) return 'alreadyComplete';
  if (candidate.migration_state === 'unrepresentable' && !input.allowUnrepresentableRetry) return 'unrepresentable';

  let suspended: 'ready' | 'alreadyComplete' | 'unrepresentable';
  try {
    suspended = await suspendTree(candidate, input.allowUnrepresentableRetry);
  } catch (error) {
    await markFailure(candidate.document_id, 'failed');
    throw error;
  }
  if (suspended !== 'ready') return suspended;

  const client = await pool.connect();
  let outcome: 'equivalent' | 'ownerOnly';
  let published: {eventSeq: number; treeVersion: number} | undefined;
  try {
    await client.query('BEGIN');
    const locked = await client.query<TreeRow>(
      `SELECT t.document_id, t.tree_version, t.migration_state, t.template_id, d.bucket
         FROM document_trees t JOIN documents d ON d.id = t.document_id
        WHERE t.document_id = $1 FOR UPDATE OF t`,
      [candidate.document_id],
    );
    const current = locked.rows[0];
    if (current === undefined) throw new Error('Tree disappeared during migration');
    if (current.migration_state === 'complete' && current.template_id !== null) {
      await client.query('COMMIT');
      return 'alreadyComplete';
    }
    if (current.migration_state === 'unrepresentable' && !input.allowUnrepresentableRetry) {
      await client.query('COMMIT');
      return 'unrepresentable';
    }
    // `running` committed and the cross-instance room fence completed before
    // this transaction. No legacy ACL path can reopen during provenance writes.
    const raw = await client.query<RawNodeRow>(
      `SELECT id, document_id, parent_id, position, kind, label,
              content_document_id, content, placement_key, section_type_key, acl
         FROM document_nodes WHERE document_id = $1
        ORDER BY parent_id NULLS FIRST, position, id`,
      [current.document_id],
    );
    const rows = legacyRows(current.document_id, raw.rows);
    await validateAttachments(client, current, rows);
    const plan = planLegacyMigration({
      rows,
      defaultManifest: DEFAULT_TREE_MANIFEST,
      ownerOnlyManifest: OWNER_ONLY_MIGRATION_TREE_MANIFEST,
      ...(input.externalEvidence === undefined ? {} : {externalEvidence: input.externalEvidence}),
    });
    const selectedManifest = plan.target.id === DEFAULT_TREE_MANIFEST.id
      ? DEFAULT_TREE_MANIFEST
      : OWNER_ONLY_MIGRATION_TREE_MANIFEST;
    await verifyRegistryPin(client, current.bucket, plan.target, selectedManifest);
    for (const row of auditRows(rows, selectedManifest)) {
      await client.query(
        `UPDATE document_nodes
            SET content = $2::jsonb, placement_key = $3, section_type_key = $4
          WHERE document_id = $1 AND id = $5`,
        [
          current.document_id,
          JSON.stringify(row.content),
          row.placementKey,
          row.sectionTypeKey,
          row.id,
        ],
      );
      await client.query(
        `INSERT INTO document_tree_content (content_document_id, tree_document_id)
         VALUES ($1, $2) ON CONFLICT (content_document_id) DO NOTHING`,
        [row.contentDocumentId, current.document_id],
      );
    }
    const updated = await client.query<{tree_version: string | number}>(
      `UPDATE document_trees
          SET template_id = $2, template_version = $3, template_manifest_hash = $4,
              migration_diff = $5::jsonb, migration_diff_hash = $6,
              tree_version = tree_version + 1, updated_at = now()
        WHERE document_id = $1 RETURNING tree_version`,
      [
        current.document_id, plan.target.id, plan.target.version, plan.target.manifestHash,
        JSON.stringify(plan.diff), plan.diffHash,
      ],
    );
    const treeVersion = Number(updated.rows[0]!.tree_version);
    const event = {
      type: 'tree.migration.applied', treeVersion, target: plan.target, diffHash: plan.diffHash,
      at: new Date().toISOString(),
    } as unknown as TreeEvent;
    const audit = await writeTreeVersion(client, {
      documentId: current.document_id,
      treeVersion,
      source: 'migration',
      actor: input.actor,
      event,
      snapshot: buildTreeSnapshot(auditRows(rows, selectedManifest), {
        source: 'migration', template: plan.target, manifest: selectedManifest,
      }),
    });
    await client.query(
      `INSERT INTO document_tree_migration_evidence (document_id, evidence, assignments)
       VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (document_id) DO UPDATE SET
         evidence = EXCLUDED.evidence, assignments = EXCLUDED.assignments`,
      [
        current.document_id,
        input.externalEvidence === undefined ? null : JSON.stringify(input.externalEvidence),
        input.externalEvidence === undefined ? null : JSON.stringify(input.externalEvidence.assignments),
      ],
    );
    await client.query(
      "UPDATE document_trees SET migration_state = 'complete' WHERE document_id = $1",
      [current.document_id],
    );
    await client.query('COMMIT');
    outcome = plan.target.id === DEFAULT_TREE_MANIFEST.id ? 'equivalent' : 'ownerOnly';
    published = {eventSeq: audit.eventSeq, treeVersion};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const unrepresentable = error instanceof TreeMigrationUnrepresentableError ||
      error instanceof TreeMigrationEvidenceError;
    await markFailure(candidate.document_id, unrepresentable ? 'unrepresentable' : 'failed');
    if (unrepresentable) return 'unrepresentable';
    throw error;
  } finally {
    client.release();
  }
  await invalidateTreeAfterCommit(candidate.document_id, published!.eventSeq);
  await publish(candidate.document_id, published!.eventSeq, published!.treeVersion);
  return outcome;
}

export async function migrateLegacyTrees(input: {
  actor: Actor;
  externalEvidenceByTree?: ReadonlyMap<string, SignedLegacyMigrationEvidence>;
  retryUnrepresentableTreeId?: string;
}): Promise<{
  equivalent: number;
  ownerOnly: number;
  alreadyComplete: number;
  failed: number;
  unrepresentable: number;
}> {
  authenticatedMigrationService(input.actor);
  const selected = await pool.query<TreeRow>(
    `SELECT t.document_id, t.tree_version, t.migration_state, t.template_id, d.bucket
       FROM document_trees t JOIN documents d ON d.id = t.document_id
      WHERE $1::text IS NULL OR t.document_id = $1
      ORDER BY t.document_id`,
    [input.retryUnrepresentableTreeId ?? null],
  );
  const summary = {equivalent: 0, ownerOnly: 0, alreadyComplete: 0, failed: 0, unrepresentable: 0};
  for (const row of selected.rows) {
    try {
      const outcome = await migrateOne({
        row,
        actor: input.actor,
        externalEvidence: input.externalEvidenceByTree?.get(row.document_id),
        allowUnrepresentableRetry: input.retryUnrepresentableTreeId === row.document_id,
      });
      summary[outcome] += 1;
      treeMigrations.inc({outcome});
    } catch {
      summary.failed += 1;
      treeMigrations.inc({outcome: 'failed'});
    }
  }
  return summary;
}
