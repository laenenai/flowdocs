import {type MdastExportHandler, type MdastImportHandler, MdastExtension} from '@lexical/mdast';
import {
  $applyNodeReplacement,
  $createParagraphNode,
  $createTextNode,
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
import type {Link, Paragraph} from 'mdast';

export const HOST_ANCHOR_TYPE = 'host-anchor';
export const HOST_ANCHOR_NODE_VERSION = 1;
export const ANCHOR_URL_PREFIX = 'anchor:';
/** Starts a stable, unambiguous block-anchor paragraph in Markdown. */
export const BLOCK_ANCHOR_MARKER = '@@anchor:block@@';

export type HostAnchorDisplay = 'inline' | 'block';

export type HostAnchorPayload = {
  anchorType: string;
  ref: string;
  label: string;
  display: HostAnchorDisplay;
};

/**
 * Permissive server-side structural limits. They accept any document written
 * through the default client limits while still rejecting hostile payloads.
 */
export const MAX_HOST_ANCHOR_TYPE_LENGTH = 256;
export const MAX_HOST_ANCHOR_REF_LENGTH = 64;
export const MAX_HOST_ANCHOR_LABEL_LENGTH = 4096;

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const OPAQUE_REF_RE = /^[A-Za-z0-9_-]{22,64}$/;

export function isOpaqueHostRef(value: unknown): value is string {
  if (typeof value !== 'string' || !OPAQUE_REF_RE.test(value)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.byteLength >= 16 && bytes.toString('base64url') === value;
}

/** Fixed-origin navigation only; host response URLs/redirects never become fetch targets. */
export function fixedHostRoute(
  routeId: string,
  allowedOrigins: readonly {origin: string; routeIds: readonly string[]}[],
  development = false,
): string | null {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(routeId)) return null;
  for (const allowed of allowedOrigins) {
    let origin: URL;
    try { origin = new URL(allowed.origin); } catch { return null; }
    if (!allowed.routeIds.includes(routeId) || origin.username !== '' || origin.password !== '' ||
      origin.pathname !== '/' || origin.search !== '' || origin.hash !== '') return null;
    const loopback = development && origin.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(origin.hostname);
    if (origin.protocol !== 'https:' && !loopback) return null;
    if (development || !loopback) return `${origin.origin}/sections/${routeId}`;
  }
  return null;
}

export type SerializedHostAnchorNode = Spread<
  {
    anchorType: string;
    ref: string;
    label: string;
    display: HostAnchorDisplay;
  },
  SerializedLexicalNode
>;

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readDisplay(value: unknown): HostAnchorDisplay {
  return value === 'block' ? 'block' : 'inline';
}

function safeTextLabel(value: unknown): string {
  return readString(value).slice(0, MAX_HOST_ANCHOR_LABEL_LENGTH);
}

function isSafeIdentifier(value: string, maxLength: number): boolean {
  return (
    value.trim() !== '' &&
    value.length <= maxLength &&
    !CONTROL_OR_LINE_BREAK.test(value)
  );
}

/**
 * Structural validation for untrusted JSON/Markdown imports. Returns null for
 * an unsafe payload; callers fall back to a plain label text node instead of
 * throwing or letting a hostile ref reach a host renderer.
 */
export function normalizeHostAnchorPayload(input: {
  anchorType: unknown;
  ref: unknown;
  label: unknown;
  display: unknown;
}): HostAnchorPayload | null {
  const anchorType = readString(input.anchorType);
  const ref = readString(input.ref);
  const label = safeTextLabel(input.label);
  if (!isSafeIdentifier(anchorType, MAX_HOST_ANCHOR_TYPE_LENGTH)) {
    return null;
  }
  if (!isSafeIdentifier(ref, MAX_HOST_ANCHOR_REF_LENGTH) || !isOpaqueHostRef(ref)) {
    return null;
  }
  return {
    anchorType,
    ref,
    label,
    display: readDisplay(input.display),
  };
}

function decodePart(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * The internal Markdown link scheme. Refs are percent-encoded so spaces and
 * Markdown punctuation survive a label/link round-trip without becoming a
 * fetchable external URL.
 */
export function anchorUrl(anchorType: string, ref: string): string {
  return `${ANCHOR_URL_PREFIX}${encodeURIComponent(
    anchorType,
  )}:${encodeURIComponent(ref)}`;
}

/** Parses only `anchor:<type>:<ref>` URLs; every other URL returns null. */
export function parseAnchorUrl(
  url: string,
): {anchorType: string; ref: string} | null {
  if (!url.startsWith(ANCHOR_URL_PREFIX)) {
    return null;
  }
  const rest = url.slice(ANCHOR_URL_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) {
    return null;
  }
  const anchorType = decodePart(rest.slice(0, separator));
  const ref = decodePart(rest.slice(separator + 1));
  if (anchorType === null || ref === null) {
    return null;
  }
  if (anchorType.trim() === '' || ref.trim() === '') {
    return null;
  }
  return {anchorType, ref};
}

function mdastPlainText(node: unknown): string {
  if (typeof node !== 'object' || node === null) {
    return '';
  }
  const record = node as {children?: unknown; value?: unknown};
  if (typeof record.value === 'string') {
    return record.value;
  }
  if (Array.isArray(record.children)) {
    return record.children.map(mdastPlainText).join('');
  }
  return '';
}

/**
 * Server-side twin of the React host anchor node. It stores exactly the same
 * JSON and renders nothing: the headless editor only needs it for parsing,
 * history, Markdown, and Yjs synchronization.
 */
export class HostAnchorNode extends DecoratorNode<null> {
  __anchorType: string;
  __ref: string;
  __label: string;
  __display: HostAnchorDisplay;

  $config() {
    return this.config(HOST_ANCHOR_TYPE, {extends: DecoratorNode});
  }

  constructor(
    anchorType = '',
    ref = '',
    label = '',
    display: HostAnchorDisplay = 'inline',
    key?: NodeKey,
  ) {
    super(key);
    this.__anchorType = anchorType;
    this.__ref = ref;
    this.__label = label;
    this.__display = display;
  }

  static getType(): string {
    return HOST_ANCHOR_TYPE;
  }

  static clone(node: HostAnchorNode): HostAnchorNode {
    return new HostAnchorNode(
      node.__anchorType,
      node.__ref,
      node.__label,
      node.__display,
      node.__key,
    );
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedHostAnchorNode>,
  ): HostAnchorNode | LexicalNode {
    const normalized = normalizeHostAnchorPayload({
      anchorType: serializedNode.anchorType,
      ref: serializedNode.ref,
      label: serializedNode.label,
      display: serializedNode.display,
    });
    if (normalized === null) {
      // Invalid imported data becomes its label rather than a live anchor.
      // A block-level fallback must be an element so it can live under root.
      if (readDisplay(serializedNode.display) === 'block') {
        const paragraph = $createParagraphNode();
        paragraph.append($createTextNode('Unavailable link'));
        return paragraph;
      }
      return $createTextNode('Unavailable link');
    }
    return $createHostAnchorNode(normalized);
  }

  exportJSON(compact?: false): SerializedHostAnchorNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedHostAnchorNode>;
  exportJSON(_compact = false): SerializedPartial<SerializedHostAnchorNode> {
    return {
      type: HOST_ANCHOR_TYPE,
      version: HOST_ANCHOR_NODE_VERSION,
      anchorType: this.__anchorType,
      ref: this.__ref,
      label: this.__label,
      display: this.__display,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const element = $getDocument().createElement(
      this.__display === 'inline' ? 'span' : 'div',
    );
    element.className = `lce-host-anchor lce-host-anchor--${this.__display}`;
    element.setAttribute('data-host-anchor-type', this.__anchorType);
    element.setAttribute('data-host-anchor-display', this.__display);
    return element;
  }

  updateDOM(): false {
    return false;
  }

  decorate(): null {
    return null;
  }

  isInline(): boolean {
    return this.getLatest().__display === 'inline';
  }

  getTextContent(): string {
    return this.__label;
  }

  getAnchorType(): string {
    return this.getLatest().__anchorType;
  }

  getRef(): string {
    return this.getLatest().__ref;
  }

  getLabel(): string {
    return this.getLatest().__label;
  }

  getDisplay(): HostAnchorDisplay {
    return this.getLatest().__display;
  }
}

export function $createHostAnchorNode(payload: {
  anchorType: string;
  ref: string;
  label: string;
  display: HostAnchorDisplay;
}): HostAnchorNode {
  return $applyNodeReplacement(
    new HostAnchorNode(
      payload.anchorType,
      payload.ref,
      payload.label,
      payload.display,
    ),
  );
}

export function $isHostAnchorNode(
  node: LexicalNode | null | undefined,
): node is HostAnchorNode {
  return node instanceof HostAnchorNode;
}

/**
 * `ANCHOR_EXPORT_REFS` defaults off: exports contain only the stored label.
 * Set it to `true` to opt into the stable internal `anchor:` link form.
 */
export function resolveAnchorExportRefs(
  value: string | undefined = process.env.ANCHOR_EXPORT_REFS,
): boolean {
  return value?.trim().toLowerCase() === 'true';
}

export type HostAnchorNodeExtensionOptions = {
  exportRefs?: boolean;
};

export function createHostAnchorNodeExtension(
  options: HostAnchorNodeExtensionOptions = {},
) {
  const exportRefs = options.exportRefs ?? resolveAnchorExportRefs();

  const $exportHostAnchor: MdastExportHandler<HostAnchorNode> = (node) => {
    const label = node.getLabel();
    const link: Link = {
      type: 'link',
      url: anchorUrl(node.getAnchorType(), node.getRef()),
      title: null,
      children: [{type: 'text', value: label}],
    };
    if (node.getDisplay() === 'inline') {
      return exportRefs ? link : {type: 'text', value: label};
    }
    return {
      type: 'paragraph',
      children: exportRefs
        ? [
            // A stable marker makes block anchors unambiguous when an inline
            // anchor happens to be the only content of its paragraph.
            {type: 'text', value: BLOCK_ANCHOR_MARKER},
            link,
          ]
        : [{type: 'text', value: label}],
    };
  };

  const $importHostAnchorLink: MdastImportHandler<Link> = (node, context) => {
    const label = mdastPlainText(node);
    const parsed = parseAnchorUrl(node.url);
    if (parsed === null) {
      return context.next();
    }
    const normalized = normalizeHostAnchorPayload({
      anchorType: parsed.anchorType,
      ref: parsed.ref,
      label,
      display: 'inline',
    });
    if (normalized === null) {
      // A hostile anchor must not become a live node or keep its ref in the
      // document. Preserve only the label as plain text.
      return context.createText('Unavailable link');
    }
    return $createHostAnchorNode(normalized);
  };

  const $importHostAnchorParagraph: MdastImportHandler<Paragraph> = (
    node,
    context,
  ) => {
    const [marker, link] = node.children;
    if (
      node.children.length === 2 &&
      marker?.type === 'text' &&
      marker.value.trim() === BLOCK_ANCHOR_MARKER &&
      link?.type === 'link'
    ) {
      const label = mdastPlainText(link);
      const parsed = parseAnchorUrl(link.url);
      const normalized =
        parsed === null
          ? null
          : normalizeHostAnchorPayload({
              anchorType: parsed.anchorType,
              ref: parsed.ref,
              label,
              display: 'block',
            });
      if (normalized !== null) {
        return $createHostAnchorNode(normalized);
      }
      const paragraph = $createParagraphNode();
      paragraph.append(...context.createText('Unavailable link'));
      return paragraph;
    }
    return context.next();
  };

  return defineExtension({
    dependencies: [
      configExtension(MdastExtension, {
        exportRules: [{$export: $exportHostAnchor, type: HostAnchorNode}],
        importRules: [
          // Only the explicit marker makes a block; a lone anchor link remains
          // inline because the normal paragraph handler delegates to the link
          // rule.
          {$import: $importHostAnchorParagraph, type: 'paragraph'},
          {$import: $importHostAnchorLink, type: 'link'},
        ],
      }),
    ],
    name: '@lexical-collab/HostAnchor',
    nodes: () => [HostAnchorNode],
  });
}

/** Default server extension used by the headless editor and Markdown. */
export const HostAnchorNodeExtension = createHostAnchorNodeExtension();
