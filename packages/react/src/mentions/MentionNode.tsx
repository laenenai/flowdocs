import {
  $getDocument,
  $createTextNode,
  DecoratorNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedLexicalNode,
  type SerializedPartial,
  type Spread,
} from 'lexical';
import {
  Component,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';

import {useMentionsConfig} from './MentionsContext';
import type {MentionPayload} from './types';

export const MENTION_TYPE = 'mention';
export const MENTION_NODE_VERSION = 1;
export const MAX_MENTION_ID_LENGTH = 256;
export const MAX_MENTION_LABEL_LENGTH = 300;

const CONTROL_OR_LINE_BREAK = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** The JSON stored in a collaborative document for a mention. */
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
 * Validates an untrusted payload. A mention with an empty id or a label that
 * cannot be shown safely is not a mention; callers degrade it to text so a
 * hostile import can neither forge an identity nor corrupt the document.
 */
export function normalizeMentionPayload(
  input: unknown,
): MentionPayload | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const id = readString(record.id);
  const label = readString(record.label);
  if (id === null || label === null) {
    return null;
  }
  const trimmedId = id.trim();
  const trimmedLabel = label.trim();
  if (trimmedId === '' || trimmedId.length > MAX_MENTION_ID_LENGTH) {
    return null;
  }
  if (CONTROL_OR_LINE_BREAK.test(trimmedId)) {
    return null;
  }
  if (trimmedLabel === '') {
    return null;
  }
  return {
    id,
    label: label.slice(0, MAX_MENTION_LABEL_LENGTH),
  };
}

/** The safest plain-text form of a mention that failed validation. */
function mentionFallbackText(input: unknown): string {
  if (typeof input !== 'object' || input === null) {
    return '';
  }
  const record = input as Record<string, unknown>;
  const id = readString(record.id)?.trim() ?? '';
  const label = readString(record.label)?.slice(0, MAX_MENTION_LABEL_LENGTH) ?? '';
  const text = label.trim() !== '' ? label : id !== '' ? `@${id}` : '';
  return text.replace(CONTROL_OR_LINE_BREAK, ' ');
}

type MentionErrorBoundaryProps = {
  children: ReactNode;
  fallback: ReactNode;
};

type MentionErrorBoundaryState = {
  failed: boolean;
};

/** A broken host renderer must never take down the editable document. */
class MentionErrorBoundary extends Component<
  MentionErrorBoundaryProps,
  MentionErrorBoundaryState
> {
  state: MentionErrorBoundaryState = {failed: false};

  static getDerivedStateFromError(): MentionErrorBoundaryState {
    return {failed: true};
  }

  componentDidCatch(): void {
    // The host owns error reporting; the editor only guarantees the label.
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function MentionLabel({
  className,
  label,
  onClick,
}: {
  className: string;
  label: string;
  onClick?: (event: ReactMouseEvent<HTMLElement>) => void;
}): JSX.Element {
  if (onClick === undefined) {
    return <span className={className}>{label}</span>;
  }
  return (
    <button
      className={className}
      onClick={onClick}
      onMouseDown={(event) => event.preventDefault()}
      tabIndex={-1}
      type="button"
    >
      {label}
    </button>
  );
}

export function MentionRenderer({
  mention,
}: {
  mention: MentionPayload;
}): JSX.Element {
  const config = useMentionsConfig();
  const fallback = <MentionLabel className="lce-mention-label" label={mention.label} />;
  if (config?.render === undefined && config?.onOpen === undefined) {
    return fallback;
  }
  if (config?.render !== undefined) {
    const HostMention = config.render;
    return (
      <MentionErrorBoundary fallback={fallback}>
        <HostMention mention={mention} />
      </MentionErrorBoundary>
    );
  }
  return (
    <MentionLabel
      className="lce-mention-label lce-mention-label--action"
      label={mention.label}
      onClick={() => config.onOpen?.(mention)}
    />
  );
}

/**
 * An inline, non-editable reference to a person. The document stores an
 * opaque id and the label shown at insert time; the host resolves the id to
 * a profile, avatar, or notification target at render time.
 */
export class MentionNode extends DecoratorNode<JSX.Element> {
  __id: string;
  __label: string;

  static getType(): string {
    return MENTION_TYPE;
  }

  static clone(node: MentionNode): MentionNode {
    return new MentionNode(node.__id, node.__label, node.__key);
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedMentionNode>,
  ): MentionNode | LexicalNode {
    const normalized = normalizeMentionPayload(serializedNode);
    if (normalized === null) {
      return $createTextNode(mentionFallbackText(serializedNode));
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

  constructor(id = '', label = '', key?: NodeKey) {
    super(key);
    this.__id = id;
    this.__label = label;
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

  decorate(): JSX.Element {
    return <MentionRenderer mention={this.getPayload()} />;
  }

  isInline(): true {
    return true;
  }

  getTextContent(): string {
    return this.__label;
  }

  getPayload(): MentionPayload {
    const latest = this.getLatest();
    return {id: latest.__id, label: latest.__label};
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
