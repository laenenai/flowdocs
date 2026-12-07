import {
  type MdastExportHandler,
  MdastExtension,
} from '@lexical/mdast';
import {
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

export const MENTION_TYPE = 'mention';
export const MENTION_NODE_VERSION = 1;

/**
 * Permissive server-side limits: they accept any document written through the
 * client caps while still rejecting hostile payloads.
 */
export const MAX_MENTION_ID_LENGTH = 4096;
export const MAX_MENTION_LABEL_LENGTH = 4096;

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

export type MentionPayload = {
  id: string;
  label: string;
};

export type SerializedMentionNode = Spread<
  {
    id: string;
    label: string;
  },
  SerializedLexicalNode
>;

function readString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Structural validation for untrusted JSON imports. Returns null for an
 * unsafe payload; callers fall back to plain text instead of letting a
 * hostile id reach a host renderer.
 */
export function normalizeMentionPayload(input: {
  id: unknown;
  label: unknown;
}): MentionPayload | null {
  const id = readString(input.id);
  const label = readString(input.label);
  if (id === null || label === null) {
    return null;
  }
  if (
    id.trim() === '' ||
    id.length > MAX_MENTION_ID_LENGTH ||
    CONTROL_OR_LINE_BREAK.test(id)
  ) {
    return null;
  }
  if (
    label.trim() === '' ||
    label.length > MAX_MENTION_LABEL_LENGTH ||
    CONTROL_OR_LINE_BREAK.test(label)
  ) {
    return null;
  }
  return {id, label};
}

function mentionFallbackText(input: {
  id: unknown;
  label: unknown;
}): string {
  const id = readString(input.id)?.trim() ?? '';
  const label = readString(input.label)?.slice(0, MAX_MENTION_LABEL_LENGTH) ?? '';
  const text =
    label.trim() !== ''
      ? label
      : id !== ''
        ? `@${id}`
        : '';
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ');
}

/**
 * Server-side twin of the React mention node. It stores the same JSON and
 * renders nothing: the headless editor only needs it for parsing, history,
 * Markdown, and Yjs synchronization.
 */
export class MentionNode extends DecoratorNode<null> {
  __id: string;
  __label: string;

  $config() {
    return this.config(MENTION_TYPE, {extends: DecoratorNode});
  }

  constructor(id = '', label = '', key?: NodeKey) {
    super(key);
    this.__id = id;
    this.__label = label;
  }

  static getType(): string {
    return MENTION_TYPE;
  }

  static clone(node: MentionNode): MentionNode {
    return new MentionNode(node.__id, node.__label, node.__key);
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedMentionNode>,
  ): MentionNode | LexicalNode {
    const normalized = normalizeMentionPayload({
      id: serializedNode.id,
      label: serializedNode.label,
    });
    if (normalized === null) {
      return $createTextNode(
        mentionFallbackText({
          id: serializedNode.id,
          label: serializedNode.label,
        }),
      );
    }
    return $createMentionNode(normalized);
  }

  exportJSON(compact?: false): SerializedMentionNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedMentionNode>;
  exportJSON(_compact = false): SerializedPartial<SerializedMentionNode> {
    return {
      type: MENTION_TYPE,
      version: MENTION_NODE_VERSION,
      id: this.__id,
      label: this.__label,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    const element = $getDocument().createElement('span');
    element.className = 'lce-mention';
    element.contentEditable = 'false';
    element.setAttribute('data-mention-id', this.__id);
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
    return this.__label;
  }

  getId(): string {
    return this.getLatest().__id;
  }

  getLabel(): string {
    return this.getLatest().__label;
  }
}

export function $createMentionNode(payload: MentionPayload): MentionNode {
  return new MentionNode(payload.id, payload.label);
}

export function $isMentionNode(
  node: LexicalNode | null | undefined,
): node is MentionNode {
  return node instanceof MentionNode;
}

/**
 * Markdown carries the visible label only: an import cannot reconstruct an
 * opaque identity, and inventing one would be worse than losing the link.
 */
const $exportMention: MdastExportHandler<MentionNode> = (node) => ({
  type: 'text',
  value: `@${node.getLabel()}`,
});

export function createMentionNodeExtension() {
  return defineExtension({
    dependencies: [
      configExtension(MdastExtension, {
        exportRules: [{$export: $exportMention, type: MentionNode}],
      }),
    ],
    name: '@lexical-collab/Mention',
    nodes: () => [MentionNode],
  });
}

/** Default server extension used by the headless editor and Markdown. */
export const MentionNodeExtension = createMentionNodeExtension();
