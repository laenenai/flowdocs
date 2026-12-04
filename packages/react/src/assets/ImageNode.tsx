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
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {useAssets} from './AssetsContext';
import {ImageLightbox} from './ImageLightbox';
import {
  imageThreadsForAsset,
  useImageAnnotations,
} from './ImageAnnotationsContext';
import type {AssetVariantName} from './types';
import type {ImageCommentThread} from '../comments/types';

/** Rendered widths at or below this use the smaller `thumb` rendition. */
export const IMAGE_THUMB_MAX_WIDTH = 480;

/** The JSON stored in a collaborative document for an encrypted image. */
export type SerializedImageNode = Spread<
  {
    assetId: string;
    alt: string;
    width: number | null;
    height: number | null;
  },
  SerializedLexicalNode
>;

export type ImageNodePayload = {
  assetId: string;
  alt?: string;
  width?: number | null;
  height?: number | null;
};

function normalizeDimension(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

type ImageLoadState =
  | {status: 'loading'}
  | {status: 'loaded'; url: string}
  | {status: 'error'; message: string}
  | {status: 'unavailable'};

type AssetImageProps = {
  assetId: string;
  alt: string;
  width: number | null;
  height: number | null;
  nodeKey: NodeKey;
};

/** Accessible name for an image pin; falls back to the quote when body empty. */
export function imagePinLabel(thread: ImageCommentThread): string {
  const detail = thread.body.trim() || thread.quote.trim() || 'Image annotation';
  return `Comment by ${thread.author.name}: ${detail}`;
}

/**
 * Fetches one asset through the host adapter and keeps exactly one object URL
 * alive for the lifetime of the node. Aborts in-flight fetches and revokes the
 * URL when the node unmounts or the asset changes.
 */
export function AssetImage({
  assetId,
  alt,
  width,
  height,
  nodeKey,
}: AssetImageProps): JSX.Element {
  const assets = useAssets();
  const {
    activeThreadId,
    annotate,
    canAnnotate,
    openThread,
    threads,
  } = useImageAnnotations();
  const [isSelected, setSelected] = useLexicalNodeSelection(nodeKey);
  const [state, setState] = useState<ImageLoadState>(() =>
    assets === null ? {status: 'unavailable'} : {status: 'loading'},
  );
  const [renderedWidth, setRenderedWidth] = useState<number | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const frameRef = useRef<HTMLSpanElement | null>(null);

  // Measure the space the image actually occupies. The declared width is the
  // intrinsic hint stored in the document; the container caps it. Using the
  // smaller of the two keeps a large image on `medium` and a genuinely narrow
  // rendering (for example mobile or a narrow column) on `thumb`.
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (frame === null) {
      return;
    }

    const measure = () => {
      // Prefer the editor content column over the inline image container: the
      // container shrink-wraps the loading skeleton, which would otherwise
      // make a large image look narrow until its bytes arrive.
      const measuredElement =
        frame.closest<HTMLElement>('.lce-content') ?? frame.parentElement;
      const containerWidth =
        measuredElement?.getBoundingClientRect().width ?? 0;
      const candidates: number[] = [];
      if (typeof width === 'number' && Number.isFinite(width) && width > 0) {
        candidates.push(width);
      }
      if (Number.isFinite(containerWidth) && containerWidth > 0) {
        candidates.push(containerWidth);
      }
      const next =
        candidates.length > 0 ? Math.min(...candidates) : 0;
      setRenderedWidth((current) => (current === next ? current : next));
    };

    measure();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => {
        window.removeEventListener('resize', measure);
      };
    }

    const observer = new ResizeObserver(measure);
    observer.observe(
      frame.closest<HTMLElement>('.lce-content') ?? frame.parentElement ?? frame,
    );
    return () => {
      observer.disconnect();
    };
  }, [width]);

  useEffect(() => {
    if (assets === null) {
      setState({status: 'unavailable'});
      return;
    }
    // Wait for the first measurement so a narrow node never fetches `medium`
    // and then immediately replaces it with `thumb`.
    if (renderedWidth === null) {
      return;
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    let cancelled = false;
    const variant: AssetVariantName =
      renderedWidth > 0 && renderedWidth <= IMAGE_THUMB_MAX_WIDTH
        ? 'thumb'
        : 'medium';

    setState({status: 'loading'});

    const load = async () => {
      try {
        let blob: Blob;
        try {
          blob = await assets.fetch(assetId, variant, controller.signal);
        } catch (error) {
          // Formats such as GIF and AVIF have no thumb/medium rendition. Only
          // fall back to the full object after the preferred request fails;
          // `full` is never requested eagerly.
          if (controller.signal.aborted) {
            throw error;
          }
          blob = await assets.fetch(assetId, 'full', controller.signal);
        }

        if (cancelled) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setState({status: 'loaded', url: objectUrl});
      } catch (error: unknown) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setState({
          status: 'error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Could not load image.',
        });
      }
    };

    void load();

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [assets, assetId, renderedWidth]);

  const openLightbox = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSelected(true);
    setLightboxOpen(true);
  };

  let content: JSX.Element;
  if (state.status === 'unavailable') {
    content = (
      <span
        aria-label={alt ? `${alt} (image unavailable)` : 'Image unavailable'}
        className="lce-image-missing"
        role="img"
      >
        Image unavailable
      </span>
    );
  } else if (state.status === 'error') {
    content = (
      <span
        aria-label={alt ? `${alt} (failed to load)` : 'Image failed to load'}
        className="lce-image-error"
        role="img"
        title={state.message}
      >
        Image failed to load
      </span>
    );
  } else if (state.status === 'loading') {
    content = (
      <span
        aria-label={alt ? `Loading ${alt}` : 'Loading image'}
        className="lce-image-skeleton"
        role="img"
      />
    );
  } else {
    content = (
      <img
        alt={alt}
        className={`lce-image${isSelected ? ' lce-image--selected' : ''}`}
        data-asset-id={assetId}
        draggable={false}
        height={height ?? undefined}
        src={state.url}
        width={width ?? undefined}
      />
    );
  }

  // Pins are positioned relative to the displayed image frame, which
  // shrink-wraps the rendered <img>, so percentage coordinates stay stable
  // across resizes and reloads.
  const pins =
    state.status === 'loaded' ? imageThreadsForAsset(threads, assetId) : [];
  const threadNumber = new Map(
    threads.map((thread, index) => [thread.id, index + 1]),
  );

  return (
    <>
      <span
        className="lce-image-frame"
        contentEditable={false}
        onClick={openLightbox}
        ref={frameRef}
      >
        {content}
        {pins.length > 0 ? (
          <span className="lce-image-pins">
            {pins.map((thread) => (
              <button
                aria-label={imagePinLabel(thread)}
                className={`lce-image-pin${
                  activeThreadId === thread.id
                    ? ' lce-image-pin--active'
                    : ''
                }`}
                data-thread-id={thread.id}
                data-thread-index={threadNumber.get(thread.id)}
                key={thread.id}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openThread(thread.id);
                }}
                onPointerDown={(event) => {
                  event.stopPropagation();
                }}
                style={{
                  backgroundColor: thread.author.color ?? '#2563eb',
                  left: `${thread.anchor.x * 100}%`,
                  top: `${thread.anchor.y * 100}%`,
                }}
                title={imagePinLabel(thread)}
                type="button"
              >
                <span aria-hidden="true" className="lce-image-pin-number">
                  {threadNumber.get(thread.id)}
                </span>
              </button>
            ))}
          </span>
        ) : null}
      </span>
      {lightboxOpen ? (
        <ImageLightbox
          activeThreadId={activeThreadId}
          alt={alt}
          asset={{id: assetId}}
          canAnnotate={canAnnotate}
          onAnnotate={annotate}
          onClose={() => setLightboxOpen(false)}
          onOpenThread={openThread}
          threads={threads}
        />
      ) : null}
    </>
  );
}

/**
 * An inline decorator that stores only the encrypted asset's id and display
 * metadata. The bytes are always fetched through the host `AssetsConfig`
 * adapter and exposed as a short-lived blob URL; no remote image URL is ever
 * persisted in the document.
 */
export class ImageNode extends DecoratorNode<JSX.Element> {
  __assetId: string;
  __alt: string;
  __width: number | null;
  __height: number | null;

  $config() {
    return this.config('lce-image', {extends: DecoratorNode});
  }

  constructor(
    assetId: string,
    alt = '',
    width: number | null = null,
    height: number | null = null,
    key?: NodeKey,
  ) {
    super(key);
    this.__assetId = assetId;
    this.__alt = alt;
    this.__width = width;
    this.__height = height;
  }

  static clone(node: ImageNode): ImageNode {
    return new ImageNode(
      node.__assetId,
      node.__alt,
      node.__width,
      node.__height,
      node.__key,
    );
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedImageNode>,
  ): ImageNode {
    return new ImageNode(
      typeof serializedNode.assetId === 'string' ? serializedNode.assetId : '',
      typeof serializedNode.alt === 'string' ? serializedNode.alt : '',
      normalizeDimension(serializedNode.width),
      normalizeDimension(serializedNode.height),
    );
  }

  exportJSON(compact?: false): SerializedImageNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedImageNode>;
  exportJSON(
    _compact = false,
  ): SerializedPartial<SerializedImageNode> {
    return {
      type: 'lce-image',
      version: 1,
      assetId: this.__assetId,
      alt: this.__alt,
      width: this.__width,
      height: this.__height,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const container = $getDocument().createElement('span');
    container.className = 'lce-image-container';
    container.contentEditable = 'false';
    return container;
  }

  updateDOM(): false {
    return false;
  }

  decorate(): JSX.Element {
    return (
      <AssetImage
        alt={this.__alt}
        assetId={this.__assetId}
        height={this.__height}
        nodeKey={this.getKey()}
        width={this.__width}
      />
    );
  }

  isInline(): true {
    return true;
  }

  getTextContent(): string {
    return this.__alt;
  }

  getAssetId(): string {
    return this.getLatest().__assetId;
  }

  getAlt(): string {
    return this.getLatest().__alt;
  }

  getWidth(): number | null {
    return this.getLatest().__width;
  }

  getHeight(): number | null {
    return this.getLatest().__height;
  }
}

export function $createImageNode(payload: ImageNodePayload): ImageNode {
  return new ImageNode(
    payload.assetId,
    payload.alt ?? '',
    normalizeDimension(payload.width),
    normalizeDimension(payload.height),
  );
}

export function $isImageNode(
  node: LexicalNode | null | undefined,
): node is ImageNode {
  return node instanceof ImageNode;
}
