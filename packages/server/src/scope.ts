import {HttpError} from './types.js';

const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_KEY_BYTES = 1024;

export type Scope = {
  bucket: string;
  prefix: string;
  documentId?: string;
};

export type DocumentAddress = {
  id: string;
  bucket: string;
  key: string;
};

export type ContinuationSort = 'key' | 'updated';

export type ContinuationBinding = {
  bucket: string;
  prefix: string;
  delimiter: '' | '/';
  sort: ContinuationSort;
};

export type KeyContinuationPayload = ContinuationBinding & {
  v: 1;
  sort: 'key';
  after: string | null;
};

export type UpdatedContinuationPayload = ContinuationBinding & {
  v: 1;
  sort: 'updated';
  after: {updatedAt: string; id: string} | null;
};

export type ContinuationPayload =
  | KeyContinuationPayload
  | UpdatedContinuationPayload;

function invalidKey(message: string): HttpError {
  return new HttpError(400, message, 'InvalidKey');
}

function normalizedString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw invalidKey(`${field} must be a string`);
  }
  const normalized = value.normalize('NFC');
  if (Buffer.byteLength(normalized, 'utf8') > MAX_KEY_BYTES) {
    throw invalidKey(`${field} must be at most ${MAX_KEY_BYTES} bytes`);
  }
  if (CONTROL_RE.test(normalized)) {
    throw invalidKey(`${field} must not contain control characters`);
  }
  return normalized;
}

function assertSegments(segments: string[], field: string): void {
  for (const segment of segments) {
    if (segment === '') {
      throw invalidKey(`${field} must not contain empty segments`);
    }
    if (segment === '.' || segment === '..') {
      throw invalidKey(`${field} must not contain . or .. segments`);
    }
  }
}

export function validateBucketName(value: unknown): string {
  if (typeof value !== 'string' || !BUCKET_RE.test(value)) {
    throw new HttpError(
      400,
      'bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric',
      'InvalidBucketName',
    );
  }
  return value;
}

export function validateKey(value: unknown): string {
  const key = normalizedString(value, 'key');
  if (key === '') {
    throw invalidKey('key must not be empty');
  }
  if (key.startsWith('/') || key.endsWith('/')) {
    throw invalidKey('key must not start or end with /');
  }
  assertSegments(key.split('/'), 'key');
  return key;
}

/**
 * Token prefixes are folder boundaries: the whole bucket ("") or a path that
 * ends in "/". This is what makes `/contracts/` safe against
 * `/contracts-secret/`.
 */
export function validateTokenPrefix(value: unknown): string {
  const prefix = normalizedString(value, 'prefix');
  if (prefix === '') {
    return '';
  }
  if (prefix.startsWith('/')) {
    throw invalidKey('prefix must not start with /');
  }
  if (!prefix.endsWith('/')) {
    throw invalidKey('prefix must end with /');
  }
  assertSegments(prefix.split('/').slice(0, -1), 'prefix');
  return prefix;
}

/**
 * A list filter is an arbitrary S3-style prefix, not a security boundary, so
 * it does not need a trailing slash. It still has to be a well-formed path.
 */
export function validateListPrefix(value: unknown): string {
  const prefix = normalizedString(value, 'prefix');
  if (prefix.startsWith('/')) {
    throw invalidKey('prefix must not start with /');
  }
  const segments = prefix.split('/');
  if (segments.at(-1) === '') {
    segments.pop();
  }
  assertSegments(segments, 'prefix');
  return prefix;
}

export function scopeContains(
  scope: Pick<Scope, 'bucket' | 'prefix'>,
  address: {bucket: string; key: string},
): boolean {
  return (
    scope.bucket === address.bucket &&
    (scope.prefix === '' || address.key.startsWith(scope.prefix))
  );
}

export function inScope(scope: Scope, doc: DocumentAddress): boolean {
  return (
    scopeContains(scope, doc) &&
    (scope.documentId === undefined || scope.documentId === doc.id)
  );
}

export function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug === '' ? 'document' : slug;
}

function invalidContinuation(): HttpError {
  return new HttpError(
    400,
    'Invalid continuation token',
    'InvalidContinuationToken',
  );
}

export function encodeContinuationToken(payload: ContinuationPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function readAfterKey(value: unknown): string | null {
  if (value === null || typeof value === 'string') {
    return value;
  }
  throw invalidContinuation();
}

export function decodeContinuationToken(
  token: string,
  expected: ContinuationBinding,
): ContinuationPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(token, 'base64url').toString('utf8'),
    ) as unknown;
  } catch {
    throw invalidContinuation();
  }

  if (parsed === null || typeof parsed !== 'object') {
    throw invalidContinuation();
  }
  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.v !== 1 ||
    candidate.sort !== expected.sort ||
    candidate.bucket !== expected.bucket ||
    candidate.prefix !== expected.prefix ||
    candidate.delimiter !== expected.delimiter
  ) {
    throw invalidContinuation();
  }

  const binding = {
    bucket: expected.bucket,
    delimiter: expected.delimiter,
    prefix: expected.prefix,
  };

  if (expected.sort === 'key') {
    return {
      ...binding,
      after: readAfterKey(candidate.after),
      sort: 'key',
      v: 1,
    };
  }

  const after = candidate.after;
  if (after === null) {
    return {...binding, after: null, sort: 'updated', v: 1};
  }
  if (
    after === null ||
    typeof after !== 'object' ||
    typeof (after as {updatedAt?: unknown}).updatedAt !== 'string' ||
    typeof (after as {id?: unknown}).id !== 'string'
  ) {
    throw invalidContinuation();
  }
  return {
    ...binding,
    after: {
      id: (after as {id: string}).id,
      updatedAt: (after as {updatedAt: string}).updatedAt,
    },
    sort: 'updated',
    v: 1,
  };
}
