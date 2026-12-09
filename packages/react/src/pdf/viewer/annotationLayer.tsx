import {useMemo, type CSSProperties, type JSX} from 'react';
import type {PdfAnnotation} from '../annotations';
import type {PdfPageInfo, PdfRect} from '../types';
import {pdfRectToViewport, type PdfViewport} from './selection';

export type PdfAnnotationOperation = 'list' | 'create' | 'delete';

/** Adapter failure routed through PdfViewer.onError without breaking rendering. */
export class PdfAnnotationViewerError extends Error {
  readonly operation: PdfAnnotationOperation;

  constructor(operation: PdfAnnotationOperation, cause: unknown) {
    super(`Could not ${operation} the PDF annotation.`, {cause});
    this.name = 'PdfAnnotationViewerError';
    this.operation = operation;
  }
}

export type PdfAnnotationLayerProps = {
  annotations: readonly PdfAnnotation[];
  pageIndex: number;
  viewport: PdfViewport & PdfPageInfo;
  activeId: string | null;
  onSelect: (id: string) => void;
};

const LAYER_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  zIndex: 2,
  pointerEvents: 'none',
};

const HIDDEN_QUOTE_STYLE: CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
};

function quadStyle(
  quad: PdfRect,
  kind: PdfAnnotation['kind'],
  viewport: PdfViewport & PdfPageInfo,
  active: boolean,
): CSSProperties {
  const rect = pdfRectToViewport(quad, viewport, viewport);
  const thickness = Math.max(1, 2 * viewport.scale);
  const underline = kind === 'underline';
  const strikeout = kind === 'strikeout';
  return {
    position: 'absolute',
    left: rect.left,
    top: underline
      ? rect.top + rect.height - thickness
      : strikeout
        ? rect.top + (rect.height - thickness) / 2
        : rect.top,
    width: rect.width,
    height: underline || strikeout ? thickness : rect.height,
    background: strikeout
      ? 'rgba(239, 83, 80, 0.9)'
      : underline
        ? 'rgba(25, 118, 210, 0.9)'
        : 'rgba(255, 213, 79, 0.5)',
    outline: active ? '2px solid rgba(25, 118, 210, 0.9)' : undefined,
    pointerEvents: 'none',
  };
}

function pinStyle(
  rect: PdfRect,
  viewport: PdfViewport & PdfPageInfo,
): CSSProperties {
  const displayed = pdfRectToViewport(rect, viewport, viewport);
  const size = 16 * viewport.scale;
  return {
    position: 'absolute',
    left: displayed.left + displayed.width / 2 - size / 2,
    top: displayed.top + displayed.height / 2 - size / 2,
    width: size,
    height: size,
    padding: 0,
    border: 0,
    borderRadius: '50%',
    background: 'rgba(25, 118, 210, 0.9)',
    color: 'white',
    pointerEvents: 'auto',
  };
}

/** Read-only page marks; all camera transforms are inherited from the world. */
export function PdfAnnotationLayer({
  annotations,
  pageIndex,
  viewport,
  activeId,
  onSelect,
}: PdfAnnotationLayerProps): JSX.Element {
  const perPage = useMemo(() => {
    const index = new Map<number, PdfAnnotation[]>();
    for (const annotation of annotations) {
      const page = index.get(annotation.page) ?? [];
      page.push(annotation);
      index.set(annotation.page, page);
    }
    return index;
  }, [annotations]);

  return (
    <div className="lce-pdf-annotation-layer" style={LAYER_STYLE}>
      {(perPage.get(pageIndex) ?? []).flatMap((annotation) => {
        const active = annotation.id === activeId;
        if (annotation.kind === 'pin' && annotation.geometry.rect !== undefined) {
          return (
            <button
              aria-label="Select pin annotation"
              data-active={String(active)}
              data-annotation-id={annotation.id}
              data-kind={annotation.kind}
              data-pdf-annotation=""
              data-pdf-annotation-pin=""
              key={annotation.id}
              onClick={() => onSelect(annotation.id)}
              style={{
                ...pinStyle(annotation.geometry.rect, viewport),
                outline: active ? '2px solid rgba(255, 152, 0, 0.9)' : undefined,
              }}
              type="button"
            >
              <span aria-hidden="true">●</span>
              <span style={HIDDEN_QUOTE_STYLE}>{annotation.quote}</span>
            </button>
          );
        }
        if (
          annotation.kind !== 'highlight' &&
          annotation.kind !== 'underline' &&
          annotation.kind !== 'strikeout'
        ) {
          return [];
        }
        return (annotation.geometry.quads ?? []).map((quad, index) => (
          <div
            aria-hidden="true"
            data-active={String(active)}
            data-annotation-id={annotation.id}
            data-kind={annotation.kind}
            data-pdf-annotation=""
            data-pdf-annotation-quad=""
            key={`${annotation.id}:${index}`}
            style={quadStyle(quad, annotation.kind, viewport, active)}
          />
        ));
      })}
    </div>
  );
}
