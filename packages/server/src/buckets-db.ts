import {
  collectKeyListing,
  collectUpdatedListing,
  type ListableDocument,
} from './bucket-listing.js';
import type {Actor} from './auth-types.js';
import {pool} from './db.js';
import {FLOWDOC_STAGING_KEY_PREFIX} from './flowdoc/types.js';
import {
  decodeContinuationToken,
  encodeContinuationToken,
  escapeLike,
  scopeContains,
  validateListPrefix,
  type ContinuationBinding,
  type Scope,
} from './scope.js';
import {
  AccessDeniedError,
  addressOf,
  type DocumentSummary,
  HttpError,
  NoSuchBucketError,
} from './types.js';

/**
 * FlowDoc import staging rows are hidden from every read surface (see
 * db.ts). The predicate is an exact prefix comparison — not LIKE, whose
 * `_` wildcard would also hide legitimate lookalike keys — and the prefix
 * is a module constant, never caller input.
 */
const STAGING_KEY_FILTER = `left(key, ${FLOWDOC_STAGING_KEY_PREFIX.length}) <> '${FLOWDOC_STAGING_KEY_PREFIX}'`;

type BucketRow = {
  name: string;
  display_name: string | null;
  created_at: Date;
  created_by: string | null;
};

export type BucketSummary = {
  name: string;
  displayName?: string;
  createdAt: string;
  createdBy?: string;
};

export type ListSort = 'key' | 'updated';

export type ListQuery = {
  prefix: string;
  delimiter?: '/';
  maxKeys: number;
  sort: ListSort;
  continuationToken?: string;
};

export type ListResponse = {
  bucket: string;
  prefix: string;
  delimiter: '' | '/';
  maxKeys: number;
  sort: ListSort;
  isTruncated: boolean;
  documents: DocumentSummary[];
  commonPrefixes: string[];
  nextContinuationToken?: string;
};

function toBucketSummary(row: BucketRow): BucketSummary {
  return {
    name: row.name,
    ...(row.display_name === null ? {} : {displayName: row.display_name}),
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.created_by === null ? {} : {createdBy: row.created_by}),
  };
}

function readQueryString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a single value`);
  }
  return value;
}

export function parseListQuery(
  raw: unknown,
  scope: Pick<Scope, 'prefix'>,
): ListQuery {
  const query =
    raw !== null && typeof raw === 'object'
      ? (raw as Record<string, unknown>)
      : {};
  const rawPrefix = readQueryString(query.prefix, 'prefix');
  const prefix =
    rawPrefix === undefined ? scope.prefix : validateListPrefix(rawPrefix);
  if (!prefix.startsWith(scope.prefix)) {
    throw new AccessDeniedError(
      'Requested prefix is outside the token scope',
    );
  }

  const rawDelimiter = readQueryString(query.delimiter, 'delimiter');
  let delimiter: '/' | undefined;
  if (rawDelimiter !== undefined) {
    if (rawDelimiter !== '/') {
      throw new HttpError(
        400,
        'delimiter must be "/" when supplied',
        'InvalidDelimiter',
      );
    }
    delimiter = '/';
  }

  const rawMaxKeys = readQueryString(query['max-keys'], 'max-keys');
  let maxKeys = 100;
  if (rawMaxKeys !== undefined) {
    maxKeys = Number(rawMaxKeys);
    if (!Number.isInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
      throw new HttpError(
        400,
        'max-keys must be an integer between 1 and 1000',
        'InvalidMaxKeys',
      );
    }
  }

  const rawSort = readQueryString(query.sort, 'sort');
  const sort = rawSort ?? 'key';
  if (sort !== 'key' && sort !== 'updated') {
    throw new HttpError(400, 'sort must be "key" or "updated"', 'InvalidSort');
  }

  const continuationToken = readQueryString(
    query['continuation-token'],
    'continuation-token',
  );

  return {
    ...(delimiter !== undefined && sort === 'key' ? {delimiter} : {}),
    ...(continuationToken === undefined ? {} : {continuationToken}),
    maxKeys,
    prefix,
    sort,
  };
}

export async function listBuckets(): Promise<BucketSummary[]> {
  const result = await pool.query<BucketRow>(
    `SELECT name, display_name, created_at, created_by
       FROM buckets
      ORDER BY name ASC`,
  );
  return result.rows.map(toBucketSummary);
}

export async function getBucket(name: string): Promise<BucketSummary | null> {
  const result = await pool.query<BucketRow>(
    `SELECT name, display_name, created_at, created_by
       FROM buckets
      WHERE name = $1`,
    [name],
  );
  return result.rows[0] ? toBucketSummary(result.rows[0]) : null;
}

export async function createBucket(
  name: string,
  displayName: string | undefined,
  actor: Actor,
): Promise<BucketSummary> {
  try {
    const result = await pool.query<BucketRow>(
      `INSERT INTO buckets (name, display_name, created_by)
       VALUES ($1, $2, $3)
       RETURNING name, display_name, created_at, created_by`,
      [name, displayName ?? null, actor.id],
    );
    return toBucketSummary(result.rows[0]!);
  } catch (error) {
    if ((error as {code?: string}).code === '23505') {
      throw new HttpError(409, 'Bucket already exists', 'BucketAlreadyExists');
    }
    throw error;
  }
}

export async function deleteBucket(name: string): Promise<void> {
  if (name === 'default') {
    throw new AccessDeniedError('The default bucket cannot be deleted');
  }
  const existing = await pool.query('SELECT 1 FROM buckets WHERE name = $1', [
    name,
  ]);
  if (existing.rowCount !== 1) {
    throw new NoSuchBucketError();
  }
  // Templates are pinned by documents; the FK is RESTRICT so a bucket delete
  // can never cascade-delete a manifest a document still needs.
  const templates = await pool.query(
    'SELECT 1 FROM templates WHERE bucket = $1 LIMIT 1',
    [name],
  );
  if (templates.rowCount === 1) {
    throw new HttpError(
      409,
      'Bucket still has templates; delete or move them first',
      'BucketNotEmpty',
    );
  }
  try {
    const result = await pool.query(
      `DELETE FROM buckets b
        WHERE b.name = $1
          AND NOT EXISTS (
            SELECT 1 FROM documents d WHERE d.bucket = b.name
          )`,
      [name],
    );
    if (result.rowCount !== 1) {
      throw new HttpError(409, 'Bucket is not empty', 'BucketNotEmpty');
    }
  } catch (error) {
    if ((error as {code?: string}).code === '23503') {
      throw new HttpError(409, 'Bucket is not empty', 'BucketNotEmpty');
    }
    throw error;
  }
}

type DocumentListRow = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  created_at: Date;
  updated_at: Date;
};

function toListable(row: DocumentListRow): ListableDocument {
  return {
    bucket: row.bucket,
    createdAt: new Date(row.created_at).toISOString(),
    id: row.id,
    key: row.key,
    title: row.title,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toSummary(row: ListableDocument): DocumentSummary {
  return {
    address: addressOf(row.bucket, row.key),
    bucket: row.bucket,
    createdAt: row.createdAt,
    id: row.id,
    key: row.key,
    title: row.title,
    updatedAt: row.updatedAt,
  };
}

export async function lookupDocument(
  bucket: string,
  key: string,
): Promise<DocumentSummary | null> {
  const result = await pool.query<DocumentListRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE bucket = $1 AND key = $2 AND ${STAGING_KEY_FILTER}`,
    [bucket, key],
  );
  return result.rows[0] ? toSummary(toListable(result.rows[0])) : null;
}

async function keyBatch(
  bucket: string,
  prefix: string,
  after: string | undefined,
  limit: number,
): Promise<ListableDocument[]> {
  const pattern = `${escapeLike(prefix)}%`;
  const result = await pool.query<DocumentListRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE bucket = $1
        AND key LIKE $2 ESCAPE '\\'
        AND ${STAGING_KEY_FILTER}
        AND ($3::text IS NULL OR key > $3)
      ORDER BY key ASC
      LIMIT $4`,
    [bucket, pattern, after ?? null, limit],
  );
  return result.rows.map(toListable);
}

async function updatedBatch(
  bucket: string,
  prefix: string,
  after: {updatedAt: string; id: string} | undefined,
  limit: number,
): Promise<ListableDocument[]> {
  const pattern = `${escapeLike(prefix)}%`;
  const result = await pool.query<DocumentListRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE bucket = $1
        AND key LIKE $2 ESCAPE '\\'
        AND ${STAGING_KEY_FILTER}
        AND (
          $3::timestamptz IS NULL
          OR (updated_at, id) < ($3::timestamptz, $4::text)
        )
      ORDER BY updated_at DESC, id DESC
      LIMIT $5`,
    [
      bucket,
      pattern,
      after?.updatedAt ?? null,
      after?.id ?? null,
      limit,
    ],
  );
  return result.rows.map(toListable);
}

export async function listBucketDocuments(
  scope: Pick<Scope, 'bucket' | 'prefix'>,
  bucket: string,
  query: ListQuery,
): Promise<ListResponse> {
  if (scope.bucket !== bucket) {
    throw new AccessDeniedError('Token is not valid for this bucket');
  }
  if (!query.prefix.startsWith(scope.prefix)) {
    throw new AccessDeniedError(
      'Requested prefix is outside the token scope',
    );
  }

  const delimiter = query.sort === 'key' ? (query.delimiter ?? '') : '';
  const binding: ContinuationBinding = {
    bucket,
    delimiter,
    prefix: query.prefix,
    sort: query.sort,
  };
  const payload =
    query.continuationToken === undefined
      ? null
      : decodeContinuationToken(query.continuationToken, binding);

  const include = (row: ListableDocument) =>
    row.key.startsWith(query.prefix) && scopeContains(scope, row);

  const page =
    query.sort === 'key'
      ? await collectKeyListing({
          ...(delimiter === '' ? {} : {delimiter: '/' as const}),
          fetchRows: (after, limit) =>
            keyBatch(bucket, query.prefix, after, limit),
          include,
          maxKeys: query.maxKeys,
          prefix: query.prefix,
          ...(payload?.sort === 'key' && payload.after !== null
            ? {startAfter: payload.after}
            : {}),
        })
      : await collectUpdatedListing({
          fetchRows: (after, limit) =>
            updatedBatch(bucket, query.prefix, after, limit),
          include,
          maxKeys: query.maxKeys,
          prefix: query.prefix,
          ...(payload?.sort === 'updated' && payload.after !== null
            ? {startAfter: payload.after}
            : {}),
        });

  const nextPayload =
    query.sort === 'key'
      ? {
          ...binding,
          after: page.lastScannedKey ?? null,
          sort: 'key' as const,
          v: 1 as const,
        }
      : {
          ...binding,
          after: page.lastUpdated ?? null,
          sort: 'updated' as const,
          v: 1 as const,
        };

  return {
    bucket,
    commonPrefixes: page.commonPrefixes,
    delimiter: delimiter as '' | '/',
    documents: page.documents.map(toSummary),
    isTruncated: page.isTruncated,
    maxKeys: query.maxKeys,
    ...(page.isTruncated
      ? {nextContinuationToken: encodeContinuationToken(nextPayload)}
      : {}),
    prefix: query.prefix,
    sort: query.sort,
  };
}

export function assertBucketExists(
  bucket: BucketSummary | null,
): asserts bucket is BucketSummary {
  if (bucket === null) {
    throw new NoSuchBucketError();
  }
}
