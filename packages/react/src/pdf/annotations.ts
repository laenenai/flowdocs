import type {PdfRect} from './types';

/** The kinds of marks a host can store for one PDF page. */
export type PdfAnnotationKind =
  | 'highlight'
  | 'underline'
  | 'strikeout'
  | 'pin'
  | 'rect'
  | 'ink';

/**
 * Geometry of one annotation in PDF user space points (see `PdfRect`); zoom
 * and rotation are applied at render time, never stored. Text marks carry
 * `quads` (one rectangle per covered line box), 'pin' and 'rect' use `rect`,
 * and 'ink' carries ordered stroke `points` with optional pen pressure.
 */
export type PdfAnnotationGeometry = {
  quads?: PdfRect[];
  rect?: PdfRect;
  points?: Array<{x: number; y: number; pressure?: number}>;
};

/**
 * One mark on one page of a PDF asset. `page` is the 0-based page index,
 * matching `PdfCommentAnchor.page`, so a comment thread can anchor to the
 * annotation. Callers supply everything except `id`, `createdAt`, and
 * `updatedAt`, which the adapter mints.
 */
export type PdfAnnotation = {
  id: string;
  assetId: string;
  /** 0-based page index into the document's pages. */
  page: number;
  kind: PdfAnnotationKind;
  geometry: PdfAnnotationGeometry;
  /** The covered text, when the mark was created from a selection. */
  quote: string;
  /** Host-defined rendering hints such as color; treated as opaque. */
  style: Record<string, unknown>;
  authorId: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * Host contract for persisting PDF annotations, deliberately separate from
 * `CommentsAdapter`: bare marks must not flow through the comments backend.
 * `list` returns copies in a stable order, `update` merges `patch` into the
 * stored annotation, and an optional `subscribe` lets viewers mirror local
 * and remote mutations without polling.
 */
export interface PdfAnnotationsAdapter {
  list(assetId: string, signal?: AbortSignal): Promise<PdfAnnotation[]>;
  create(
    input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>,
  ): Promise<PdfAnnotation>;
  update(id: string, patch: Partial<PdfAnnotation>): Promise<PdfAnnotation>;
  delete(id: string): Promise<void>;
  subscribe?(
    assetId: string,
    listener: (event: {annotationId: string; kind: string}) => void,
    signal?: AbortSignal,
  ): () => void;
}

type PdfAnnotationEvent = {annotationId: string; kind: string};

/** Every annotation kind `validatePdfAnnotation` accepts. */
const PDF_ANNOTATION_KINDS = [
  'highlight',
  'underline',
  'strikeout',
  'pin',
  'rect',
  'ink',
] as const satisfies readonly PdfAnnotationKind[];

const PDF_ANNOTATION_KIND_SET: ReadonlySet<string> = new Set<string>(
  PDF_ANNOTATION_KINDS,
);

function requireFinite(label: string, value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `Invalid PDF annotation: ${label} must be a finite number.`,
    );
  }
}

/**
 * Requires a JSON-style record — `null`, arrays, and primitives are all
 * hostile — and returns it as a record so further checks can read fields.
 */
function requirePlainObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `Invalid PDF annotation: ${label} must be a plain object.`,
    );
  }
  return value as Record<string, unknown>;
}

function requireFiniteRect(rect: unknown, label: string): void {
  const record = requirePlainObject(rect, label);
  requireFinite(`${label}.x`, record.x);
  requireFinite(`${label}.y`, record.y);
  requireFinite(`${label}.w`, record.w);
  requireFinite(`${label}.h`, record.h);
}

/**
 * Rejects annotations that could not have come from a real page or a real
 * client: the page index must be a non-negative (0-based) integer — page 0
 * is the first page — `kind` must be one of the declared kinds,
 * `assetId`/`authorId`/`quote` must be strings, `style` and `geometry` must
 * be plain objects, and every stored coordinate must be a finite number.
 * Geometry components treat `undefined` as absent while `null` marks a
 * hostile value, so `{quads: null}` is rejected rather than silently
 * normalized. Keeps hostile or truncated payloads failing loudly at the
 * adapter boundary instead of corrupting geometry downstream.
 * Deliberately small; never coupled to the server schema.
 */
export function validatePdfAnnotation(
  input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>,
): void {
  const page: unknown = input.page;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) {
    throw new Error(
      `Invalid PDF annotation: page must be a non-negative integer (0-based page index), got ${String(page)}.`,
    );
  }

  const kind: unknown = input.kind;
  if (typeof kind !== 'string' || !PDF_ANNOTATION_KIND_SET.has(kind)) {
    throw new Error(
      `Invalid PDF annotation: kind must be one of ${PDF_ANNOTATION_KINDS.join(', ')}; got ${String(kind)}.`,
    );
  }

  const assetId: unknown = input.assetId;
  if (typeof assetId !== 'string') {
    throw new Error(
      `Invalid PDF annotation: assetId must be a string, got ${String(assetId)}.`,
    );
  }
  const authorId: unknown = input.authorId;
  if (typeof authorId !== 'string') {
    throw new Error(
      `Invalid PDF annotation: authorId must be a string, got ${String(authorId)}.`,
    );
  }
  const quote: unknown = input.quote;
  if (typeof quote !== 'string') {
    throw new Error(
      `Invalid PDF annotation: quote must be a string, got ${String(quote)}.`,
    );
  }

  requirePlainObject(input.style, 'style');

  const geometry = requirePlainObject(input.geometry, 'geometry');
  const quads: unknown = geometry.quads;
  if (quads !== undefined) {
    if (!Array.isArray(quads)) {
      throw new Error(
        'Invalid PDF annotation: geometry.quads must be an array.',
      );
    }
    quads.forEach((quad, index) => {
      requireFiniteRect(quad, `geometry.quads[${index}]`);
    });
  }
  const rect: unknown = geometry.rect;
  if (rect !== undefined) {
    requireFiniteRect(rect, 'geometry.rect');
  }
  const points: unknown = geometry.points;
  if (points !== undefined) {
    if (!Array.isArray(points)) {
      throw new Error(
        'Invalid PDF annotation: geometry.points must be an array.',
      );
    }
    points.forEach((point, index) => {
      const record = requirePlainObject(point, `geometry.points[${index}]`);
      const label = `geometry.points[${index}]`;
      requireFinite(`${label}.x`, record.x);
      requireFinite(`${label}.y`, record.y);
      const pressure: unknown = record.pressure;
      if (pressure !== undefined) {
        requireFinite(`${label}.pressure`, pressure);
      }
    });
  }
}

// Both `validatePdfAnnotation` and this copier treat `undefined` as absent;
// `null` and other hostile component values are rejected before any copy
// happens, so only valid-or-absent geometry ever reaches here.
function copyGeometry(geometry: PdfAnnotationGeometry): PdfAnnotationGeometry {
  const copy: PdfAnnotationGeometry = {};
  if (geometry.quads !== undefined) {
    copy.quads = geometry.quads.map((quad) => ({...quad}));
  }
  if (geometry.rect !== undefined) {
    copy.rect = {...geometry.rect};
  }
  if (geometry.points !== undefined) {
    copy.points = geometry.points.map((point) => ({...point}));
  }
  return copy;
}

// Geometry is copied deeply; the opaque `style` record is copied shallowly
// so callers mutating a returned or passed annotation cannot reach the
// store's objects.
function copyAnnotation(annotation: PdfAnnotation): PdfAnnotation {
  return {
    ...annotation,
    style: {...annotation.style},
    geometry: copyGeometry(annotation.geometry),
  };
}

/**
 * An in-memory `PdfAnnotationsAdapter` for demos, tests, and hosts without
 * an annotation backend. Annotations live only for the adapter's lifetime;
 * reads return copies so callers cannot mutate the store, every mutation
 * validates the same way a server adapter should, and optional seed
 * annotations support read-only rendering of existing marks.
 */
export function memoryPdfAnnotations(
  initial: readonly PdfAnnotation[] = [],
): PdfAnnotationsAdapter {
  const annotations = new Map<string, PdfAnnotation>();
  for (const annotation of initial) {
    validatePdfAnnotation(annotation);
    annotations.set(annotation.id, copyAnnotation(annotation));
  }

  const subscribers = new Map<string, Set<(event: PdfAnnotationEvent) => void>>();
  let counter = 0;

  function mintId(): string {
    counter += 1;
    let id = `pdf-ann-${counter}`;
    while (annotations.has(id)) {
      counter += 1;
      id = `pdf-ann-${counter}`;
    }
    return id;
  }

  function notify(assetId: string, event: PdfAnnotationEvent): void {
    for (const listener of subscribers.get(assetId) ?? []) {
      listener(event);
    }
  }

  return {
    async list(assetId: string): Promise<PdfAnnotation[]> {
      return [...annotations.values()]
        .filter((annotation) => annotation.assetId === assetId)
        .map(copyAnnotation);
    },

    async create(
      input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>,
    ): Promise<PdfAnnotation> {
      validatePdfAnnotation(input);
      const now = new Date().toISOString();
      const annotation = copyAnnotation({
        ...input,
        id: mintId(),
        createdAt: now,
        updatedAt: now,
      });
      annotations.set(annotation.id, annotation);
      notify(annotation.assetId, {annotationId: annotation.id, kind: 'create'});
      return copyAnnotation(annotation);
    },

    async update(
      id: string,
      patch: Partial<PdfAnnotation>,
    ): Promise<PdfAnnotation> {
      const stored = annotations.get(id);
      if (stored === undefined) {
        throw new Error(`No PDF annotation with id ${id}.`);
      }
      const previousAssetId = stored.assetId;
      const merged: PdfAnnotation = {...stored, ...patch, id};
      validatePdfAnnotation(merged);
      const next = copyAnnotation({
        ...merged,
        updatedAt: new Date().toISOString(),
      });
      annotations.set(id, next);
      if (next.assetId !== previousAssetId) {
        notify(previousAssetId, {annotationId: id, kind: 'update'});
      }
      notify(next.assetId, {annotationId: id, kind: 'update'});
      return copyAnnotation(next);
    },

    async delete(id: string): Promise<void> {
      const stored = annotations.get(id);
      if (stored === undefined) {
        return;
      }
      annotations.delete(id);
      notify(stored.assetId, {annotationId: id, kind: 'delete'});
    },

    subscribe(
      assetId: string,
      listener: (event: PdfAnnotationEvent) => void,
      signal?: AbortSignal,
    ): () => void {
      // An already-aborted signal must never register the listener; the
      // 'abort' event has already fired and would never fire again.
      if (signal?.aborted) {
        return () => {};
      }
      let listeners = subscribers.get(assetId);
      if (listeners === undefined) {
        listeners = new Set();
        subscribers.set(assetId, listeners);
      }
      listeners.add(listener);
      const unsubscribe = () => {
        listeners.delete(listener);
      };
      signal?.addEventListener('abort', unsubscribe, {once: true});
      return unsubscribe;
    },
  };
}
