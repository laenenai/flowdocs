import {$defaultIsIdentifiedBlock} from '@lexical/extension';
import {
  $applyNodeReplacement,
  $isDecoratorNode,
  $isElementNode,
  $isRootNode,
  $isTextNode,
  defineExtension,
  ElementNode,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedElementNode,
  type SerializedPartial,
  type Spread,
} from 'lexical';

export const SECTION_NODE_TYPE = 'section';
export const SECTION_NODE_VERSION = 1;

export type SerializedSectionNode = Spread<
  {
    type: 'section';
    version: 1;
    sectionKey: string;
    label: string;
    instructions: string | null;
  },
  SerializedElementNode
>;

export type SectionNodePayload = {
  sectionKey: string;
  label: string;
  instructions?: string | null;
};

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readInstructions(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Server-side twin of the React section node. It stores exactly the same JSON
 * and renders only a detached element: the headless editor needs the node for
 * parsing, Yjs synchronization, traversal, and schema-2 seeding, but never
 * mounts it in a document.
 */
export class SectionNode extends ElementNode {
  __sectionKey: string;
  __label: string;
  __instructions: string | null;

  $config() {
    return this.config(SECTION_NODE_TYPE, {
      children: 'block',
      extends: ElementNode,
    });
  }

  constructor(
    sectionKey = '',
    label = '',
    instructions: string | null = null,
    key?: NodeKey,
  ) {
    super(key);
    this.__sectionKey = sectionKey;
    this.__label = label;
    this.__instructions = instructions;
  }

  static clone(node: SectionNode): SectionNode {
    return new SectionNode(
      node.__sectionKey,
      node.__label,
      node.__instructions,
      node.__key,
    );
  }

  static importJSON(
    serializedNode: SerializedPartial<SerializedSectionNode>,
  ): SectionNode {
    return $createSectionNode({
      sectionKey: readString(serializedNode.sectionKey),
      label: readString(serializedNode.label),
      instructions: readInstructions(serializedNode.instructions),
    });
  }

  exportJSON(compact?: false): SerializedSectionNode;
  exportJSON(compact: boolean): SerializedPartial<SerializedSectionNode>;
  exportJSON(compact = false): SerializedPartial<SerializedSectionNode> {
    return {
      ...super.exportJSON(compact),
      type: SECTION_NODE_TYPE,
      version: SECTION_NODE_VERSION,
      sectionKey: this.__sectionKey,
      label: this.__label,
      instructions: this.__instructions,
    };
  }

  createDOM(_config: EditorConfig): HTMLElement {
    // The headless editor has no DOM. Tests and the server projection only
    // read the editor state, so a detached placeholder is enough.
    if (typeof document === 'undefined') {
      return {} as HTMLElement;
    }
    const element = document.createElement('section');
    element.className = 'lce-section';
    element.setAttribute('data-section-key', this.__sectionKey);
    return element;
  }

  updateDOM(): false {
    return false;
  }

  canContain(node: LexicalNode): boolean {
    return !$isTextNode(node) && !$isSectionNode(node) && !node.isInline();
  }

  collapseAtStart(): boolean {
    return false;
  }

  canBeEmpty(): boolean {
    return true;
  }

  getSectionKey(): string {
    return this.getLatest().__sectionKey;
  }

  getLabel(): string {
    return this.getLatest().__label;
  }

  getInstructions(): string | null {
    return this.getLatest().__instructions;
  }
}

export function $createSectionNode(input: SectionNodePayload): SectionNode {
  return $applyNodeReplacement(
    new SectionNode(
      input.sectionKey,
      input.label,
      input.instructions ?? null,
    ),
  );
}

export function $isSectionNode(node: unknown): node is SectionNode {
  return node instanceof SectionNode;
}

/**
 * The block-id predicate shared by both editors. The section wrapper is
 * structural and must never be addressed as a block; every other non-inline
 * block container is addressable. Lexical models table, row, and cell nodes as
 * shadow roots, so shadow-root status does not exclude a canonical block.
 */
export function $isIdentifiedBlock(node: LexicalNode): boolean {
  if ($isSectionNode(node) || $isRootNode(node)) {
    return false;
  }
  if ($defaultIsIdentifiedBlock(node)) {
    return true;
  }
  return ($isElementNode(node) || $isDecoratorNode(node)) && !node.isInline();
}

export const SectionNodeExtension = defineExtension({
  name: '@lexical-collab/Section',
  nodes: () => [SectionNode],
});
