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
import {useAssets} from './AssetsContext';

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
  const [isSelected, setSelected] = useLexicalNodeSelection(nodeKey);
  const [state, setState] = useState<ImageLoadState>(() =>
    assets === null ? {status: 'unavailable'} : {status: 'loading'},
  );

  useEffect(() => {
    if (assets === null) {
      setState({status: 'unavailable'});
      return;
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    let cancelled = false;

    setState({status: 'loading'});

    void assets
      .fetch(assetId, controller.signal)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setState({status: 'loaded', url: objectUrl});
      })
      .catch((error: unknown) => {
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
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [assets, assetId]);

  const selectNode = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setSelected(true);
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

  return (
    <span
      className="lce-image-frame"
      contentEditable={false}
      onClick={selectNode}
    >
      {content}
    </span>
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
