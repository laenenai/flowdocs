import type {PoolClient} from 'pg';

import {pool} from '../db-pool.js';
import type {
  LocalizedText,
  TemplateRecord,
  TemplateScope,
  TemplateStatus,
} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import {templateManifestHash} from './validate.js';

/** Anything that can run a query: the shared pool or a transaction client. */
export type Queryable = Pick<PoolClient, 'query'>;

/** A publish tried to replace an existing `(template_id, version)` row. */
export class TemplateVersionExists extends Error {
  readonly templateId: string;
  readonly version: string;

  constructor(templateId: string, version: string) {
    super(
      `Template ${templateId}@${version} already exists with a different manifest`,
    );
    this.name = 'TemplateVersionExists';
    this.templateId = templateId;
    this.version = version;
  }
}

/**
 * A publish collided with the same `(template_id, version)` in another scope,
 * bucket, or lifecycle state. Template ids are globally unique per version, so
 * that row cannot be adopted for the requested publish.
 */
export class TemplateVersionConflict extends Error {
  readonly templateId: string;
  readonly version: string;

  constructor(templateId: string, version: string, detail: string) {
    super(
      `Template ${templateId}@${version} cannot be published: ${detail}`,
    );
    this.name = 'TemplateVersionConflict';
    this.templateId = templateId;
    this.version = version;
  }
}

type TemplateRow = {
  template_id: string;
  version: string;
  scope: string;
  bucket: string | null;
  status: string;
  label: unknown;
  manifest: unknown;
  manifest_hash: string;
  created_by: string | null;
  created_at: Date | string;
  published_at: Date | string | null;
};

const TEMPLATE_COLUMNS = `template_id, version, scope, bucket, status, label,
  manifest, manifest_hash, created_by, created_at, published_at`;

/**
 * Bucket templates are visible only to their bucket; deployment templates are
 * visible everywhere. `$n` is the bucket parameter.
 */
function visibilityPredicate(bucketParameter: number): string {
  return `(scope = 'deployment' OR (scope = 'bucket' AND bucket = $${bucketParameter}))`;
}

function toIsoString(value: Date | string): string {
  return new Date(value).toISOString();
}

function toRecord(row: TemplateRow): TemplateRecord {
  return {
    templateId: row.template_id,
    version: row.version,
    scope: row.scope as TemplateScope,
    bucket: row.bucket,
    status: row.status as TemplateStatus,
    label: row.label as LocalizedText,
    manifest: row.manifest as TreeTemplateManifest,
    manifestHash: row.manifest_hash,
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
    publishedAt:
      row.published_at === null ? null : toIsoString(row.published_at),
  };
}

export type PublishTemplateInput = {
  manifest: TreeTemplateManifest;
  scope: TemplateScope;
  bucket?: string | null;
  createdBy?: string | null;
};

/**
 * Insert an immutable published template version.
 *
 * Republishing the exact same manifest is idempotent. Republishing the same
 * `(template_id, version)` with different content is rejected because
 * documents reference the version they were created from.
 */
export async function publishTemplate({
  manifest,
  scope,
  bucket = null,
  createdBy = null,
}: PublishTemplateInput): Promise<TemplateRecord> {
  if (scope === 'bucket' && (bucket === null || bucket === '')) {
    throw new Error('bucket-scoped templates require a bucket');
  }
  if (scope === 'deployment' && bucket !== null) {
    throw new Error('deployment-scoped templates must not set a bucket');
  }

  if (!('kind' in manifest) || manifest.schema !== 1 || manifest.kind !== 'tree') {
    throw new Error('Only schema 1 kind tree templates can be published');
  }
  const manifestHash = templateManifestHash(manifest);
  const inserted = await pool.query<TemplateRow>(
    `INSERT INTO templates
       (template_id, version, scope, bucket, status, label, manifest,
        manifest_hash, created_by, published_at)
     VALUES ($1, $2, $3, $4, 'published', $5::jsonb, $6::jsonb, $7, $8, now())
     ON CONFLICT (template_id, version) DO NOTHING
     RETURNING ${TEMPLATE_COLUMNS}`,
    [
      manifest.id,
      manifest.version,
      scope,
      bucket,
      JSON.stringify(manifest.label),
      JSON.stringify(manifest),
      manifestHash,
      createdBy,
    ],
  );

  const insertedRow = inserted.rows[0];
  if (insertedRow !== undefined) {
    return toRecord(insertedRow);
  }

  const existing = await pool.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM templates
      WHERE template_id = $1 AND version = $2`,
    [manifest.id, manifest.version],
  );
  const existingRow = existing.rows[0];
  if (existingRow === undefined) {
    throw new Error(
      `Template ${manifest.id}@${manifest.version} disappeared during publish`,
    );
  }

  if (
    existingRow.scope !== scope ||
    existingRow.bucket !== bucket
  ) {
    const existingScope =
      existingRow.scope === 'deployment'
        ? 'deployment'
        : `bucket ${existingRow.bucket}`;
    const requestedScope =
      scope === 'deployment' ? 'deployment' : `bucket ${bucket}`;
    throw new TemplateVersionConflict(
      manifest.id,
      manifest.version,
      `already published as ${existingScope}, not ${requestedScope}`,
    );
  }
  if (existingRow.status !== 'published') {
    throw new TemplateVersionConflict(
      manifest.id,
      manifest.version,
      `existing row is ${existingRow.status}, not published`,
    );
  }
  if (existingRow.manifest_hash !== manifestHash) {
    throw new TemplateVersionExists(manifest.id, manifest.version);
  }
  return toRecord(existingRow);
}

/** Read one published version, never crossing the caller's bucket boundary. */
export async function getTemplate(
  templateId: string,
  version: string,
  {bucket}: {bucket: string},
): Promise<TemplateRecord | null> {
  const result = await pool.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM templates
      WHERE template_id = $1
        AND version = $2
        AND status = 'published'
        AND ${visibilityPredicate(3)}`,
    [templateId, version, bucket],
  );
  const row = result.rows[0];
  return row === undefined ? null : toRecord(row);
}

/**
 * Read one exact version in the requested lifecycle states.
 *
 * This is the pinned loader's lookup: it resolves the exact `template_id` and
 * `version` only — never `latest`, a range, or a substitute manifest. Without
 * a `bucket`, only deployment-scoped rows are visible (a bucket-less reader
 * has no bucket rows); with one, the usual deployment-or-own-bucket predicate
 * applies. Callers choose the allowed states: `new-instance` selections may
 * use only `published`, while existing pins may also read `deprecated`.
 */
export async function getExactTemplate(
  templateId: string,
  version: string,
  {
    bucket,
    statuses,
    db = pool,
  }: {
    bucket?: string;
    statuses: readonly TemplateStatus[];
    db?: Queryable;
  },
): Promise<TemplateRecord | null> {
  if (statuses.length === 0) {
    throw new Error('getExactTemplate requires at least one lifecycle status');
  }
  const params: unknown[] = [templateId, version, [...statuses]];
  let visibility: string;
  if (bucket === undefined) {
    visibility = `scope = 'deployment'`;
  } else {
    visibility = visibilityPredicate(4);
    params.push(bucket);
  }
  const result = await db.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM templates
      WHERE template_id = $1
        AND version = $2
        AND status = ANY($3)
        AND ${visibility}`,
    params,
  );
  const row = result.rows[0];
  return row === undefined ? null : toRecord(row);
}

/** Published templates visible to a bucket: its own plus deployment rows. */
export async function listTemplates({
  bucket,
}: {
  bucket: string;
}): Promise<TemplateRecord[]> {
  const result = await pool.query<TemplateRow>(
    `SELECT ${TEMPLATE_COLUMNS}
       FROM templates
      WHERE status = 'published'
        AND manifest->>'kind' = 'tree'
        AND ${visibilityPredicate(1)}
      ORDER BY template_id ASC, version ASC`,
    [bucket],
  );
  return result.rows.map(toRecord);
}

function parseSemver(version: string): [number, number, number] | null {
  const parts = version.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const numbers = parts.map((part) =>
    /^\d+$/.test(part) ? Number(part) : Number.NaN,
  );
  if (!numbers.every((value) => Number.isSafeInteger(value))) {
    return null;
  }
  return [numbers[0]!, numbers[1]!, numbers[2]!];
}

function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a === null || b === null) {
    return 0;
  }
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) {
      return a[index]! - b[index]!;
    }
  }
  return 0;
}

/**
 * Highest published SemVer visible to the bucket. `published_at` is audit
 * metadata and deliberately not the ordering key.
 */
export async function latestPublishedVersion(
  templateId: string,
  {bucket}: {bucket: string},
): Promise<string | null> {
  const result = await pool.query<{status: string; version: string}>(
    `SELECT version, status
       FROM templates
      WHERE template_id = $1
        AND status = 'published'
        AND ${visibilityPredicate(2)}`,
    [templateId, bucket],
  );

  let latest: string | null = null;
  for (const row of result.rows) {
    if (row.status !== 'published') {
      continue;
    }
    if (latest === null || compareSemver(row.version, latest) > 0) {
      latest = row.version;
    }
  }
  return latest;
}
