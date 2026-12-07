import {
  $createHeadingNode,
  $createQuoteNode,
  HeadingNode,
  QuoteNode,
} from '@lexical/rich-text';
import {
  INSERT_CHECK_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  ListNode,
  REMOVE_LIST_COMMAND,
} from '@lexical/list';
import {formatUrl, LinkNode, TOGGLE_LINK_COMMAND} from '@lexical/link';
import {$setBlocksType} from '@lexical/selection';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {$getNearestNodeOfType} from '@lexical/utils';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  CAN_REDO_COMMAND,
  CAN_UNDO_COMMAND,
  COMMAND_PRIORITY_LOW,
  FORMAT_TEXT_COMMAND,
  mergeRegister,
  REDO_COMMAND,
  SELECTION_CHANGE_COMMAND,
  UNDO_COMMAND,
  type EditorState,
  type LexicalEditor,
  type TextFormatType,
} from 'lexical';
import {useEffect, useRef, useState, type JSX, type ReactNode} from 'react';
import {BlockMenu, type BlockMenuKind} from './BlockMenu';
import {useAssets} from './assets/AssetsContext';
import {INSERT_IMAGE_COMMAND} from './assets/ImageUploadPlugin';
import {useHostAnchorConfig} from './anchors/HostAnchorContext';
import {INSERT_ANCHOR_COMMAND} from './anchors/HostAnchorPlugin';
import {
  $canMutateSelection,
  type BlockPolicyMap,
  type BoundaryCommand,
  type SectionPolicyMap,
} from './sections/policy';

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

function isListKind(kind: BlockMenuKind): kind is ListKind {
  return kind === 'bullet' || kind === 'number' || kind === 'check';
}

type ToolbarState = {
  blockKind: BlockKind;
  bold: boolean;
  code: boolean;
  italic: boolean;
  link: boolean;
  strikethrough: boolean;
  underline: boolean;
};

const EMPTY_TOOLBAR_STATE: ToolbarState = {
  blockKind: 'paragraph',
  bold: false,
  code: false,
  italic: false,
  link: false,
  strikethrough: false,
  underline: false,
};

function readToolbarState(editorState: EditorState): ToolbarState {
  return editorState.read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) {
      return EMPTY_TOOLBAR_STATE;
    }

    const anchorNode = selection.anchor.getNode();
    const heading = $getNearestNodeOfType(anchorNode, HeadingNode);
    const quote = $getNearestNodeOfType(anchorNode, QuoteNode);
    const list = $getNearestNodeOfType(anchorNode, ListNode);
    const link = $getNearestNodeOfType(anchorNode, LinkNode);

    let listKind: ListKind | null = null;
    if (list !== null) {
      const listType = list.getListType();
      if (listType === 'bullet' || listType === 'number' || listType === 'check') {
        listKind = listType;
      }
    }

    const headingTag = heading?.getTag();
    const blockKind: BlockKind =
      headingTag === 'h1' || headingTag === 'h2' || headingTag === 'h3'
        ? headingTag
        : quote !== null
          ? 'quote'
          : listKind ?? 'paragraph';

    return {
      blockKind,
      bold: selection.hasFormat('bold'),
      code: selection.hasFormat('code'),
      italic: selection.hasFormat('italic'),
      link: link !== null,
      strikethrough: selection.hasFormat('strikethrough'),
      underline: selection.hasFormat('underline'),
    };
  });
}

function applyBlockKind(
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

function blockKindIcon(kind: BlockKind): string {
  switch (kind) {
    case 'h1':
      return 'H1';
    case 'h2':
      return 'H2';
    case 'h3':
      return 'H3';
    case 'quote':
      return '❝';
    case 'bullet':
      return '•';
    case 'number':
      return '1.';
    case 'check':
      return '☑';
    default:
      return '¶';
  }
}

type ToolbarButtonProps = {
  active?: boolean;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  label: string;
  onClick: () => void;
  title?: string;
};

function ToolbarButton({
  active,
  children,
  className,
  disabled,
  label,
  onClick,
  title,
}: ToolbarButtonProps): JSX.Element {
  const classes = [
    'lce-toolbar-button',
    active ? 'lce-toolbar-button--active' : null,
    className ?? null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      aria-label={label}
      aria-pressed={active}
      className={classes}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={(event) => {
        // Keep the editor selection while pressing a toolbar control.
        event.preventDefault();
      }}
      title={title ?? label}
      type="button"
    >
      {children}
    </button>
  );
}

export type ToolbarProps = {
  onAddComment?: () => void;
  readOnly?: boolean;
  /** Section policy, used to refuse toolbar mutations in protected content. */
  sections?: SectionPolicyMap;
  /** Live block locks, used with `sections` for the same preflight. */
  blocks?: BlockPolicyMap;
};

export function Toolbar({
  onAddComment,
  readOnly = false,
  sections,
  blocks,
}: ToolbarProps = {}): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const assets = useAssets();
  const anchors = useHostAnchorConfig();
  const [state, setState] = useState<ToolbarState>(EMPTY_TOOLBAR_STATE);
  const [canRedo, setCanRedo] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const blockTypeButtonRef = useRef<HTMLButtonElement | null>(null);
  const [blockMenuAnchor, setBlockMenuAnchor] = useState<{
    left: number;
    top: number;
  } | null>(null);

  /**
   * The toolbar's own preflight. Command guards catch dispatched mutations, but
   * block-type changes call `$setBlocksType` directly and table insertion moves
   * the selection first, so both must refuse before touching the tree.
   */
  const canMutateNow = (boundary: BoundaryCommand | null = null): boolean =>
    editor.getEditorState().read(() =>
      $canMutateSelection(sections ?? {}, blocks ?? {}, boundary),
    );

  useEffect(() => {
    const sync = (editorState: EditorState) => {
      setState(readToolbarState(editorState));
    };

    sync(editor.getEditorState());

    return mergeRegister(
      editor.registerUpdateListener(({editorState}) => {
        sync(editorState);
      }),
      editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        () => {
          sync(editor.getEditorState());
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        CAN_UNDO_COMMAND,
        (payload) => {
          setCanUndo(payload);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      editor.registerCommand(
        CAN_REDO_COMMAND,
        (payload) => {
          setCanRedo(payload);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
    );
  }, [editor]);

  const changeBlockKind = (kind: BlockMenuKind) => {
    setBlockMenuAnchor(null);
    if (!canMutateNow()) {
      return;
    }

    if (kind === 'table') {
      insertTable();
      return;
    }

    if (isListKind(kind)) {
      if (state.blockKind === kind) {
        editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
        return;
      }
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

    const wasList =
      state.blockKind === 'bullet' ||
      state.blockKind === 'number' ||
      state.blockKind === 'check';

    // Converting a list item straight to a heading produces invalid list
    // children. Unwind the list first, then let the normal block change run.
    if (wasList) {
      editor.dispatchCommand(REMOVE_LIST_COMMAND, undefined);
    }
    applyBlockKind(editor, kind);
  };

  const toggleTextFormat = (format: TextFormatType) => {
    if (!canMutateNow()) {
      return;
    }
    editor.dispatchCommand(FORMAT_TEXT_COMMAND, format);
  };

  const addLink = () => {
    if (!canMutateNow()) {
      return;
    }
    const input = window.prompt('Link URL');
    if (input === null) {
      return;
    }
    const trimmed = input.trim();
    if (trimmed.length === 0) {
      return;
    }
    editor.dispatchCommand(TOGGLE_LINK_COMMAND, formatUrl(trimmed));
  };

  const insertTable = () => {
    if (!canMutateNow()) {
      return;
    }
    editor.update(
      () => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) {
          // Inserting a table inside a list item produces an empty bullet
          // after the table. Put a paragraph after the list and select it
          // first, then insert the table at block level.
          const list = $getNearestNodeOfType(selection.anchor.getNode(), ListNode);
          if (list !== null) {
            const paragraph = $createParagraphNode();
            list.insertAfter(paragraph);
            paragraph.select();
          }
        }
        editor.dispatchCommand(INSERT_TABLE_COMMAND, {
          columns: '3',
          rows: '3',
        });
      },
      {discrete: true},
    );
  };

  return (
    <div aria-label="Formatting" className="lce-toolbar" role="toolbar">
      <div className="lce-toolbar-group">
        <ToolbarButton
          disabled={!canUndo}
          label="Undo"
          onClick={() => editor.dispatchCommand(UNDO_COMMAND, undefined)}
          title="Undo"
        >
          <span aria-hidden="true">↶</span>
        </ToolbarButton>
        <ToolbarButton
          disabled={!canRedo}
          label="Redo"
          onClick={() => editor.dispatchCommand(REDO_COMMAND, undefined)}
          title="Redo"
        >
          <span aria-hidden="true">↷</span>
        </ToolbarButton>
      </div>

      <div className="lce-toolbar-group">
        <button
          aria-expanded={blockMenuAnchor !== null}
          aria-haspopup="menu"
          aria-label="Block type"
          className="lce-toolbar-button lce-toolbar-block-type"
          onClick={(event) => {
            if (blockMenuAnchor !== null) {
              setBlockMenuAnchor(null);
              blockTypeButtonRef.current?.focus();
              return;
            }
            const rect = event.currentTarget.getBoundingClientRect();
            setBlockMenuAnchor({left: rect.left, top: rect.bottom + 4});
          }}
          onMouseDown={(event) => {
            // Keep the editor selection while opening the block menu.
            event.preventDefault();
          }}
          ref={blockTypeButtonRef}
          title="Block type"
          type="button"
        >
          <span aria-hidden="true" className="lce-toolbar-block-type-icon">
            {blockKindIcon(state.blockKind)}
          </span>
          <span className="lce-toolbar-block-type-label">Block type</span>
          <span aria-hidden="true" className="lce-toolbar-block-type-caret">
            ▾
          </span>
        </button>
      </div>

      <div className="lce-toolbar-group">
        <ToolbarButton
          active={state.bold}
          label="Bold"
          onClick={() => toggleTextFormat('bold')}
        >
          <strong>B</strong>
        </ToolbarButton>
        <ToolbarButton
          active={state.italic}
          label="Italic"
          onClick={() => toggleTextFormat('italic')}
        >
          <em>I</em>
        </ToolbarButton>
        <ToolbarButton
          active={state.underline}
          label="Underline"
          onClick={() => toggleTextFormat('underline')}
        >
          <span className="lce-toolbar-underline">U</span>
        </ToolbarButton>
        <ToolbarButton
          active={state.strikethrough}
          label="Strikethrough"
          onClick={() => toggleTextFormat('strikethrough')}
        >
          <span className="lce-toolbar-strikethrough">S</span>
        </ToolbarButton>
        <ToolbarButton
          active={state.code}
          label="Inline code"
          onClick={() => toggleTextFormat('code')}
        >
          <span className="lce-toolbar-code">&lt;/&gt;</span>
        </ToolbarButton>
      </div>

      <div className="lce-toolbar-group">
        <ToolbarButton
          active={state.link}
          label="Add link"
          onClick={addLink}
        >
          <span aria-hidden="true">↗</span>
        </ToolbarButton>
        <ToolbarButton
          disabled={!state.link}
          label="Remove link"
          onClick={() => {
            if (canMutateNow()) {
              editor.dispatchCommand(TOGGLE_LINK_COMMAND, null);
            }
          }}
        >
          <span aria-hidden="true">⊘</span>
        </ToolbarButton>
        <ToolbarButton label="Insert 3 by 3 table" onClick={insertTable}>
          <span aria-hidden="true">▦</span>
        </ToolbarButton>
        {assets && !readOnly ? (
          <ToolbarButton
            label="Insert image"
            onClick={() => {
              if (canMutateNow()) {
                editor.dispatchCommand(INSERT_IMAGE_COMMAND, undefined);
              }
            }}
          >
            <span aria-hidden="true">🖼</span>
          </ToolbarButton>
        ) : null}
        {anchors && !readOnly ? (
          <>
            <ToolbarButton
              label="Insert anchor"
              onClick={() => {
                if (canMutateNow()) {
                  editor.dispatchCommand(INSERT_ANCHOR_COMMAND, 'inline');
                }
              }}
              title="Insert an inline host anchor"
            >
              <span aria-hidden="true">⚓</span>
            </ToolbarButton>
            <ToolbarButton
              label="Insert anchor block"
              onClick={() => {
                if (canMutateNow()) {
                  editor.dispatchCommand(INSERT_ANCHOR_COMMAND, 'block');
                }
              }}
              title="Insert a block host anchor"
            >
              <span aria-hidden="true">▤</span>
            </ToolbarButton>
          </>
        ) : null}
      </div>

      {onAddComment ? (
        <div className="lce-toolbar-group">
          <ToolbarButton
            label="Add comment"
            onClick={onAddComment}
            title="Comment on selected text"
          >
            <span aria-hidden="true">💬</span>
          </ToolbarButton>
        </div>
      ) : null}

      {blockMenuAnchor !== null ? (
        <BlockMenu
          anchor={blockMenuAnchor}
          mode="turn-into"
          onClose={() => setBlockMenuAnchor(null)}
          onSelect={(kind) => {
            changeBlockKind(kind);
            // Picking an item should leave the caret in the editor so the
            // user can keep typing.
            editor.focus();
          }}
          triggerRef={blockTypeButtonRef}
        />
      ) : null}
    </div>
  );
}
