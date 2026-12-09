import {$defaultIsIdentifiedBlock} from '@lexical/extension';
import {
  $applyNodeReplacement,
  $getDocument,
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
 * Builds the non-editable section chrome. The header sits outside Lexical's
 * managed children so the label and instruction control cannot be selected or
 * edited as document content.
 */
function createSectionHeader(
  document: Document,
  labelText: string,
  instructions: string | null,
  regionId: string,
  contentId: string,
): HTMLElement {
  const header = document.createElement('header');
  header.className = 'lce-section-header';
  header.contentEditable = 'false';
  // Programmatic focus target for read-only outline navigation.
  header.tabIndex = -1;

  // The view plugin owns the click behaviour and fold state. Keeping the
  // button in the non-editable header means it never enters the document.
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'lce-section-fold';
  fold.setAttribute('aria-expanded', 'true');
  fold.setAttribute('aria-controls', contentId);
  fold.setAttribute('aria-label', `Collapse ${labelText}`);
  fold.title = `Collapse ${labelText}`;
  // Lexical's mutation observer removes text added to this non-editable area
  // after createDOM, so render both glyphs now and let CSS pick one. The fold
  // plugin only toggles attributes after this point.
  for (const [state, glyph] of [
    ['expanded', '▾'],
    ['collapsed', '▸'],
  ] as const) {
    const icon = document.createElement('span');
    icon.className = `lce-section-fold-glyph lce-section-fold-glyph--${state}`;
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = glyph;
    fold.append(icon);
  }
  header.append(fold);

  const label = document.createElement('h2');
  label.className = 'lce-section-label';
  label.textContent = labelText;
  header.append(label);

  const summary = document.createElement('span');
  summary.className = 'lce-section-summary';
  summary.setAttribute('data-section-summary', '');
  header.append(summary);

  const blockCount = document.createElement('span');
  blockCount.className = 'lce-section-block-count';
  blockCount.setAttribute('data-section-block-count', '');
  header.append(blockCount);

  if (instructions !== null && instructions !== '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lce-section-info';
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-controls', regionId);
    button.setAttribute('aria-label', `About ${labelText}`);
    button.title = `About ${labelText}`;
    button.textContent = 'i';

    const region = document.createElement('div');
    region.id = regionId;
    region.className = 'lce-section-instructions';
    region.setAttribute('role', 'region');
    region.setAttribute('aria-label', `${labelText} instructions`);
    region.tabIndex = -1;
    region.hidden = true;
    region.textContent = instructions;

    const collapse = () => {
      button.setAttribute('aria-expanded', 'false');
      region.hidden = true;
    };

    button.addEventListener('click', (event) => {
      event.preventDefault();
      const expanded = button.getAttribute('aria-expanded') === 'true';
      button.setAttribute('aria-expanded', String(!expanded));
      region.hidden = expanded;
      if (!expanded) {
        region.focus();
      }
    });
    region.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        collapse();
        button.focus();
      }
    });

    header.append(button, region);
  }

  return header;
}

/**
 * A root-level structural container for one template section. It is not an
 * addressable block: membership is the live tree, and the wrapper carries the
 * section key instead of a block id.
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
    const document = $getDocument();
    const section = document.createElement('section');
    section.className = 'lce-section';
    section.setAttribute('data-section-key', this.__sectionKey);

    const content = document.createElement('div');
    content.className = 'lce-section-content';
    content.setAttribute('data-section-content', '');
    const contentId = `lce-section-content-${this.getKey()}`;
    content.id = contentId;

    section.append(
      createSectionHeader(
        document,
        this.__label,
        this.__instructions,
        `lce-section-instructions-${this.getKey()}`,
        contentId,
      ),
      content,
    );
    return section;
  }

  getDOMSlot(element: HTMLElement) {
    const content = element.querySelector<HTMLElement>(
      '[data-section-content]',
    );
    return content === null
      ? super.getDOMSlot(element)
      : super.getDOMSlot(element).withElement(content);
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
 * The block-id predicate shared with the headless editor. The section wrapper
 * is structural and must never be addressed as a block; every other non-inline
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
  name: 'flowdoc/Section',
  nodes: () => [SectionNode],
});
