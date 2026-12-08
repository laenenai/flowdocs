import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {getExactTemplate} from '../templates/db.js';
import {
  OWNER_ONLY_MIGRATION_TREE,
  OWNER_ONLY_MIGRATION_TREE_MANIFEST,
  type TreeTemplatePin,
  type TreeTemplateRef,
} from '../templates/default-tree.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeHostRegistry,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {templateManifestHash} from '../templates/validate.js';
import {HttpError} from '../types.js';
import {treeMigrationGrants} from '../metrics.js';
import {isReservedTreeOwner, type TreeClaims as CanonicalTreeClaims} from './claims.js';
import type {TreeEventBus} from './event-bus.js';
import {invalidateTreeAfterCommit, type TreeRoomInvalidator} from './connection-invalidator.js';
import {assertTreeMigrationReady, TreeMigrationUnrepresentable} from './migration-gate.js';
import {
  planExactMigrationDiff,
  TreeMigrationEvidenceError,
  type EffectivePrincipalDiff,
  type SignedLegacyMigrationEvidence,
} from './migration-policy.js';
import {buildTreeSnapshot} from './snapshot.js';
import {loadTreeRows} from './tree-db.js';
import type {TreeClaims, TreeEvent, TreeNodeRow} from './types.js';
import {writeTreeVersion} from './version-writer.js';

export type TreeMigrationApprovalInput = {
  documentId: string;
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
  invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
  hostRegistry?: TreeHostRegistry;
  target: TreeTemplateRef;
  diffHash: string;
  approve: true;
};

type CurrentState = {
  treeVersion: number;
  bucket: string;
  key: string;
  pin: TreeTemplatePin;
};

function forbidden(): never {
  throw new HttpError(403, 'Only the unbound tree-wide owner may review migration grants', 'TreeForbidden');
}

function assertOwner(claims: TreeClaims): void {
  if (!isReservedTreeOwner(claims as CanonicalTreeClaims)) forbidden();
  // The reserved tree owner is the only principal granted manage_tree by the
  // required owner-only map. The current pin is checked independently below.
  if (claims.role !== 'owner') forbidden();
}

function notRequired(): never {
  throw new HttpError(409, 'The tree is not in owner-only migration review', 'TreeMigrationGrantNotRequired');
}

async function currentState(
  documentId: string,
  db: PoolClient | typeof pool,
  lock = false,
): Promise<CurrentState> {
  const result = await db.query<{
    tree_version: string | number;
    bucket: string;
    key: string;
    template_id: string | null;
    template_version: string | null;
    template_manifest_hash: string | null;
  }>(
    `SELECT t.tree_version, d.bucket, d.key,
            t.template_id, t.template_version, t.template_manifest_hash
       FROM document_trees t JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1${lock ? ' FOR UPDATE OF t' : ''}`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  if (
    row.template_id !== OWNER_ONLY_MIGRATION_TREE.id ||
    row.template_version !== OWNER_ONLY_MIGRATION_TREE.version ||
    row.template_manifest_hash !== templateHashOfBuiltIn()
  ) {
    notRequired();
  }
  return {
    treeVersion: Number(row.tree_version),
    bucket: row.bucket,
    key: row.key,
    pin: {id: row.template_id, version: row.template_version, manifestHash: row.template_manifest_hash},
  };
}

function templateHashOfBuiltIn(): string {
  return templateManifestHash(OWNER_ONLY_MIGRATION_TREE_MANIFEST);
}

function pin(record: TemplateRecord): TreeTemplatePin {
  return {id: record.templateId, version: record.version, manifestHash: record.manifestHash};
}

async function targetManifest(
  db: PoolClient | typeof pool,
  bucket: string,
  ref: TreeTemplateRef,
  hostRegistry: TreeHostRegistry,
): Promise<{pin: TreeTemplatePin; manifest: TreeTemplateManifest}> {
  if (typeof ref.id !== 'string' || ref.id === '' || !/^\d+\.\d+\.\d+$/.test(ref.version)) {
    throw new HttpError(422, 'Exact tree template id and SemVer are required', 'TreeTemplateReferenceInvalid');
  }
  const record = await getExactTemplate(ref.id, ref.version, {
    bucket,
    statuses: ['published'],
    db,
  });
  if (record === null || record.schemaVersion !== 3 || templateManifestHash(record.manifest) !== record.manifestHash) {
    throw new HttpError(404, 'Tree template not found', 'TemplateNotFound');
  }
  try {
    const manifest = parseTreeTemplateManifest(record.manifest, hostRegistry);
    if (manifest.id !== record.templateId || manifest.version !== record.version) throw new Error('identity');
    return {pin: pin(record), manifest};
  } catch {
    throw new HttpError(409, 'The target graph is unsafe for migration grants', 'TreeMigrationTargetUnsafe');
  }
}

async function storedAssignments(
  db: PoolClient | typeof pool,
  documentId: string,
): Promise<SignedLegacyMigrationEvidence['assignments'] | undefined> {
  const result = await db.query<{assignments: unknown}>(
    'SELECT assignments FROM document_tree_migration_evidence WHERE document_id = $1',
    [documentId],
  );
  const assignments = result.rows[0]?.assignments;
  return assignments === null || assignments === undefined
    ? undefined
    : assignments as SignedLegacyMigrationEvidence['assignments'];
}

async function preview(input: {
  documentId: string;
  target: TreeTemplateRef;
  claims: TreeClaims;
  db: PoolClient | typeof pool;
  lock?: boolean;
  baseVersion?: number;
  hostRegistry?: TreeHostRegistry;
}): Promise<{target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string; treeVersion: number; bucket: string}> {
  assertOwner(input.claims);
  await assertTreeMigrationReady(input.documentId, input.db);
  const current = await currentState(input.documentId, input.db, input.lock === true);
  const target = await targetManifest(input.db, current.bucket, input.target, input.hostRegistry ?? DENY_ALL_TREE_HOSTS);
  if (target.pin.id === current.pin.id && target.pin.version === current.pin.version) notRequired();
  const rows = await loadTreeRows(input.documentId, input.db);
  const assignments = await storedAssignments(input.db, input.documentId);
  let plan: ReturnType<typeof planExactMigrationDiff>;
  try {
    plan = planExactMigrationDiff({
      rows,
      currentManifest: OWNER_ONLY_MIGRATION_TREE_MANIFEST,
      targetManifest: target.manifest,
      ...(assignments === undefined ? {} : {verifiedAssignments: assignments}),
    });
  } catch (error) {
    if (error instanceof TreeMigrationEvidenceError) throw new TreeMigrationUnrepresentable();
    throw error;
  }
  if (plan.target.manifestHash !== target.pin.manifestHash) {
    throw new HttpError(409, 'The target graph is unsafe for migration grants', 'TreeMigrationTargetUnsafe');
  }
  if (input.lock === true && current.treeVersion !== input.baseVersion) {
    throw new HttpError(409, 'The document tree changed since it was read', 'TreeVersionConflict', {currentVersion: current.treeVersion});
  }
  return {...plan, treeVersion: current.treeVersion, bucket: current.bucket};
}

export async function previewMigrationGrantChange(input: {
  documentId: string;
  target: TreeTemplateRef;
  claims: TreeClaims;
}): Promise<{target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string}> {
  const {treeVersion: _treeVersion, bucket: _bucket, ...result} = await preview({
    ...input,
    db: pool,
  });
  return result;
}

function approvedRows(rows: readonly TreeNodeRow[], manifest: TreeTemplateManifest): TreeNodeRow[] {
  return rows.map((row) => {
    const placementKey = row.parentId === null ? manifest.legacyMigration!.rootPlacement : null;
    const sectionTypeKey = manifest.legacyMigration!.sectionType;
    return {
      ...row,
      placementKey,
      sectionTypeKey,
      acl: selectExactNodeAcl(manifest, {placementKey, sectionTypeKey}),
    };
  });
}

export async function approveMigrationGrantChange(
  input: TreeMigrationApprovalInput,
): Promise<{treeVersion: number; template: TreeTemplatePin}> {
  assertOwner(input.claims);
  if (input.approve !== true) {
    throw new HttpError(422, 'Affirmative migration grant approval is required', 'TreeMigrationApprovalRequired');
  }
  const client = await pool.connect();
  let eventSeq = 0;
  let response: {treeVersion: number; template: TreeTemplatePin};
  try {
    await client.query('BEGIN');
    const review = await preview({
      documentId: input.documentId,
      target: input.target,
      claims: input.claims,
      db: client,
      lock: true,
      baseVersion: input.baseVersion,
      hostRegistry: input.hostRegistry,
    });
    if (review.diffHash !== input.diffHash) {
      throw new HttpError(409, 'The reviewed migration diff has changed', 'TreeMigrationDiffConflict', {currentDiffHash: review.diffHash});
    }
    const target = await targetManifest(client, review.bucket, input.target, input.hostRegistry ?? DENY_ALL_TREE_HOSTS);
    if (
      target.pin.id !== review.target.id || target.pin.version !== review.target.version ||
      target.pin.manifestHash !== review.target.manifestHash
    ) {
      throw new HttpError(409, 'The reviewed migration diff has changed', 'TreeMigrationDiffConflict');
    }
    const currentRows = await loadTreeRows(input.documentId, client);
    const {closeTreeRoomsForMigration} = await import('../collab.js');
    await closeTreeRoomsForMigration(
      input.documentId,
      currentRows.map((row) => row.contentDocumentId).filter((id): id is string => id !== null),
    );
    const rows = approvedRows(currentRows, target.manifest);
    for (const row of rows) {
      await client.query(
        'UPDATE document_nodes SET placement_key = $2, section_type_key = $3 WHERE document_id = $1 AND id = $4',
        [input.documentId, row.placementKey, row.sectionTypeKey, row.id],
      );
    }
    const treeVersion = review.treeVersion + 1;
    await client.query(
      `UPDATE document_trees
          SET template_id = $2, template_version = $3, template_manifest_hash = $4,
              migration_diff = $5::jsonb, migration_diff_hash = $6,
              tree_version = $7, updated_at = now()
        WHERE document_id = $1`,
      [input.documentId, review.target.id, review.target.version, review.target.manifestHash,
        JSON.stringify(review.diff), review.diffHash, treeVersion],
    );
    const event = {
      type: 'tree.migration.grants.approved', treeVersion, target: review.target,
      diffHash: review.diffHash, at: new Date().toISOString(),
    } as unknown as TreeEvent;
    const audit = await writeTreeVersion(client, {
      documentId: input.documentId,
      treeVersion,
      source: 'migration',
      actor: input.actor,
      event,
      snapshot: buildTreeSnapshot(rows),
    });
    eventSeq = audit.eventSeq;
    await client.query('COMMIT');
    response = {treeVersion, template: review.target};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await invalidateTreeAfterCommit(input.documentId, eventSeq, input.invalidator);
  await input.bus.publish({documentId: input.documentId, eventSeq, treeVersion: response.treeVersion});
  treeMigrationGrants.inc();
  return response;
}
