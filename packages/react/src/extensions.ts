import {
  BlockIdExtension,
  HorizontalRuleExtension,
} from '@lexical/extension';
import {HistoryExtension} from '@lexical/history';
import {AutoLinkNode, LinkExtension} from '@lexical/link';
import {CheckListExtension, ListExtension} from '@lexical/list';
import {MarkStateExtension} from '@lexical/mark';
import {RichTextExtension} from '@lexical/rich-text';
import {TableExtension} from '@lexical/table';
import {
  configExtension,
  defineExtension,
  type AnyLexicalExtension,
  type EditorThemeClasses,
} from 'lexical';
import {ImageNode} from './assets/ImageNode';
import {HostAnchorNode} from './anchors/HostAnchorNode';
import {MentionNode} from './mentions/MentionNode';
import {registerTypedAutoLink} from './writing/autoLink';
import {
  $isIdentifiedBlock,
  SectionNodeExtension,
} from './sections/SectionNode';

/**
 * All editor classes are namespaced with `lce-` so the package can be dropped
 * into a host page without its styles colliding with existing rules.
 */
export const editorTheme: EditorThemeClasses = {
  collaboration: {
    cursor: 'lce-cursor',
    cursorName: 'lce-cursor-name',
    selection: 'lce-cursor-selection',
    selectionBg: 'lce-cursor-selection-bg',
  },
  heading: {
    h1: 'lce-heading lce-heading-h1',
    h2: 'lce-heading lce-heading-h2',
    h3: 'lce-heading lce-heading-h3',
    h4: 'lce-heading lce-heading-h4',
    h5: 'lce-heading lce-heading-h5',
    h6: 'lce-heading lce-heading-h6',
  },
  link: 'lce-link',
  mark: 'lce-comment-mark',
  markOverlap: 'lce-comment-mark-overlap',
  list: {
    checklist: 'lce-list lce-list-check',
    listitem: 'lce-list-item',
    listitemChecked: 'lce-list-item-checked',
    listitemUnchecked: 'lce-list-item-unchecked',
    nested: {
      list: 'lce-list lce-list-nested',
      listitem: 'lce-list-item',
    },
    ol: 'lce-list lce-list-ol',
    ul: 'lce-list lce-list-ul',
  },
  horizontalrule: 'lce-horizontal-rule',
  paragraph: 'lce-paragraph',
  quote: 'lce-quote',
  table: 'lce-table',
  tableCell: 'lce-table-cell',
  tableCellHeader: 'lce-table-cell lce-table-cell-header',
  tableFrozenColumn: 'lce-table-frozen-column',
  tableFrozenRow: 'lce-table-frozen-row',
  tableRowStriping: 'lce-table-row-striping',
  tableRow: 'lce-table-row',
  tableScrollableWrapper: 'lce-table-scrollable',
  tableSelected: 'lce-table-selected',
  tableSelection: 'lce-table-selection',
  text: {
    bold: 'lce-text-bold',
    code: 'lce-text-code',
    italic: 'lce-text-italic',
    strikethrough: 'lce-text-strikethrough',
    underline: 'lce-text-underline',
  },
};

/**
 * Registers the encrypted image decorator. The host supplies the asset adapter
 * at runtime; the node itself is always registered so documents containing
 * images can be opened (and render an unavailable placeholder) without one.
 */
export const ImageExtension = defineExtension({
  name: 'flowdoc/Image',
  nodes: () => [ImageNode],
});

/**
 * Registers the host anchor decorator even when no host config is supplied, so
 * documents containing anchors can be opened and show their stored labels.
 */
export const HostAnchorExtension = defineExtension({
  name: 'flowdoc/HostAnchor',
  nodes: () => [HostAnchorNode],
});

/**
 * Registers the auto-link node. The transform only links text the writer is
 * typing, so opening or approving a document never rewrites existing URLs.
 */
export const AutoLinkNodeExtension = defineExtension({
  name: 'flowdoc/AutoLink',
  nodes: () => [AutoLinkNode],
});

/** Registers the inline mention node even when the host has no directory. */
export const MentionExtension = defineExtension({
  name: 'flowdoc/Mention',
  nodes: () => [MentionNode],
});

/**
 * The single root extension used by the public component. MarkState and
 * BlockId are registered for future comment / block-gutter integrations even
 * though this package does not render UI for them yet.
 */
export const collaborativeEditorExtension = defineExtension({
  dependencies: [
    RichTextExtension,
    // Keep undo stacks bounded in long editing sessions.
    configExtension(HistoryExtension, {maxDepth: 200}),
    ListExtension,
    CheckListExtension,
    LinkExtension,
    AutoLinkNodeExtension,
    HorizontalRuleExtension,
    TableExtension,
    MarkStateExtension,
    configExtension(BlockIdExtension, {
      $isIdentifiedBlock,
    }),
    ImageExtension,
    HostAnchorExtension,
    MentionExtension,
    SectionNodeExtension,
  ],
  name: 'flowdoc',
  namespace: 'flowdoc',
  register: registerTypedAutoLink,
  theme: editorTheme,
});

/**
 * Builds the root extension the public component hands to Lexical's composer.
 * Hosts that supply no extensions keep the base extension as-is, so the
 * zero-configuration editor is identical to today's. Hosts that do get a
 * composed root whose dependencies are the base bundle followed by their
 * extensions; Lexical's builder flattens nested dependencies (nodes, theme,
 * and namespace all merge), so the built-in editor survives intact.
 *
 * The composed extension must stay stable across renders — the composer
 * recreates the editor when the root extension identity changes — so
 * `CollaborativeEditor` memoizes on the host's `extensions` array and hosts
 * should keep that array stable too.
 */
export function composeEditorExtension(
  extensions: readonly AnyLexicalExtension[] | undefined,
): AnyLexicalExtension {
  if (extensions === undefined || extensions.length === 0) {
    return collaborativeEditorExtension;
  }
  return defineExtension({
    dependencies: [collaborativeEditorExtension, ...extensions],
    name: 'flowdoc/composed',
  });
}
