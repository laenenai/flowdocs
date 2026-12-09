import {useLexicalNodeSelection} from '@lexical/react/useLexicalNodeSelection';
import {
  $getDocument,
  DecoratorNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type SerializedPartial,
  type Spread,
} from 'lexical';
import {
  useEffect,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {useAssets} from '../assets/AssetsContext';
import type {AssetsConfig} from '../assets/types';
import type {PdfAssetMetadata} from './types';

/** The collaborative document's node type string for a PDF block. */
export const PDF_NODE_TYPE = 'lce-pdf';

/** Serialized schema version; bump when the stored shape changes. */
export const PDF_NODE_VERSION = 1;

/**
 * The JSON stored in a collaborative document for a PDF block. It holds only
 * references and layout hints — never document bytes or engine state, so a
 * client that cannot render PDFs still opens the document.
 */
export type SerializedPdfNode = Spread<
  {
    type: typeof PDF_NODE_TYPE;
    version: typeof PDF_NODE_VERSION;
    assetId: string;
    title: string;
    /** Upload-time page count hint; the opened document is authoritative. */
    pageCount: number | null;
    /** Page-1 aspect hints used to size the block before rendering. */
    width: number | null;
    height: number | null;
    /** Host thumbnail revision; bumping it reloads the thumbnail. */
    thumbnailVersion: number;
  },
  SerializedLexicalNode
>;

/** Payload for inserting a PDF block; mirrors the serialized contract. */
export type PdfNodePayload = {
  assetId: string;
  title: string;
  pageCount?: number | null;
  width?: number | null;
  height?: number | null;
  thumbnailVersion?: number;
};

/**
 * PDF-specific hooks a host may attach to its `AssetsConfig` as `pdf`. All
 * hooks are optional and mirror the optional `AssetsConfig.pdf` surface; the
 * block consumes only `loadThumbnail` in this milestone. `PdfAssetMetadata`
 * is imported from `pdf/types.ts` so it stays a single shared definition.
 */
export type PdfAssetsHooks = {
  metadata?: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<PdfAssetMetadata>;
  loadBytes?: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<ArrayBuffer | Blob>;
  loadThumbnail?: (assetId: string, signal?: AbortSignal) => Promise<Blob>;
};

type PdfThumbnailLoader = NonNullable<PdfAssetsHooks['loadThumbnail']>;

type AssetsWithPdfHooks = AssetsConfig & {pdf?: PdfAssetsHooks};

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function normalizeDimension(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function normalizePageCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : null;
}

function normalizeThumbnailVersion(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

/**
 * Reads the host's optional `assets.pdf.loadThumbnail` hook without
 * requiring the richer asset contract: the read is structural on purpose, so
 * hosts that attach the hooks work and adapters that do not declare them yet
 * still typecheck. Returns `undefined` when no usable hook exists.
 */
function readPdfThumbnailLoader(
  assets: AssetsConfig | null,
): PdfThumbnailLoader | undefined {
  const pdf = (assets as AssetsWithPdfHooks | null)?.pdf;
  const loadThumbnail = pdf?.loadThumbnail;
  return typeof loadThumbnail === 'function' ? loadThumbnail : undefined;
}

/** Accessible name for the file-icon fallback shown without a thumbnail. */
function pdfFallbackLabel(title: string, pageCount: number | null): string {
  const pages = pageCount !== null ? `, ${pageCount} pages` : '';
  if (title === '') {
    return `PDF document${pages}`;
  }
  return `${title} (PDF${pages})`;
}

type PdfThumbnailState =
  | {status: 'loading'}
  | {status: 'loaded'; url: string}
  | {status: 'unavailable'}
  | {status: 'error'; message: string};

export type PdfThumbnailProps = {
  /** The encrypted PDF asset this block references; bytes stay host-side. */
  assetId: string;
  /** Document title; the thumbnail's alt text and the fallback's caption. */
  title: string;
  /** Upload-time page count hint; included in the fallback's label. */
  pageCount?: number | null;
  /** Page-1 aspect hints; only used to size the loaded thumbnail. */
  width?: number | null;
  height?: number | null;
  /** Host thumbnail revision; bumping it reloads the thumbnail. */
  thumbnailVersion?: number;
  /** Lexical node key; wires click-to-select through the editor. */
  nodeKey: NodeKey;
};

/**
 * Renders the PDF block's cover: the host's page-1 thumbnail when
 * `assets.pdf.loadThumbnail` is available, and a file icon plus the stored
 * title otherwise — including when no asset adapter exists or a load fails,
 * so a document containing PDF blocks never breaks the editor. Bytes are
 * fetched through an abortable signal and exposed as one short-lived object
 * URL that is revoked on unmount or reload, mirroring `AssetImage`. No PDF
 * engine is imported here.
 */
export function PdfThumbnail({
  assetId,
  title,
  pageCount = null,
  width = null,
  height = null,
  thumbnailVersion = 0,
  nodeKey,
}: PdfThumbnailProps): JSX.Element {
  const assets = useAssets();
  const [isSelected, setSelected] = useLexicalNodeSelection(nodeKey);
  const [state, setState] = useState<PdfThumbnailState>(() =>
    readPdfThumbnailLoader(assets) === undefined
      ? {status: 'unavailable'}
      : {status: 'loading'},
  );

  useEffect(() => {
    const loadThumbnail = readPdfThumbnailLoader(assets);
    if (loadThumbnail === undefined) {
      setState({status: 'unavailable'});
      return;
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    let cancelled = false;

    setState({status: 'loading'});

    void (async () => {
      try {
        const blob = await loadThumbnail(assetId, controller.signal);
        if (cancelled) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setState({status: 'loaded', url: objectUrl});
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        // A failed thumbnail must never break the document; degrade to the
        // file icon and surface the reason as a tooltip.
        setState({
          status: 'error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Could not load the PDF thumbnail.',
        });
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [assets, assetId, thumbnailVersion]);

  const select = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSelected(true);
  };

  let content: JSX.Element;
  if (state.status === 'loaded') {
    content = (
      <img
        alt={title}
        className={`lce-pdf-thumb${isSelected ? ' lce-pdf-thumb--selected' : ''}`}
        data-asset-id={assetId}
        draggable={false}
        height={height ?? undefined}
        src={state.url}
        width={width ?? undefined}
      />
    );
  } else if (state.status === 'loading') {
    content = (
      <span
        aria-label={title ? `Loading ${title}` : 'Loading PDF'}
        className="lce-pdf-thumb-skeleton"
        role="img"
      />
    );
  } else {
    // No thumbnail loader, or the load failed: the file icon plus the stored
    // title is the block's permanent fallback.
    content = (
      <span
        aria-label={pdfFallbackLabel(title, pageCount)}
        className="lce-pdf-fallback"
        role="img"
        title={state.status === 'error' ? state.message : undefined}
      >
        <span aria-hidden="true" className="lce-pdf-file-icon">
          PDF
        </span>
        <span className="lce-pdf-file-title">{title}</span>
      </span>
    );
  }

  return (
    <span className="lce-pdf-frame" contentEditable={false} onClick={select}>
      {content}
    </span>
  );
}

/**
 * An optional block decorator for an encrypted PDF asset. It stores only the
 * asset reference and display metadata; the document bytes stay behind the
 * host's `AssetsConfig`, and no PDF engine is ever imported here. Hosts opt
 * in through `PdfExtension`, so editors without PDF blocks never register
 * the node.
 */
export class PdfNode extends DecoratorNode<JSX.Element> {
  __assetId: string;
  __title: string;
  __pageCount: number | null;
  __width: number | null;
  __height: number | null;
  __thumbnailVersion: number;

  $config() {
    return this.config(PDF_NODE_TYPE, {extends: DecoratorNode});
  }

  constructor(
    assetId: string,
    title = '',
    pageCount: number | null = null,
    width: number | null = null,
    height: number | null = null,
    thumbnailVersion = 0,
    key?: NodeKey,
  ) {
    super(key);
    this.__assetId = assetId;
    this.__title = title;
    this.__pageCount = pageCount;
    this.__width = width;
    this.__height = height;
    this.__thumbnailVersion = thumbnailVersion;
  }

  static getType(): string {
    return PDF_NODE_TYPE;
  }

  static clone(node: PdfNode): PdfNode {
    return new PdfNode(
      node.__assetId,
      node.__title,
      node.__pageCount,
      node.__width,
      node.__height,
      node.__thumbnailVersion,
      node.__key,
    );
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedPdfNode>,
  ): PdfNode {
    return new PdfNode(
      readString(serializedNode.assetId),
      readString(serializedNode.title),
      normalizePageCount(serializedNode.pageCount),
      normalizeDimension(serializedNode.width),
      normalizeDimension(serializedNode.height),
      normalizeThumbnailVersion(serializedNode.thumbnailVersion),
    );
  }

  exportJSON(compact?: false): SerializedPdfNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedPdfNode>;
  exportJSON(_compact = false): SerializedPartial<SerializedPdfNode> {
    return {
      type: PDF_NODE_TYPE,
      version: PDF_NODE_VERSION,
      assetId: this.__assetId,
      title: this.__title,
      pageCount: this.__pageCount,
      width: this.__width,
      height: this.__height,
      thumbnailVersion: this.__thumbnailVersion,
    };
  }

  // The config is optional so hosts and tests can inspect a detached node's
  // DOM (`node.createDOM()`, as the contract test does); Lexical still passes
  // its own `EditorConfig` when it renders the node.
  createDOM(_config?: EditorConfig): HTMLElement {
    const container = $getDocument().createElement('div');
    container.className = 'lce-pdf-container';
    container.contentEditable = 'false';
    return container;
  }

  updateDOM(): false {
    return false;
  }

  decorate(): JSX.Element {
    return (
      <PdfThumbnail
        assetId={this.__assetId}
        height={this.__height}
        nodeKey={this.getKey()}
        pageCount={this.__pageCount}
        thumbnailVersion={this.__thumbnailVersion}
        title={this.__title}
        width={this.__width}
      />
    );
  }

  isInline(): false {
    return false;
  }

  getTextContent(): string {
    return this.__title;
  }

  getAssetId(): string {
    return this.getLatest().__assetId;
  }

  getTitle(): string {
    return this.getLatest().__title;
  }

  getPageCount(): number | null {
    return this.getLatest().__pageCount;
  }

  getWidth(): number | null {
    return this.getLatest().__width;
  }

  getHeight(): number | null {
    return this.getLatest().__height;
  }

  getThumbnailVersion(): number {
    return this.getLatest().__thumbnailVersion;
  }
}

export function $createPdfNode(payload: PdfNodePayload): PdfNode {
  return new PdfNode(
    payload.assetId,
    payload.title,
    normalizePageCount(payload.pageCount),
    normalizeDimension(payload.width),
    normalizeDimension(payload.height),
    normalizeThumbnailVersion(payload.thumbnailVersion),
  );
}

export function $isPdfNode(
  node: LexicalNode | null | undefined,
): node is PdfNode {
  return node instanceof PdfNode;
}
