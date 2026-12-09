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

function requireFinite(label: string, value: unknown): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(
      `Invalid PDF annotation: ${label} must be a finite number.`,
    );
  }
}

function requireFiniteRect(rect: PdfRect | undefined, label: string): void {
  requireFinite(`${label}.x`, rect?.x);
  requireFinite(`${label}.y`, rect?.y);
  requireFinite(`${label}.w`, rect?.w);
  requireFinite(`${label}.h`, rect?.h);
}

/**
 * Rejects annotations that could not have come from a real page: the page
 * index must be a non-negative (0-based) integer — page 0 is the first
 * page — and every stored coordinate must be a finite number, so hostile
 * or truncated payloads fail loudly at the adapter boundary instead of
 * corrupting geometry downstream. Deliberately small; never coupled to the
 * server schema.
 */
export function validatePdfAnnotation(
  input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>,
): void {
  const {page, geometry} = input;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 0) {
    throw new Error(
      `Invalid PDF annotation: page must be a non-negative integer (0-based page index), got ${String(page)}.`,
    );
  }
  if (geometry == null || typeof geometry !== 'object') {
    throw new Error('Invalid PDF annotation: geometry must be an object.');
  }
  if (geometry.quads != null) {
    if (!Array.isArray(geometry.quads)) {
      throw new Error(
        'Invalid PDF annotation: geometry.quads must be an array.',
      );
    }
    geometry.quads.forEach((quad, index) => {
      requireFiniteRect(quad, `geometry.quads[${index}]`);
    });
  }
  if (geometry.rect != null) {
    requireFiniteRect(geometry.rect, 'geometry.rect');
  }
  if (geometry.points != null) {
    if (!Array.isArray(geometry.points)) {
      throw new Error(
        'Invalid PDF annotation: geometry.points must be an array.',
      );
    }
    geometry.points.forEach((point, index) => {
      const label = `geometry.points[${index}]`;
      requireFinite(`${label}.x`, point?.x);
      requireFinite(`${label}.y`, point?.y);
      if (point?.pressure !== undefined) {
        requireFinite(`${label}.pressure`, point.pressure);
      }
    });
  }
}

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

function copyAnnotation(annotation: PdfAnnotation): PdfAnnotation {
  return {
    ...annotation,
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
      const annotation: PdfAnnotation = {
        ...input,
        geometry: copyGeometry(input.geometry),
        id: mintId(),
        createdAt: now,
        updatedAt: now,
      };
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
      merged.updatedAt = new Date().toISOString();
      annotations.set(id, merged);
      if (merged.assetId !== previousAssetId) {
        notify(previousAssetId, {annotationId: id, kind: 'update'});
      }
      notify(merged.assetId, {annotationId: id, kind: 'update'});
      return copyAnnotation(merged);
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
