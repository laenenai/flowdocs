import {
  $createAutoLinkNode,
  $createLinkNode,
  $isAutoLinkNode,
  $isLinkNode,
} from '@lexical/link';
import {
  $createLineBreakNode,
  $createTabNode,
  $createTextNode,
  $isElementNode,
  $isLineBreakNode,
  $isTextNode,
  IS_BOLD,
  IS_CODE,
  IS_HIGHLIGHT,
  IS_ITALIC,
  IS_STRIKETHROUGH,
  IS_SUBSCRIPT,
  IS_SUPERSCRIPT,
  IS_UNDERLINE,
  type LexicalNode,
  type TextFormatType,
} from 'lexical';
import type {
  CanonicalImage,
  CanonicalInline,
  CanonicalLink,
  CanonicalMark,
} from 'flowdoc-canonical';

import {
  CanonicalMissingAssetHashError,
  CanonicalUnsupportedMarkError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import {
  $createHostAnchorNode,
  $isHostAnchorNode,
} from '../host-anchor-node.js';
import {type ImageNode, $createImageNode, $isImageNode} from '../image-node.js';
import {$createMentionNode, $isMentionNode} from '../mention-node.js';

export type CanonicalAssetLookup = (
  assetId: string,
) => string | null | undefined;

export type CanonicalConversionContext = {
  assets: CanonicalAssetLookup;
  requireAssetHashes: boolean;
};

/** Format names in Lexical's bit order, so output is deterministic. */
const FORMAT_BITS: ReadonlyArray<readonly [TextFormatType, number]> = [
  ['bold', IS_BOLD],
  ['italic', IS_ITALIC],
  ['underline', IS_UNDERLINE],
  ['strikethrough', IS_STRIKETHROUGH],
  ['code', IS_CODE],
  ['subscript', IS_SUBSCRIPT],
  ['superscript', IS_SUPERSCRIPT],
  ['highlight', IS_HIGHLIGHT],
];

const MARK_BITS = new Map<string, number>(
  FORMAT_BITS.map(([name, bit]) => [name, bit]),
);

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}

function formatNames(mask: number): string[] {
  return FORMAT_BITS.filter(([, bit]) => (mask & bit) !== 0).map(
    ([name]) => name,
  );
}

/** Resolve a canonical mark to a built-in Lexical format name. */
function markName(mark: CanonicalMark): string {
  if (typeof mark === 'string') {
    if (MARK_BITS.has(mark)) {
      return mark;
    }
    throw new CanonicalUnsupportedMarkError(mark);
  }

  // A typed mark only maps when it carries no extra attributes; the built-in
  // Lexical format mask cannot represent extension data.
  if (mark.attrs !== undefined && mark.attrs !== null) {
    if (Object.keys(mark.attrs).length > 0) {
      throw new CanonicalUnsupportedMarkError(mark.type);
    }
  }
  if (MARK_BITS.has(mark.type)) {
    return mark.type;
  }
  throw new CanonicalUnsupportedMarkError(mark.type);
}

function maskForMarks(marks: CanonicalMark[]): number {
  let mask = 0;
  for (const mark of marks) {
    const bit = MARK_BITS.get(markName(mark));
    if (bit !== undefined) {
      mask |= bit;
    }
  }
  return mask;
}

function $linkToCanonical(
  node: ReturnType<typeof $createLinkNode>,
  autoLink: boolean,
  ctx: CanonicalConversionContext,
): CanonicalLink {
  const title = node.getTitle();
  return {
    type: 'link',
    href: node.getURL(),
    title: typeof title === 'string' && title !== '' ? title : null,
    ...(autoLink ? {autoLink: true} : {}),
    content: node
      .getChildren()
      .flatMap((child) => $inlineToCanonical(child, ctx)),
  };
}

function $imageToCanonical(
  node: ImageNode,
  ctx: CanonicalConversionContext,
): CanonicalImage {
  const assetId = node.getAssetId();
  const hash = ctx.assets(assetId);
  const sha256 = typeof hash === 'string' && hash !== '' ? hash : null;

  if (sha256 === null && ctx.requireAssetHashes) {
    throw new CanonicalMissingAssetHashError(assetId);
  }

  return {
    type: 'image',
    assetId,
    alt: node.getAlt(),
    width: node.getWidth(),
    height: node.getHeight(),
    sha256,
    assetStatus: sha256 === null ? 'missing' : 'present',
  };
}

/**
 * Convert one Lexical inline node into canonical inline tokens. Element nodes
 * with inline content (links, unknown inline elements) are flattened in order.
 */
export function $inlineToCanonical(
  node: LexicalNode,
  ctx: CanonicalConversionContext,
): CanonicalInline[] {
  // TabNode extends TextNode, so it must be recognized before the text case.
  if (node.getType() === 'tab') {
    return [{type: 'tab'}];
  }
  if ($isTextNode(node)) {
    const marks = formatNames(node.getFormat());
    return [
      {
        type: 'text',
        text: normalizeText(node.getTextContent()),
        ...(marks.length > 0 ? {marks} : {}),
      },
    ];
  }
  if ($isLineBreakNode(node)) {
    return [{type: 'linebreak'}];
  }
  if ($isAutoLinkNode(node)) {
    return [$linkToCanonical(node, true, ctx)];
  }
  if ($isLinkNode(node)) {
    return [$linkToCanonical(node, false, ctx)];
  }
  if ($isImageNode(node)) {
    return [$imageToCanonical(node, ctx)];
  }
  if ($isMentionNode(node)) {
    return [{type: 'mention', id: node.getId(), label: node.getLabel()}];
  }
  if ($isHostAnchorNode(node)) {
    return [
      {
        type: 'anchor',
        anchorType: node.getAnchorType(),
        ref: node.getRef(),
        label: node.getLabel(),
        display: 'inline',
      },
    ];
  }
  if ($isElementNode(node)) {
    return node
      .getChildren()
      .flatMap((child) => $inlineToCanonical(child, ctx));
  }

  return [
    {
      type: 'unknown',
      nodeType: node.getType(),
      meta: {lexical: node.exportJSON()},
    },
  ];
}

/**
 * Rebuild one Lexical inline node from a canonical token. Unknown tokens fail
 * loudly instead of being silently dropped from a document.
 */
export function $inlineFromCanonical(
  inline: CanonicalInline,
  _ctx: CanonicalConversionContext,
): LexicalNode {
  switch (inline.type) {
    case 'text': {
      const node = $createTextNode(inline.text);
      return node.setFormat(maskForMarks(inline.marks ?? []));
    }
    case 'linebreak':
      return $createLineBreakNode();
    case 'tab':
      return $createTabNode();
    case 'link': {
      const node =
        inline.autoLink === true
          ? $createAutoLinkNode(inline.href)
          : $createLinkNode(inline.href);
      node.setTitle(inline.title);
      for (const child of inline.content) {
        node.append($inlineFromCanonical(child, _ctx));
      }
      return node;
    }
    case 'image':
      return $createImageNode(
        inline.assetId,
        inline.alt ?? '',
        inline.width ?? null,
        inline.height ?? null,
      );
    case 'mention':
      return $createMentionNode({id: inline.id, label: inline.label});
    case 'anchor':
      return $createHostAnchorNode({
        anchorType: inline.anchorType,
        ref: inline.ref,
        label: inline.label,
        display: 'inline',
      });
    case 'unknown':
      throw new CanonicalUnsupportedNodeError(
        inline.nodeType,
        'unknown canonical inline',
      );
    default: {
      const type = (inline as {type?: unknown}).type;
      throw new CanonicalUnsupportedNodeError(
        typeof type === 'string' ? type : String(type),
      );
    }
  }
}
