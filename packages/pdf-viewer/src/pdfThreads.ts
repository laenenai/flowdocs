import type {PdfAnnotation} from './annotations';
import type {PdfCommentThread, PdfRect} from './types';

/** A full thread record whose anchor may be any FlowDoc anchor kind. */
export type PdfThreadLike = Omit<PdfCommentThread, 'anchor'> & {
  anchor: {
    kind: string;
    assetId?: string;
    annotationId?: string;
    page?: number;
  };
};

/** Only PDF anchors for the open asset may enter the viewer's thread layer. */
export function pdfThreadsForAsset<T extends PdfThreadLike>(
  threads: readonly T[],
  assetId: string,
): PdfCommentThread[] {
  return threads.filter(
    (thread): thread is T & PdfCommentThread =>
      thread.anchor.kind === 'pdf' &&
      thread.anchor.assetId === assetId &&
      typeof thread.anchor.annotationId === 'string' &&
      typeof thread.anchor.page === 'number',
  );
}

export function pdfThreadsForAnnotation(
  threads: readonly PdfCommentThread[],
  annotationId: string,
  page: number,
): PdfCommentThread[] {
  return threads.filter(
    (thread) =>
      thread.anchor.annotationId === annotationId && thread.anchor.page === page,
  );
}

/** A thread badge uses the pin rect or the first text quad as its anchor. */
export function pdfThreadAnchorRect(annotation: PdfAnnotation): PdfRect | null {
  return annotation.geometry.rect ?? annotation.geometry.quads?.[0] ?? null;
}

/** The root comment and its replies are unresolved until the thread is resolved. */
export function unresolvedPdfThreadCount(thread: PdfCommentThread): number {
  return thread.resolved ? 0 : thread.replies.length + 1;
}
