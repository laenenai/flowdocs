import {INSERT_HORIZONTAL_RULE_COMMAND} from '@lexical/extension';
import {
  INSERT_CHECK_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  ListNode,
  REMOVE_LIST_COMMAND,
} from '@lexical/list';
import {
  $createHeadingNode,
  $createQuoteNode,
} from '@lexical/rich-text';
import {$setBlocksType} from '@lexical/selection';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {$getNearestNodeOfType} from '@lexical/utils';
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  type LexicalEditor,
} from 'lexical';

import {INSERT_ANCHOR_COMMAND} from '../anchors/HostAnchorPlugin';
import {INSERT_IMAGE_COMMAND} from '../assets/ImageUploadPlugin';
import type {BlockMenuKind} from '../BlockMenu';

type BlockKind =
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'quote'
  | 'bullet'
  | 'number'
  | 'check';

type ListKind = 'bullet' | 'number' | 'check';

export type BlockMenuCommandKind = BlockMenuKind | 'divider' | 'image' | 'anchor';

function isListKind(kind: BlockMenuKind): kind is ListKind {
  return kind === 'bullet' || kind === 'number' || kind === 'check';
}

/** Turn the selected blocks into a paragraph, heading, or quote. */
export function applyBlockKind(
  editor: LexicalEditor,
  kind: Exclude<BlockKind, ListKind>,
): void {
  editor.update(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) {
      return;
    }

    if (kind === 'paragraph') {
      $setBlocksType(selection, () => $createParagraphNode());
    } else if (kind === 'quote') {
      $setBlocksType(selection, () => $createQuoteNode());
    } else {
      $setBlocksType(selection, () => $createHeadingNode(kind));
    }
  });
}

/**
 * Insert a 3×3 table at the selection. Inside a list the table moves to a
 * paragraph after the list so it does not become a list child.
 */
export function insertTableAtSelection(
  editor: LexicalEditor,
  dimensions: {rows: number; columns: number} = {rows: 3, columns: 3},
): void {
  editor.update(
    () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        const list = $getNearestNodeOfType(selection.anchor.getNode(), ListNode);
        if (list !== null) {
          const paragraph = $createParagraphNode();
          list.insertAfter(paragraph);
          paragraph.select();
        }
      }
      editor.dispatchCommand(INSERT_TABLE_COMMAND, {
        columns: String(dimensions.columns),
        rows: String(dimensions.rows),
      });
    },
    {discrete: true},
  );
}

/** Insert plain text at the caret, used by host slash commands. */
export function insertTextAtSelection(
  editor: LexicalEditor,
  text: string,
): void {
  editor.update(
    () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        selection.insertText(text);
      }
    },
    {discrete: true},
  );
  editor.focus();
}

/**
 * Apply one slash-menu choice. Shared block conversions come from the same
 * helpers the toolbar uses, so the two entry points cannot drift.
 */
export function applyBlockMenuKind(
  editor: LexicalEditor,
  kind: BlockMenuCommandKind,
): void {
  if (kind === 'divider') {
    editor.dispatchCommand(INSERT_HORIZONTAL_RULE_COMMAND, undefined);
    return;
  }
  if (kind === 'table') {
    insertTableAtSelection(editor);
    return;
  }
  if (kind === 'image') {
    editor.dispatchCommand(INSERT_IMAGE_COMMAND, undefined);
    return;
  }
  if (kind === 'anchor') {
    editor.dispatchCommand(INSERT_ANCHOR_COMMAND, 'inline');
    return;
  }
  if (isListKind(kind)) {
    editor.dispatchCommand(
      kind === 'bullet'
        ? INSERT_UNORDERED_LIST_COMMAND
        : kind === 'number'
          ? INSERT_ORDERED_LIST_COMMAND
          : INSERT_CHECK_LIST_COMMAND,
      undefined,
    );
    return;
  }

  // A heading nested inside a list item is invalid. Unwind the list first,
  // matching the toolbar's behaviour.
  const inList = editor.getEditorState().read(() => {
    const selection = $getSelection();
    return (
      $isRangeSelection(selection) &&
      $getNearestNodeOfType(selection.anchor.getNode(), ListNode) !== null
    );
  });
  if (inList) {
    editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
  }
  applyBlockKind(editor, kind);
}
