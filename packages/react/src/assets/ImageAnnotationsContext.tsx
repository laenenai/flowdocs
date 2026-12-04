import {createContext, useContext, type JSX, type ReactNode} from 'react';
import type {CommentsConfig} from '../comments/types';
import {
  isImageThread,
  type CommentThread,
  type ImageCommentThread,
} from '../comments/types';

export type ImageAnnotationsValue = {
  /** Every thread in the document; image pins filter by asset id. */
  threads: CommentThread[];
  /** False for viewers or when comments are not configured. */
  canAnnotate: boolean;
  /** Thread currently hovered/opened in the comments panel. */
  activeThreadId: string | null;
  /** Open the panel with a pending image comment at normalized coordinates. */
  annotate: (assetId: string, x: number, y: number) => void;
  /** Open the comments panel and focus a thread. */
  openThread: (threadId: string) => void;
};

export const EMPTY_IMAGE_ANNOTATIONS: ImageAnnotationsValue = {
  threads: [],
  canAnnotate: false,
  activeThreadId: null,
  annotate: () => undefined,
  openThread: () => undefined,
};

const ImageAnnotationsContext = createContext<ImageAnnotationsValue | null>(
  null,
);

export type ImageAnnotationsProviderProps = {
  value: ImageAnnotationsValue;
  children: ReactNode;
};

/**
 * Makes the current comment threads and annotation actions available to image
 * decorator nodes. The provider is optional: a document rendered outside the
 * editor keeps the safe empty value and simply shows no pins.
 */
export function ImageAnnotationsProvider({
  value,
  children,
}: ImageAnnotationsProviderProps): JSX.Element {
  return (
    <ImageAnnotationsContext.Provider value={value}>
      {children}
    </ImageAnnotationsContext.Provider>
  );
}

/** Never throws, so image nodes stay renderable without a comments backend. */
export function useImageAnnotations(): ImageAnnotationsValue {
  return useContext(ImageAnnotationsContext) ?? EMPTY_IMAGE_ANNOTATIONS;
}

/**
 * Derives whether the current user may place image annotations. Comment writes
 * default on; a host disables them with `canComment: false` or by omitting the
 * comments config entirely.
 */
export function resolveCanAnnotate(
  comments: CommentsConfig | undefined,
): boolean {
  return comments !== undefined && (comments.canComment ?? true);
}

/** Image threads pinned to a particular asset. */
export function imageThreadsForAsset(
  threads: CommentThread[],
  assetId: string,
): ImageCommentThread[] {
  return threads.filter(
    (thread): thread is ImageCommentThread =>
      isImageThread(thread) &&
      thread.anchor.assetId === assetId &&
      Number.isFinite(thread.anchor.x) &&
      Number.isFinite(thread.anchor.y),
  );
}
