import type {PdfAnnotationsAdapter} from './annotations';
import type {PdfRenderer} from './renderer';

/**
 * Axis-aligned rectangle in PDF user space points: 1/72 inch, origin at the
 * page's bottom-left, y pointing up. Zoom and rotation are never baked into
 * stored geometry; viewers derive screen positions at render time.
 */
export type PdfRect = {x: number; y: number; w: number; h: number};

/**
 * Geometry of one page, in PDF points. `rotation` is the page's /Rotate
 * value in degrees (0, 90, 180, or 270).
 */
export type PdfPageInfo = {
  widthPt: number;
  heightPt: number;
  rotation: number;
  mediaBox: PdfRect;
  cropBox: PdfRect;
  userUnit: number;
};

/**
 * One extracted character with its glyph box in PDF user space points, in
 * reading order. `dir` is the writing direction in degrees (0 is
 * left-to-right).
 */
export type PdfTextChar = {
  unicode: number;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  dir: number;
};

/** Selected PDFium character range on a zero-based page; end is exclusive. */
export type PdfTextSelection = {
  page: number;
  start: number;
  end: number;
};

/**
 * Geometry parsed once when the PDF asset was uploaded. These are layout
 * hints only; an open document handle is always the source of truth.
 */
export type PdfAssetMetadata = {
  pageCount: number;
  mediaBox: PdfRect;
  cropBox: PdfRect;
  rotation: number;
  userUnit: number;
};

/**
 * Anchor of a comment thread attached to a PDF annotation. `page` is the
 * 0-based page index, matching the annotation's page.
 */
export type PdfCommentAnchor = {
  kind: 'pdf';
  assetId: string;
  annotationId: string;
  page: number;
};

export type PdfCommentAuthor = {
  id: string;
  name: string;
  color?: string;
};

export type PdfCommentReply = {
  id: string;
  threadId: string;
  body: string;
  author: PdfCommentAuthor;
  createdAt: string;
};

/** A comment thread narrowed to a PDF anchor. */
export type PdfCommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: PdfCommentAuthor;
  anchor: PdfCommentAnchor;
  blockId?: string | null;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: PdfCommentReply[];
};

/** The document a viewer should display; references only, never bytes. */
export type PdfViewerSource = {
  assetId: string;
  title: string;
  /** Upload-time page count hint; the opened handle is authoritative. */
  pageCount: number | null;
  /** Optional upload-time geometry hints. */
  metadata?: PdfAssetMetadata | null;
};

/** Machine-readable reason the viewer could not display a document. */
export type PdfViewerErrorCode = 'no-renderer' | 'load' | 'open';

/**
 * Error the viewer reports through `onError` and shows in its error state.
 * `code` lets hosts tell a missing renderer ('no-renderer'), byte delivery
 * failures ('load'), and document open failures ('open') apart without
 * matching message strings. The underlying cause, when there is one, is on
 * the standard `cause` property.
 */
export class PdfViewerError extends Error {
  readonly code: PdfViewerErrorCode;

  constructor(
    code: PdfViewerErrorCode,
    message: string,
    options?: {cause?: unknown},
  ) {
    super(message, options);
    this.name = 'PdfViewerError';
    this.code = code;
  }
}

export type PdfCreateThreadInput = {
  annotationId: string;
  assetId: string;
  page: number;
  quote: string;
  /**
   * Author-written comment text. Omitted when the host derives the body from
   * the quote (text marks); a bare pin asks the reader for it in the panel.
   */
  body?: string;
};

export type PdfViewerProps = {
  /** Which document to display. */
  source: PdfViewerSource;
  /**
   * Fetches the document bytes (decrypted by the host). The viewer aborts
   * the signal on unmount. Keep the callback stable (module scope or
   * `useCallback`) so changing its identity does not reload the document.
   */
  loadBytes: (signal: AbortSignal) => Promise<ArrayBuffer | Blob>;
  /**
   * Engine used to open the document. Injected so hosts control when — and
   * whether — a WASM engine is downloaded; the viewer never imports one.
   * Without a renderer the viewer shows a typed error instead.
   */
  renderer?: PdfRenderer;
  /**
   * Comment threads attached to this source's PDF annotations. The viewer
   * filters them by asset and renders their pins and badges.
   */
  threads?: PdfCommentThread[];
  /** Creates a thread after its annotation has been persisted. */
  onCreateThread?: (
    input: PdfCreateThreadInput,
  ) => Promise<PdfCommentThread>;
  /** Replies to a thread; the host owns persistence and refreshes `threads`. */
  onReplyThread?: (threadId: string, body: string) => Promise<unknown>;
  /** Changes a thread's resolved state without changing its annotation. */
  onResolveThread?: (threadId: string, resolved: boolean) => Promise<unknown>;
  /** Deletes only a thread, never its annotation. */
  onDeleteThread?: (threadId: string) => Promise<unknown>;
  /** Called when the reader opens a thread badge or its annotated pin. */
  onOpenThread?: (threadId: string) => void;
  /**
   * Annotation backend for the viewer's shipped tools. The viewer calls list,
   * create, and delete, and subscribes for refreshes when supported.
   */
  annotations?: PdfAnnotationsAdapter;
  /**
   * Whether this user may annotate. False hides mark tools and thread mutation
   * controls while leaving existing threads readable.
   */
  canAnnotate?: boolean;
  /**
   * Page to open at, 1-based. Defaults to 1 and is clamped to the
   * document's page count.
   */
  initialPage?: number;
  /** Called on Escape, a backdrop click, and the close button. */
  onClose: () => void;
  /**
   * Called with the new 1-based page when the user navigates with the
   * toolbar. Not called when `initialPage` is clamped while opening.
   */
  onPageChange?: (page: number) => void;
  /** Called once per failure with a `PdfViewerError`; never for aborts. */
  onError?: (error: Error) => void;
  /** Deduplicated native PDF character selection, or null when it is cleared. */
  onSelectionChange?: (selection: PdfTextSelection | null) => void;
};
