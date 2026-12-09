import type {AssetMimeType} from '../assets-types.js';
import {
  PDF_ANNOTATION_QUAD_LIMIT,
  PDF_ANNOTATION_QUOTE_MAX_BYTES,
  type PdfAnnotation,
  type PdfAnnotationGeometry,
  type PdfAnnotationKind,
  type PdfRect,
} from '../pdf-annotations.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import type {FlowdocAnnotationsFile} from './types.js';

export type AnnotationAsset = {
  mimeType: AssetMimeType;
  pageCount?: number | null;
};

export type AnnotationsValidationOptions = {
  assets: ReadonlyMap<string, AnnotationAsset>;
  limits: FlowdocLimits;
};

export type AnnotationRemapMaps = {
  assetIds: ReadonlyMap<string, string>;
  annotationIds: ReadonlyMap<string, string>;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const KINDS: ReadonlySet<string> = new Set([
  'highlight',
  'underline',
  'strikeout',
  'pin',
  'rect',
  'ink',
]);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NUL_C1_RE = /[\u0000\u0080-\u009f]/u;
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f]/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const MAX_AUTHOR_ID_CHARS = 200;
const ANNOTATION_KEYS = [
  'id',
  'assetId',
  'page',
  'kind',
  'geometry',
  'quote',
  'style',
  'authorId',
  'createdAt',
  'updatedAt',
] as const;

function invalidAnnotations(message: string): FlowdocError {
  return new FlowdocError(
    422,
    'InvalidAnnotations',
    `Invalid annotations file: ${message}`,
  );
}

export function assertContentProfileAnnotationsAbsent(
  file: FlowdocAnnotationsFile | null | undefined,
): void {
  if ((file?.annotations.length ?? 0) > 0) {
    throw new FlowdocError(
      422,
      'InvalidAnnotations',
      'the content profile cannot include annotations',
    );
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectPrototypeKeys(root: unknown): void {
  const pending: unknown[] = [root];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || visited.has(value)) continue;
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw invalidAnnotations(`prototype-related key '${key}' is not allowed`);
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
}

function requireExactKeys(
  record: Record<string, unknown>,
  field: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw invalidAnnotations(`${field} is missing required key '${key}'`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw invalidAnnotations(`${field} contains unknown key '${key}'`);
    }
  }
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalidAnnotations(`${field} must be a UUID`);
  }
  return value;
}

function requireAnnotationId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw invalidAnnotations(`${field} must be an annotation id matching ${ID_RE}`);
  }
  return value;
}

function requireTimestamp(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    CONTROL_CHAR_RE.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw invalidAnnotations(`${field} must be a timestamp accepted by Date.parse`);
  }
  return value;
}

function requireAuthorId(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidAnnotations('authorId must be a string');
  }
  if (value.length > MAX_AUTHOR_ID_CHARS) {
    throw invalidAnnotations(`authorId exceeds ${MAX_AUTHOR_ID_CHARS} characters`);
  }
  if (NUL_C1_RE.test(value)) {
    throw invalidAnnotations('authorId contains control characters');
  }
  return value;
}

function requireQuote(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidAnnotations('quote must be a string');
  }
  if (Buffer.byteLength(value, 'utf8') > PDF_ANNOTATION_QUOTE_MAX_BYTES) {
    throw invalidAnnotations('quote exceeds 8192 bytes of UTF-8');
  }
  if (NUL_C1_RE.test(value) || BODY_CONTROL_RE.test(value)) {
    throw invalidAnnotations('quote contains control characters');
  }
  return value;
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidAnnotations(`${field} must be a finite number`);
  }
  return value;
}

function validateRect(value: unknown, field: string): PdfRect {
  if (!isObject(value)) throw invalidAnnotations(`${field} must be an object`);
  requireExactKeys(value, field, ['x', 'y', 'w', 'h']);
  return {
    x: requireFiniteNumber(value.x, `${field}.x`),
    y: requireFiniteNumber(value.y, `${field}.y`),
    w: requireFiniteNumber(value.w, `${field}.w`),
    h: requireFiniteNumber(value.h, `${field}.h`),
  };
}

function validateGeometry(value: unknown, field: string): PdfAnnotationGeometry {
  if (!isObject(value)) throw invalidAnnotations(`${field} must be an object`);
  requireExactKeys(value, field, [], ['quads', 'rect', 'points']);
  const geometry: PdfAnnotationGeometry = {};
  if (Object.hasOwn(value, 'quads')) {
    if (!Array.isArray(value.quads)) {
      throw invalidAnnotations(`${field}.quads must be an array`);
    }
    if (value.quads.length > PDF_ANNOTATION_QUAD_LIMIT) {
      throw invalidAnnotations(
        `${field}.quads contains ${value.quads.length} quads, exceeding the limit of ${PDF_ANNOTATION_QUAD_LIMIT}`,
      );
    }
    geometry.quads = value.quads.map((quad, index) =>
      validateRect(quad, `${field}.quads[${index}]`),
    );
  }
  if (Object.hasOwn(value, 'rect')) {
    geometry.rect = validateRect(value.rect, `${field}.rect`);
  }
  if (Object.hasOwn(value, 'points')) {
    if (!Array.isArray(value.points)) {
      throw invalidAnnotations(`${field}.points must be an array`);
    }
    geometry.points = value.points.map((point, index) => {
      const pointField = `${field}.points[${index}]`;
      if (!isObject(point)) throw invalidAnnotations(`${pointField} must be an object`);
      requireExactKeys(point, pointField, ['x', 'y']);
      return {
        x: requireFiniteNumber(point.x, `${pointField}.x`),
        y: requireFiniteNumber(point.y, `${pointField}.y`),
      };
    });
  }
  return geometry;
}

function validateStyle(value: unknown, field: string): Record<string, unknown> {
  if (!isObject(value)) throw invalidAnnotations(`${field} must be an object`);
  // Archive style is opaque by design, but it must still be durable JSON.
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const entry = pending.pop();
    if (typeof entry === 'number' && !Number.isFinite(entry)) {
      throw invalidAnnotations(`${field} must contain only finite numbers`);
    }
    if (
      entry === null ||
      typeof entry === 'string' ||
      typeof entry === 'boolean' ||
      typeof entry === 'number'
    ) {
      continue;
    }
    if (Array.isArray(entry)) {
      pending.push(...entry);
      continue;
    }
    if (!isObject(entry)) {
      throw invalidAnnotations(`${field} must contain only JSON values`);
    }
    pending.push(...Object.values(entry));
  }
  return structuredClone(value);
}

function validateAnnotation(
  value: unknown,
  index: number,
  options: AnnotationsValidationOptions,
  seenIds: Set<string>,
): PdfAnnotation {
  const field = `annotations[${index}]`;
  if (!isObject(value)) throw invalidAnnotations(`${field} must be an object`);
  requireExactKeys(value, field, ANNOTATION_KEYS);
  const id = requireAnnotationId(value.id, `${field}.id`);
  if (seenIds.has(id)) throw invalidAnnotations(`duplicate annotation id '${id}'`);
  seenIds.add(id);
  const assetId = requireUuid(value.assetId, `${field}.assetId`);
  const asset = options.assets.get(assetId);
  if (asset === undefined) {
    throw invalidAnnotations(`${field} references missing asset '${assetId}'`);
  }
  if (asset.mimeType !== 'application/pdf') {
    throw invalidAnnotations(`${field} references non-PDF asset '${assetId}'`);
  }
  if (
    typeof value.page !== 'number' ||
    !Number.isInteger(value.page) ||
    value.page < 0 ||
    value.page > 2_147_483_647
  ) {
    throw invalidAnnotations(`${field}.page must be a non-negative integer`);
  }
  if (
    typeof asset.pageCount !== 'number' ||
    !Number.isInteger(asset.pageCount) ||
    asset.pageCount <= 0 ||
    value.page >= asset.pageCount
  ) {
    throw invalidAnnotations(
      `${field}.page ${value.page} is beyond the page count of asset '${assetId}'`,
    );
  }
  if (typeof value.kind !== 'string' || !KINDS.has(value.kind)) {
    throw invalidAnnotations(`${field}.kind is not a supported annotation kind`);
  }
  return {
    id,
    assetId,
    page: value.page,
    kind: value.kind as PdfAnnotationKind,
    geometry: validateGeometry(value.geometry, `${field}.geometry`),
    quote: requireQuote(value.quote),
    style: validateStyle(value.style, `${field}.style`),
    authorId: requireAuthorId(value.authorId),
    createdAt: requireTimestamp(value.createdAt, `${field}.createdAt`),
    updatedAt: requireTimestamp(value.updatedAt, `${field}.updatedAt`),
  };
}

export function validateAnnotationsFile(
  input: unknown,
  options: AnnotationsValidationOptions,
): FlowdocAnnotationsFile {
  rejectPrototypeKeys(input);
  if (!isObject(input)) {
    throw invalidAnnotations('annotations file must be a JSON object');
  }
  requireExactKeys(input, 'annotations file', ['version', 'annotations']);
  if (input.version !== 1) {
    throw invalidAnnotations('version must be 1');
  }
  if (!Array.isArray(input.annotations)) {
    throw invalidAnnotations('annotations must be an array');
  }
  if (input.annotations.length > options.limits.maxCommentThreads) {
    throw invalidAnnotations(
      `annotations file contains ${input.annotations.length} annotations, exceeding the limit of ${options.limits.maxCommentThreads}`,
    );
  }
  const seenIds = new Set<string>();
  return {
    version: 1,
    annotations: input.annotations.map((annotation, index) =>
      validateAnnotation(annotation, index, options, seenIds),
    ),
  };
}

export function annotationLookup(
  file: FlowdocAnnotationsFile | null,
): ReadonlyMap<string, Pick<PdfAnnotation, 'assetId' | 'page'>> {
  return new Map(
    (file?.annotations ?? []).map((annotation) => [
      annotation.id,
      {assetId: annotation.assetId, page: annotation.page},
    ]),
  );
}

export function remapAnnotations(
  file: FlowdocAnnotationsFile,
  maps: AnnotationRemapMaps,
): FlowdocAnnotationsFile {
  return {
    version: 1,
    annotations: file.annotations.map((annotation) => {
      const assetId = maps.assetIds.get(annotation.assetId);
      if (assetId === undefined) {
        throw invalidAnnotations(
          `annotation '${annotation.id}' references asset '${annotation.assetId}' with no remapping`,
        );
      }
      const id = maps.annotationIds.get(annotation.id);
      if (id === undefined || !ID_RE.test(id)) {
        throw invalidAnnotations(
          `annotation '${annotation.id}' has no valid remapped annotation id`,
        );
      }
      return {
        ...annotation,
        id,
        assetId,
        geometry: structuredClone(annotation.geometry),
        style: structuredClone(annotation.style),
      };
    }),
  };
}
