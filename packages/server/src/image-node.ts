import {
  type MdastExportHandler,
  type MdastImportHandler,
  MdastExtension,
} from '@lexical/mdast';
import {
  $applyNodeReplacement,
  $getDocument,
  configExtension,
  DecoratorNode,
  defineExtension,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type SerializedPartial,
  type Spread,
} from 'lexical';
import type {Image} from 'mdast';

export type SerializedImageNode = Spread<
  {
    assetId: string;
    alt: string;
    width: number | null;
    height: number | null;
  },
  SerializedLexicalNode
>;

export const IMAGE_NODE_TYPE = 'lce-image';
export const IMAGE_NODE_VERSION = 1;
export const ASSET_URL_PREFIX = 'asset:';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readDimension(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

export function imageAssetUrl(assetId: string): string {
  return `${ASSET_URL_PREFIX}${assetId}`;
}

/** Returns the asset id only for the internal `asset:<uuid>` URL form. */
export function assetIdFromUrl(url: string): string | null {
  if (!url.startsWith(ASSET_URL_PREFIX)) {
    return null;
  }
  const assetId = url.slice(ASSET_URL_PREFIX.length);
  return UUID_RE.test(assetId) ? assetId : null;
}

/**
 * Server-side image node. It mirrors the client `lce-image` JSON exactly but
 * renders nothing: the headless editor only needs it for parsing, history,
 * Markdown, and Yjs synchronization.
 */
export class ImageNode extends DecoratorNode<null> {
  __assetId: string;
  __alt: string;
  __width: number | null;
  __height: number | null;

  $config() {
    return this.config(IMAGE_NODE_TYPE, {
      extends: DecoratorNode,
      inline: true,
    });
  }

  constructor(
    assetId = '',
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

  static getType(): string {
    return IMAGE_NODE_TYPE;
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
    serializedNode: SerializedPartial<SerializedLexicalNode> &
      Record<string, unknown>,
  ): ImageNode {
    return $createImageNode(
      readString(serializedNode.assetId),
      readString(serializedNode.alt),
      readDimension(serializedNode.width),
      readDimension(serializedNode.height),
    );
  }

  exportJSON(compact?: false): SerializedImageNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedImageNode>;
  exportJSON(_compact?: boolean): SerializedImageNode {
    // The full form is valid for both overloads; compact export is an
    // optimization, not a wire requirement.
    return {
      type: IMAGE_NODE_TYPE,
      version: IMAGE_NODE_VERSION,
      assetId: this.__assetId,
      alt: this.__alt,
      width: this.__width,
      height: this.__height,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const element = $getDocument().createElement('span');
    element.setAttribute('data-lce-image', this.__assetId);
    element.setAttribute('data-lce-image-alt', this.__alt);
    return element;
  }

  updateDOM(): false {
    return false;
  }

  decorate(): null {
    return null;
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

  setAssetId(assetId: string): this {
    const self = this.getWritable();
    self.__assetId = assetId;
    return self;
  }

  getAlt(): string {
    return this.getLatest().__alt;
  }

  setAlt(alt: string): this {
    const self = this.getWritable();
    self.__alt = alt;
    return self;
  }

  getWidth(): number | null {
    return this.getLatest().__width;
  }

  getHeight(): number | null {
    return this.getLatest().__height;
  }
}

export function $createImageNode(
  assetId: string,
  alt = '',
  width: number | null = null,
  height: number | null = null,
): ImageNode {
  return $applyNodeReplacement(new ImageNode(assetId, alt, width, height));
}

export function $isImageNode(
  node: LexicalNode | null | undefined,
): node is ImageNode {
  return node instanceof ImageNode;
}

const $importImage: MdastImportHandler<Image> = (node) => {
  const assetId = assetIdFromUrl(node.url);
  if (assetId === null) {
    // External images are ignored safely for now.
    return null;
  }
  return $createImageNode(assetId, node.alt ?? '', null, null);
};

const $exportImage: MdastExportHandler<ImageNode> = (node) => {
  const image: Image = {
    type: 'image',
    url: imageAssetUrl(node.getAssetId()),
    alt: node.getAlt(),
    title: null,
  };
  return image;
};

/**
 * Registers the node and its Markdown mapping. The mapping only accepts
 * `![alt](asset:<uuid>)`; arbitrary external image URLs are dropped on import.
 */
export const ImageNodeExtension = defineExtension({
  dependencies: [
    configExtension(MdastExtension, {
      exportRules: [{$export: $exportImage, type: ImageNode}],
      importRules: [{$import: $importImage, type: 'image'}],
    }),
  ],
  name: '@lexical-collab/Image',
  nodes: () => [ImageNode],
});
