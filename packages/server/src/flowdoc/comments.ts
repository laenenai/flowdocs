import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import type {
  FlowdocCommentAnchor,
  FlowdocCommentAuthor,
  FlowdocCommentReply,
  FlowdocCommentThread,
  FlowdocCommentsFile,
} from './types.js';

/**
 * Options for validating a `comments.json` payload from an untrusted
 * archive. `assetIds` is the set of asset ids the archive's manifest
 * declares; every image anchor must reference one of them.
 */
export type CommentsValidationOptions = {
  assetIds: Set<string>;
  annotations?: ReadonlyMap<string, {assetId: string; page: number}>;
  limits: FlowdocLimits;
};

/** Id translation tables plus the reply-id generator used on import. */
export type CommentRemapMaps = {
  assetIds: Map<string, string>;
  annotationIds?: ReadonlyMap<string, string>;
  threadIds: Map<string, string>;
  generateId: () => string;
};

// The same id rule as document `markIds`, so a mark in `document.json`
// always maps unambiguously onto a thread (or reply) in `comments.json`.
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COLOR_RE = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Every bounded string rejects NUL and the C1 control block.
const NUL_C1_RE = /[\u0000\u0080-\u009f]/u;
// Bodies and quotes may additionally keep tab and newline but no other C0.
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f]/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;

const MAX_QUOTE_CHARS = 2_000;
const MAX_BODY_CHARS = 5_000;
const MAX_AUTHOR_ID_CHARS = 200;
const MAX_AUTHOR_NAME_CHARS = 80;

const THREAD_KEYS = [
  'id',
  'quote',
  'body',
  'author',
  'anchor',
  'resolved',
  'createdAt',
  'updatedAt',
  'replies',
] as const;
const REPLY_KEYS = ['id', 'body', 'author', 'createdAt'] as const;

// ---------------------------------------------------------------------------
// Errors and primitives
// ---------------------------------------------------------------------------

function invalidComments(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidComments', `Invalid comments file: ${message}`);
}

function describeValue(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Prototype-related names are rejected anywhere in the file, recursively,
 * before any other validation runs — including inside anchors, authors,
 * replies, and anything a future schema might forward to a renderer.
 */
function rejectPrototypeKeys(root: unknown): void {
  const pending: unknown[] = [root];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || visited.has(value)) {
      continue;
    }
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw invalidComments(`prototype-related key '${key}' is not allowed`);
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
}

/** Requires exactly `required` keys (plus any `optional` ones) — no more. */
function requireExactKeys(
  record: Record<string, unknown>,
  field: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw invalidComments(`${field} is missing required key '${key}'`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw invalidComments(`${field} contains unknown key '${key}'`);
    }
  }
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxChars: number,
  options: {allowLineBreaks?: boolean} = {},
): string {
  if (typeof value !== 'string') {
    throw invalidComments(`${field} must be a string`);
  }
  if (value.length > maxChars) {
    throw invalidComments(`${field} exceeds ${maxChars} characters`);
  }
  if (
    NUL_C1_RE.test(value) ||
    (options.allowLineBreaks === true && BODY_CONTROL_RE.test(value))
  ) {
    throw invalidComments(`${field} contains control characters`);
  }
  return value;
}

/** Timestamps are any `Date.parse`-able string without control characters. */
function requireTimestamp(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    CONTROL_CHAR_RE.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw invalidComments(`${field} must be a timestamp accepted by Date.parse`);
  }
  return value;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw invalidComments(`${field} must be a boolean`);
  }
  return value;
}

function requireCommentId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw invalidComments(
      `${field} must be a comment id matching ${ID_RE} (got ${describeValue(value)})`,
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Schema walkers
// ---------------------------------------------------------------------------

function validateAuthor(value: unknown, field: string): FlowdocCommentAuthor {
  if (!isObject(value)) {
    throw invalidComments(`${field} must be an object`);
  }
  requireExactKeys(value, field, ['id', 'name'], ['color']);
  const author: FlowdocCommentAuthor = {
    id: requireBoundedString(value.id, `${field}.id`, MAX_AUTHOR_ID_CHARS),
    name: requireBoundedString(value.name, `${field}.name`, MAX_AUTHOR_NAME_CHARS),
  };
  if (Object.hasOwn(value, 'color')) {
    if (typeof value.color !== 'string' || !COLOR_RE.test(value.color)) {
      throw invalidComments(`${field}.color must be #rrggbb or #rrggbbaa hex`);
    }
    author.color = value.color;
  }
  return author;
}

function requireCoordinate(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw invalidComments(
      `${field}: image anchor coordinates must be finite numbers between 0 and 1`,
    );
  }
  return value;
}

function validateAnchor(
  value: unknown,
  field: string,
  assetIds: Set<string>,
  annotations: CommentsValidationOptions['annotations'],
): FlowdocCommentAnchor {
  if (!isObject(value)) {
    throw invalidComments(`${field} must be an object`);
  }
  const kind = value.kind;
  if (kind === 'text') {
    requireExactKeys(value, field, ['kind']);
    return {kind: 'text'};
  }
  if (kind === 'image') {
    requireExactKeys(value, field, ['kind', 'assetId', 'x', 'y']);
    if (typeof value.assetId !== 'string' || !UUID_RE.test(value.assetId)) {
      throw invalidComments(`${field}.assetId must be a UUID`);
    }
    if (!assetIds.has(value.assetId)) {
      throw invalidComments(
        `${field} references missing asset '${value.assetId}'`,
      );
    }
    return {
      kind: 'image',
      assetId: value.assetId,
      x: requireCoordinate(value.x, `${field}.x`),
      y: requireCoordinate(value.y, `${field}.y`),
    };
  }
  if (kind === 'pdf') {
    requireExactKeys(value, field, ['kind', 'assetId', 'annotationId', 'page']);
    if (typeof value.assetId !== 'string' || !UUID_RE.test(value.assetId)) {
      throw invalidComments(`${field}.assetId must be a UUID`);
    }
    if (!assetIds.has(value.assetId)) {
      throw invalidComments(`${field} references missing asset '${value.assetId}'`);
    }
    if (typeof value.annotationId !== 'string' || !ID_RE.test(value.annotationId)) {
      throw invalidComments(`${field}.annotationId must match ${ID_RE}`);
    }
    if (
      typeof value.page !== 'number' ||
      !Number.isInteger(value.page) ||
      value.page < 0 ||
      value.page > 2_147_483_647
    ) {
      throw invalidComments(`${field}.page must be a non-negative integer`);
    }
    const annotation = annotations?.get(value.annotationId);
    if (annotation === undefined) {
      throw invalidComments(
        `${field} references annotation '${value.annotationId}' missing from annotations.json`,
      );
    }
    if (annotation.assetId !== value.assetId || annotation.page !== value.page) {
      throw invalidComments(
        `${field} does not match the asset and page of annotation '${value.annotationId}'`,
      );
    }
    return {
      kind: 'pdf',
      assetId: value.assetId,
      annotationId: value.annotationId,
      page: value.page,
    };
  }
  throw invalidComments(`${field}.kind must be 'text', 'image', or 'pdf'`);
}

function validateReply(
  value: unknown,
  field: string,
  seenReplyIds: Set<string>,
): FlowdocCommentReply {
  if (!isObject(value)) {
    throw invalidComments(`${field} must be an object`);
  }
  requireExactKeys(value, field, REPLY_KEYS);
  const id = requireCommentId(value.id, `${field}.id`);
  if (seenReplyIds.has(id)) {
    throw invalidComments(`duplicate comment id '${id}' in ${field}`);
  }
  seenReplyIds.add(id);
  return {
    id,
    body: requireBoundedString(value.body, `${field}.body`, MAX_BODY_CHARS, {
      allowLineBreaks: true,
    }),
    author: validateAuthor(value.author, `${field}.author`),
    createdAt: requireTimestamp(value.createdAt, `${field}.createdAt`),
  };
}

function validateThread(
  value: unknown,
  index: number,
  options: CommentsValidationOptions,
  seenThreadIds: Set<string>,
): FlowdocCommentThread {
  const field = `threads[${index}]`;
  if (!isObject(value)) {
    throw invalidComments(`${field} must be an object`);
  }
  requireExactKeys(value, field, THREAD_KEYS);
  const id = requireCommentId(value.id, `${field}.id`);
  if (seenThreadIds.has(id)) {
    throw invalidComments(`duplicate comment id '${id}'`);
  }
  seenThreadIds.add(id);

  const replies = value.replies;
  if (!Array.isArray(replies)) {
    throw invalidComments(`${field}.replies must be an array`);
  }
  if (replies.length > options.limits.maxRepliesPerThread) {
    throw invalidComments(
      `${field} contains ${replies.length} replies, exceeding the limit of ` +
        `${options.limits.maxRepliesPerThread}`,
    );
  }
  const seenReplyIds = new Set<string>();
  return {
    id,
    quote: requireBoundedString(value.quote, `${field}.quote`, MAX_QUOTE_CHARS, {
      allowLineBreaks: true,
    }),
    body: requireBoundedString(value.body, `${field}.body`, MAX_BODY_CHARS, {
      allowLineBreaks: true,
    }),
    author: validateAuthor(value.author, `${field}.author`),
    anchor: validateAnchor(
      value.anchor,
      `${field}.anchor`,
      options.assetIds,
      options.annotations,
    ),
    resolved: requireBoolean(value.resolved, `${field}.resolved`),
    createdAt: requireTimestamp(value.createdAt, `${field}.createdAt`),
    updatedAt: requireTimestamp(value.updatedAt, `${field}.updatedAt`),
    replies: replies.map((reply, replyIndex) =>
      validateReply(reply, `${field}.replies[${replyIndex}]`, seenReplyIds),
    ),
  };
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Validates a parsed `comments.json` payload.
 *
 * Enforces the spec's exact key sets at every object level, the comment id
 * regex, author field lengths, hex colors, `Date.parse`-able timestamps,
 * normalized image-anchor coordinates, declared-asset references, and the
 * thread/reply count limits. Returns a freshly built file; the input is
 * never mutated.
 */
export function validateCommentsFile(
  input: unknown,
  options: CommentsValidationOptions,
): FlowdocCommentsFile {
  rejectPrototypeKeys(input);
  if (!isObject(input)) {
    throw invalidComments('comments file must be a JSON object');
  }
  requireExactKeys(input, 'comments file', ['threads']);
  if (!Array.isArray(input.threads)) {
    throw invalidComments('threads must be an array');
  }
  if (input.threads.length > options.limits.maxCommentThreads) {
    throw invalidComments(
      `comments file contains ${input.threads.length} threads, exceeding the ` +
        `limit of ${options.limits.maxCommentThreads}`,
    );
  }
  const seenThreadIds = new Set<string>();
  return {
    threads: input.threads.map((thread, index) =>
      validateThread(thread, index, options, seenThreadIds),
    ),
  };
}

/**
 * Rewrites a validated comments file with new thread, reply, and image
 * asset ids. Reply ids are always regenerated through the injected
 * `generateId` (and checked against the id regex); thread ids are mapped
 * when a mapping exists and kept otherwise; image anchor asset ids must
 * have a mapping. The input file is never mutated.
 */
export function remapComments(
  file: FlowdocCommentsFile,
  maps: CommentRemapMaps,
): FlowdocCommentsFile {
  const seenThreadIds = new Set<string>();
  const threads = file.threads.map((thread) => {
    const id = maps.threadIds.get(thread.id) ?? thread.id;
    if (seenThreadIds.has(id)) {
      throw invalidComments(
        `comment id collision: '${id}' is used by more than one thread after remapping`,
      );
    }
    seenThreadIds.add(id);

    const seenReplyIds = new Set<string>();
    const replies = thread.replies.map((reply) => {
      const replyId = maps.generateId();
      if (typeof replyId !== 'string' || !ID_RE.test(replyId)) {
        throw invalidComments(
          `generated reply id ${describeValue(replyId)} for thread '${id}' is ` +
            `not a valid comment id matching ${ID_RE}`,
        );
      }
      if (seenReplyIds.has(replyId)) {
        throw invalidComments(
          `generated reply id '${replyId}' duplicates another reply in thread '${id}'`,
        );
      }
      seenReplyIds.add(replyId);
      return {
        ...reply,
        id: replyId,
        author: {...reply.author},
      };
    });

    return {
      ...thread,
      id,
      author: {...thread.author},
      anchor:
        thread.anchor.kind === 'image'
          ? remapImageAnchor(thread.anchor, maps.assetIds)
          : thread.anchor.kind === 'pdf'
            ? remapPdfAnchor(thread.anchor, maps)
            : {kind: 'text' as const},
      replies,
    };
  });
  return {threads};
}

function remapPdfAnchor(
  anchor: Extract<FlowdocCommentAnchor, {kind: 'pdf'}>,
  maps: CommentRemapMaps,
): FlowdocCommentAnchor {
  const assetId = maps.assetIds.get(anchor.assetId);
  const annotationId = maps.annotationIds?.get(anchor.annotationId);
  if (assetId === undefined || annotationId === undefined) {
    throw invalidComments(
      `PDF anchor '${anchor.annotationId}' has no complete asset/annotation remapping`,
    );
  }
  return {
    kind: 'pdf',
    assetId,
    annotationId,
    page: anchor.page,
  };
}

function remapImageAnchor(
  anchor: Extract<FlowdocCommentAnchor, {kind: 'image'}>,
  assetIds: Map<string, string>,
): FlowdocCommentAnchor {
  const replacement = assetIds.get(anchor.assetId);
  if (replacement === undefined) {
    throw invalidComments(
      `image anchor references asset '${anchor.assetId}' with no remapping; ` +
        `an archive may not point at an undeclared asset`,
    );
  }
  return {kind: 'image', assetId: replacement, x: anchor.x, y: anchor.y};
}
