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

/** A stable, per-page display number for a thread. */
export type PdfThreadNumber = {
  /** Zero-based page index, matching the thread anchor. */
  page: number;
  /** One-based position within the page, by thread creation time. */
  number: number;
};

/**
 * Numbers threads per page in creation order. Numbers identify the thread, so
 * replies never change them and resolved threads keep theirs. The id tie-break
 * keeps the order deterministic when the server returns equal timestamps.
 */
export function pdfThreadNumbers(
  threads: readonly PdfCommentThread[],
): Map<string, PdfThreadNumber> {
  const byPage = new Map<number, PdfCommentThread[]>();
  for (const thread of threads) {
    const page = thread.anchor.page;
    const pageThreads = byPage.get(page);
    if (pageThreads === undefined) byPage.set(page, [thread]);
    else pageThreads.push(thread);
  }

  const numbers = new Map<string, PdfThreadNumber>();
  for (const [page, pageThreads] of byPage) {
    const ordered = [...pageThreads].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    );
    ordered.forEach((thread, index) => {
      numbers.set(thread.id, {page, number: index + 1});
    });
  }
  return numbers;
}
