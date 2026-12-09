import {HttpError} from './types.js';

export type PdfAnnotationKind =
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'pin'
  | 'rect'
  | 'ink';

export type PdfRect = {x: number; y: number; w: number; h: number};

export type PdfAnnotationGeometry = {
  quads?: PdfRect[];
  rect?: PdfRect;
  points?: Array<{x: number; y: number}>;
};

export type PdfAnnotation = {
  id: string;
  assetId: string;
  page: number;
  kind: PdfAnnotationKind;
  geometry: PdfAnnotationGeometry;
  quote: string;
  style: Record<string, unknown>;
  authorId: string;
  createdAt: string;
  updatedAt: string;
};

export type PdfAnnotationInput = Pick<
  PdfAnnotation,
  'page' | 'kind' | 'geometry' | 'quote' | 'style'
>;

export const PDF_ANNOTATION_QUAD_LIMIT = 256;
export const PDF_ANNOTATION_QUOTE_MAX_BYTES = 8 * 1024;

const KINDS: ReadonlySet<string> = new Set([
  'highlight',
  'underline',
  'strikeout',
  'pin',
  'rect',
  'ink',
]);
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Match the archive durability rules, including allowed tabs and newlines.
const NUL_C1_RE = /[\u0000\u0080-\u009f]/u;
const BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000d\u000e-\u001f]/u;

function invalid(message: string): never {
  throw new HttpError(400, message, 'PdfAnnotationInvalid');
}

function tooLarge(message: string): never {
  throw new HttpError(413, message, 'PdfAnnotationPayloadTooLarge');
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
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
        invalid(`prototype-related key '${key}' is not allowed`);
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(`${label} must be a finite number`);
  }
  return value;
}

function readRect(value: unknown, label: string): PdfRect {
  if (!plainObject(value)) invalid(`${label} must be a plain object`);
  return {
    x: finiteNumber(value.x, `${label}.x`),
    y: finiteNumber(value.y, `${label}.y`),
    w: finiteNumber(value.w, `${label}.w`),
    h: finiteNumber(value.h, `${label}.h`),
  };
}

function readGeometry(value: unknown): PdfAnnotationGeometry {
  if (!plainObject(value)) invalid('geometry must be a plain object');
  const geometry: PdfAnnotationGeometry = {};
  if (value.quads !== undefined) {
    if (!Array.isArray(value.quads)) invalid('geometry.quads must be an array');
    if (value.quads.length > PDF_ANNOTATION_QUAD_LIMIT) {
      tooLarge(`geometry.quads must contain at most ${PDF_ANNOTATION_QUAD_LIMIT} quads`);
    }
    geometry.quads = value.quads.map((quad, index) =>
      readRect(quad, `geometry.quads[${index}]`),
    );
  }
  if (value.rect !== undefined) {
    geometry.rect = readRect(value.rect, 'geometry.rect');
  }
  if (value.points !== undefined) {
    if (!Array.isArray(value.points)) invalid('geometry.points must be an array');
    geometry.points = value.points.map((point, index) => {
      const label = `geometry.points[${index}]`;
      if (!plainObject(point)) invalid(`${label} must be a plain object`);
      return {
        x: finiteNumber(point.x, `${label}.x`),
        y: finiteNumber(point.y, `${label}.y`),
      };
    });
  }
  return geometry;
}

function readPage(value: unknown, pageCount: number | null): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 2_147_483_647
  ) {
    invalid('page must be a non-negative integer');
  }
  if (pageCount === null || value >= pageCount) {
    throw new HttpError(
      400,
      'page must identify a page in the PDF asset',
      'PdfAnnotationPageOutOfRange',
    );
  }
  return value;
}

function readQuote(value: unknown): string {
  if (typeof value !== 'string') invalid('quote must be a string');
  if (Buffer.byteLength(value, 'utf8') > PDF_ANNOTATION_QUOTE_MAX_BYTES) {
    tooLarge('quote must be at most 8 KiB of UTF-8');
  }
  if (NUL_C1_RE.test(value) || BODY_CONTROL_RE.test(value)) {
    invalid('quote contains control characters');
  }
  return value;
}

function readStyle(value: unknown): Record<string, unknown> {
  if (!plainObject(value)) invalid('style must be a plain object');
  rejectPrototypeKeys(value);
  return value;
}

/** Validate and copy only the persisted annotation fields; actor/id are route-owned. */
export function readPdfAnnotationCreate(
  body: unknown,
  pageCount: number | null,
): PdfAnnotationInput {
  if (!plainObject(body)) invalid('annotation body must be a plain object');
  if (typeof body.kind !== 'string' || !KINDS.has(body.kind)) {
    invalid('kind must be one of highlight, underline, strikeout, pin, rect, ink');
  }
  return {
    page: readPage(body.page, pageCount),
    kind: body.kind as PdfAnnotationKind,
    geometry: readGeometry(body.geometry),
    quote: readQuote(body.quote),
    style: readStyle(body.style),
  };
}

/** Merge a patch onto a live row, then apply exactly the create validation. */
export function readPdfAnnotationUpdate(
  body: unknown,
  existing: PdfAnnotation,
  pageCount: number | null,
): PdfAnnotationInput {
  if (!plainObject(body)) invalid('annotation body must be a plain object');
  return readPdfAnnotationCreate(
    {
      page: body.page === undefined ? existing.page : body.page,
      kind: body.kind === undefined ? existing.kind : body.kind,
      geometry: body.geometry === undefined ? existing.geometry : body.geometry,
      quote: body.quote === undefined ? existing.quote : body.quote,
      style: body.style === undefined ? existing.style : body.style,
    },
    pageCount,
  );
}
