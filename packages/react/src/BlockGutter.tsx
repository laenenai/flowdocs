import {$getBlockId} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$getNodeMarkIDs} from '@lexical/mark';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {$createHeadingNode, $createQuoteNode} from '@lexical/rich-text';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {
  $createParagraphNode,
  $createRangeSelection,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
  $isRootNode,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  type LexicalNode,
} from 'lexical';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type JSX,
} from 'react';
import {INSERT_HORIZONTAL_RULE_COMMAND} from '@lexical/extension';
import {useAssets} from './assets/AssetsContext';
import {INSERT_IMAGE_COMMAND} from './assets/ImageUploadPlugin';
import {BlockMenu, type BlockMenuKind} from './BlockMenu';
import {BlockStatusChip} from './sections/BlockStatusChip';
import {
  $gutterSnapshots,
  moveBlockBy,
  type GutterRow,
} from './sections/gutter';
import {$isSectionNode} from './sections/SectionNode';
import {
  $blockForNode,
  blockStatus,
  canEditSection,
  canMoveBetween,
  canMutateRange,
  isBlockLocked,
  sectionForNode,
  showInstructionHint,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from './sections/policy';
import type {CommentThread} from './comments/types';

type DropTarget = {
  key: string;
  position: 'before' | 'after';
};

export type BlockGutterProps = {
  /** Threads used to show an open-comment badge beside a block. */
  threads: CommentThread[];
  /** Highlight a thread while its badge is hovered. */
  onHoverThread?: (threadId: string | null) => void;
  /** Open the comments panel and focus a thread. */
  onOpenThread?: (threadId: string) => void;
  /** Section policy from the requirements projection. */
  sections?: SectionPolicyMap;
  /** Live block lock and instruction state from the projection. */
  blocks?: BlockPolicyMap;
  /** Hide the image upload action when the host editor is read-only. */
  readOnly?: boolean;
};

function $activeBlockKey(): string | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) {
    return null;
  }
  return $blockForNode(selection.anchor.getNode())?.getKey() ?? null;
}

function $isBlockParent(node: LexicalNode | null): boolean {
  return node !== null && ($isSectionNode(node) || $isRootNode(node));
}

/**
 * Writer-first block controls. The left rail carries the two verbs (`+` and
 * drag) on hover; the right lane carries one status chip for instructions and
 * open notes. The gutter is an overlay, so it never enters the document model
 * or the collaborative state.
 */
export function BlockGutter({
  threads,
  onHoverThread,
  onOpenThread,
  sections,
  blocks,
  readOnly = false,
}: BlockGutterProps): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const assets = useAssets();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const elementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const dragKeyRef = useRef<string | null>(null);
  const insertTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [rows, setRows] = useState<GutterRow[]>([]);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [insertMenu, setInsertMenu] = useState<{
    anchor: {left: number; top: number};
    key: string;
  } | null>(null);
  const [editorFocused, setEditorFocused] = useState(false);
  const [hintKey, setHintKey] = useState<string | null>(null);
  const [hintText, setHintText] = useState('');
  const hintElementRef = useRef<HTMLElement | null>(null);
  const hintMarginRef = useRef('');
  const lockedBlockIds = new Set(
    Object.values(blocks ?? {})
      .filter((blockPolicy) => blockPolicy.locked)
      .map((blockPolicy) => blockPolicy.blockId),
  );

  const setHoverFromTarget = useCallback((target: Node) => {
    for (const [key, element] of elementsRef.current) {
      if (element === target || element.contains(target)) {
        setHoveredKey(key);
        return;
      }
    }
    setHoveredKey(null);
  }, []);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const elements = new Map<string, HTMLElement>();
    const next: GutterRow[] = [];
    const sectionBottoms = new Map<string, number>();

    const snapshots = editor
      .getEditorState()
      .read(() => $gutterSnapshots(sections ?? {}, blocks ?? {}));

    for (const snapshot of snapshots) {
      if (snapshot.kind === 'empty') {
        const sectionElement = editor.getElementByKey(snapshot.sectionNodeKey);
        const content =
          sectionElement?.querySelector<HTMLElement>('[data-section-content]') ??
          sectionElement;
        if (!content) {
          continue;
        }
        const rect = content.getBoundingClientRect();
        next.push({
          ...snapshot,
          height: Math.max(rect.height, 22),
          top: rect.top - containerRect.top,
        });
        continue;
      }
      const element = editor.getElementByKey(snapshot.key);
      if (!element) {
        continue;
      }
      const rect = element.getBoundingClientRect();
      elements.set(snapshot.key, element);
      next.push({
        ...snapshot,
        height: rect.height,
        top: rect.top - containerRect.top,
      });
    }

    elementsRef.current = elements;
    setRows(next);

    const focused =
      activeKey === null ? undefined : next.find((row) => row.key === activeKey);
    const focusedBlock = focused?.kind === 'block' ? focused : undefined;
    const policy =
      focusedBlock?.blockId === null || focusedBlock?.blockId === undefined
        ? undefined
        : blocks?.[focusedBlock.blockId];
    const empty =
      focused === undefined
        ? false
        : editor.getEditorState().read(() => {
            const node = $getNodeByKey(focused!.key);
            return node === null ? false : node.getTextContent().trim() === '';
          });
    if (
      editorFocused &&
      focused !== undefined &&
      showInstructionHint(policy?.instructions ?? null, {empty, focused: true})
    ) {
      setHintKey(focused.key);
      setHintText(policy?.instructions?.trim() ?? '');
    } else {
      setHintKey(null);
      setHintText('');
    }
  }, [activeKey, blocks, editor, editorFocused, sections]);

  useEffect(() => {
    const root = editor.getRootElement();
    if (root === null) {
      return;
    }
    const onFocus = () => setEditorFocused(true);
    const onBlur = () => setEditorFocused(false);
    setEditorFocused(document.activeElement === root);
    root.addEventListener('focus', onFocus);
    root.addEventListener('blur', onBlur);
    return () => {
      root.removeEventListener('focus', onFocus);
      root.removeEventListener('blur', onBlur);
    };
  }, [editor]);

  useEffect(() => {
    if (hintKey === null) {
      return;
    }
    const element = elementsRef.current.get(hintKey);
    if (element === undefined) {
      return;
    }
    hintMarginRef.current = element.style.marginBottom;
    element.style.marginBottom = '26px';
    hintElementRef.current = element;
    return () => {
      element.style.marginBottom = hintMarginRef.current;
      if (hintElementRef.current === element) {
        hintElementRef.current = null;
      }
    };
  }, [hintKey]);

  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };

    schedule();

    const unregister = editor.registerUpdateListener(() => {
      const key = editor.getEditorState().read($activeBlockKey);
      setActiveKey(key);
      schedule();
    });

    const observer = new ResizeObserver(schedule);
    const container = containerRef.current;
    if (container) {
      observer.observe(container);
    }
    const rootElement = editor.getRootElement();
    if (rootElement) {
      observer.observe(rootElement);
    }

    const onPointerMove = (event: PointerEvent) => {
      setHoverFromTarget(event.target as Node);
    };
    const onPointerLeave = () => setHoveredKey(null);
    rootElement?.addEventListener('pointermove', onPointerMove);
    rootElement?.addEventListener('pointerleave', onPointerLeave);
    window.addEventListener('resize', schedule);

    return () => {
      cancelAnimationFrame(frame);
      unregister();
      observer.disconnect();
      rootElement?.removeEventListener('pointermove', onPointerMove);
      rootElement?.removeEventListener('pointerleave', onPointerLeave);
      window.removeEventListener('resize', schedule);
    };
  }, [editor, measure, setHoverFromTarget]);

  const insertImageAfter = (key: string) => {
    if (readOnly || assets === null) {
      return;
    }
    editor.update(
      () => {
        const node = $getNodeByKey(key);
        const parent = node?.getParent() ?? null;
        if (!node || parent === null || !$isBlockParent(parent)) {
          return;
        }
        if (!canEditSection(sections ?? {}, sectionForNode(node))) {
          return;
        }

        // Place an element-point selection immediately after the anchor. The
        // upload plugin's normal selection insertion then wraps the inline
        // image in its own block without modifying the anchor's contents.
        const selection = $createRangeSelection();
        const offset = node.getIndexWithinParent() + 1;
        selection.anchor.set(parent.getKey(), offset, 'element');
        selection.focus.set(parent.getKey(), offset, 'element');
        $setSelection(selection);
        editor.dispatchCommand(INSERT_IMAGE_COMMAND, undefined);
      },
      {discrete: true},
    );
  };

  const insertBlockAfter = (key: string, kind: BlockMenuKind) => {
    if (kind === 'table') {
      editor.update(
        () => {
          const node = $getNodeByKey(key);
          const parent = node?.getParent() ?? null;
          if (!node || !$isBlockParent(parent)) {
            return;
          }
          if (!canEditSection(sections ?? {}, sectionForNode(node))) {
            return;
          }
          // Insert the table at block level rather than inside a neighbouring
          // list item, mirroring the toolbar table button.
          const paragraph = $createParagraphNode();
          node.insertAfter(paragraph);
          paragraph.select();
          editor.dispatchCommand(INSERT_TABLE_COMMAND, {
            columns: '3',
            rows: '3',
          });
        },
        {discrete: true},
      );
      editor.focus();
      return;
    }

    editor.update(
      () => {
        const node = $getNodeByKey(key);
        const parent = node?.getParent() ?? null;
        if (!node || parent === null || !$isBlockParent(parent)) {
          return;
        }
        if (!canEditSection(sections ?? {}, sectionForNode(node))) {
          return;
        }

        if (kind === 'divider') {
          editor.dispatchCommand(INSERT_HORIZONTAL_RULE_COMMAND, undefined);
          return;
        }

        if (kind === 'bullet' || kind === 'number' || kind === 'check') {
          const list = $createListNode(kind);
          const item = $createListItemNode();
          list.append(item);
          node.insertAfter(list);
          item.selectStart();
          return;
        }

        const block =
          kind === 'paragraph'
            ? $createParagraphNode()
            : kind === 'quote'
              ? $createQuoteNode()
              : $createHeadingNode(kind);
        node.insertAfter(block);
        block.select();
      },
      {discrete: true},
    );
    editor.focus();
  };

  const moveBlock = (
    fromKey: string,
    toKey: string,
    position: DropTarget['position'],
  ) => {
    if (fromKey === toKey) {
      return;
    }
    editor.update(
      () => {
        const from = $getNodeByKey(fromKey);
        const to = $getNodeByKey(toKey);
        if (!from || !to) {
          return;
        }
        if (!$isBlockParent(from.getParent()) || !$isBlockParent(to.getParent())) {
          return;
        }

        // A move is structural: it changes the block's live section. Both the
        // source and target sections must be writable and the moved block must
        // not be locked, so a drag can never carry a locked block into a
        // permissive section.
        const fromBlockId = $getBlockId(from);
        const lockedBlockIds =
          fromBlockId !== null && blocks?.[fromBlockId]?.locked === true
            ? [fromBlockId]
            : [];
        const allowed = canMutateRange({
          lockedBlockIds,
          sections: sections ?? {},
          touched: [sectionForNode(from), sectionForNode(to)],
        });
        if (!allowed) {
          return;
        }

        from.remove();
        if (position === 'before') {
          to.insertBefore(from);
        } else {
          to.insertAfter(from);
        }
      },
      {discrete: true},
    );
    editor.focus();
  };

  const addFirstBlock = (sectionNodeKey: string) => {
    editor.update(
      () => {
        const section = $getNodeByKey(sectionNodeKey);
        if (section === null || !$isSectionNode(section)) {
          return;
        }
        if (!canEditSection(sections ?? {}, section.getSectionKey())) {
          return;
        }
        const paragraph = $createParagraphNode();
        section.append(paragraph);
        paragraph.select();
      },
      {discrete: true},
    );
    editor.focus();
  };

  useEffect(() => {
    const register = (
      command: typeof KEY_ARROW_UP_COMMAND,
      direction: -1 | 1,
    ) =>
      editor.registerCommand(
        command,
        (event: KeyboardEvent) => {
          if (!event.altKey) {
            return false;
          }
          const key = editor.getEditorState().read($activeBlockKey);
          if (key === null) {
            return false;
          }
          return moveBlockBy(
            editor,
            key,
            direction,
            sections ?? {},
            blocks ?? {},
          );
        },
        COMMAND_PRIORITY_HIGH,
      );
    const removeUp = register(KEY_ARROW_UP_COMMAND, -1);
    const removeDown = register(KEY_ARROW_DOWN_COMMAND, 1);
    return () => {
      removeUp();
      removeDown();
    };
  }, [blocks, editor, sections]);

  /**
   * Whether a drag would actually be accepted. Checking it on dragover keeps
   * the drop line off read-only sections and locked blocks instead of showing
   * an affordance that `moveBlock` will silently refuse.
   */
  const canDropOn = (fromKey: string, toKey: string): boolean => {
    const fromRow = rows.find((row) => row.key === fromKey);
    const toRow = rows.find((row) => row.key === toKey);
    if (
      fromRow === undefined ||
      fromRow.kind !== 'block' ||
      toRow === undefined ||
      toRow.kind !== 'block'
    ) {
      return false;
    }
    const fromBlockId = fromRow.blockId;
    const lockedBlockIdsForMove =
      fromBlockId !== null && isBlockLocked(lockedBlockIds, fromBlockId)
        ? [fromBlockId]
        : [];
    return canMutateRange({
      lockedBlockIds: lockedBlockIdsForMove,
      sections: sections ?? {},
      touched: [fromRow.sectionKey, toRow.sectionKey],
    });
  };

  const handleDragOver = (
    event: DragEvent<HTMLDivElement>,
    key: string,
  ) => {
    if (!dragKeyRef.current) {
      return;
    }
    if (!canDropOn(dragKeyRef.current, key)) {
      setDropTarget(null);
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    const rect = event.currentTarget.getBoundingClientRect();
    const position =
      event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    setDropTarget((current) =>
      current?.key === key && current.position === position
        ? current
        : {key, position},
    );
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>, key: string) => {
    event.preventDefault();
    const fromKey = dragKeyRef.current;
    const position = dropTarget?.position ?? 'before';
    dragKeyRef.current = null;
    setDropTarget(null);
    if (fromKey && canDropOn(fromKey, key)) {
      moveBlock(fromKey, key, position);
    }
  };

  const unresolved = new Set(
    threads.filter((thread) => !thread.resolved).map((thread) => thread.id),
  );
  const dropRow = dropTarget
    ? rows.find((row) => row.key === dropTarget.key) ?? null
    : null;
  return (
    <div className="lce-block-gutter" ref={containerRef}>
      {dropRow ? (
        <span
          className="lce-block-drop-line"
          style={{
            top:
              dropRow.top +
              (dropTarget?.position === 'after' ? dropRow.height : 0),
          }}
        />
      ) : null}
      {rows.map((row) => {
        if (row.kind === 'empty') {
          return (
            <div
              className="lce-block-gutter-row lce-block-gutter-row--empty"
              key={row.key}
              style={{height: row.height, top: row.top}}
            >
              <button
                className="lce-block-gutter-add"
                onClick={() => addFirstBlock(row.sectionNodeKey)}
                title={`Add the first block to ${row.label}`}
                type="button"
              >
                Add first block
              </button>
            </div>
          );
        }
        const editable = canEditSection(sections ?? {}, row.sectionKey);
        const locked = isBlockLocked(lockedBlockIds, row.blockId);
        const visible =
          row.key === hoveredKey ||
          row.key === activeKey ||
          insertMenu?.key === row.key;

        return (
          <div
            className={`lce-block-gutter-row${
              visible ? ' lce-block-gutter-row--visible' : ''
            }${locked ? ' lce-block-gutter-row--locked' : ''}`}
            data-block-id={row.blockId ?? undefined}
            data-locked={locked ? 'true' : undefined}
            key={row.key}
            onDragOver={(event) => handleDragOver(event, row.key)}
            onDrop={(event) => handleDrop(event, row.key)}
            onPointerEnter={() => setHoveredKey(row.key)}
            style={{height: row.height, top: row.top}}
          >
            <span className="lce-block-gutter-rail" aria-hidden={!visible}>
              {editable ? (
                <button
                  aria-expanded={insertMenu?.key === row.key}
                  aria-haspopup="menu"
                  aria-label="Insert block below"
                  className="lce-block-gutter-button"
                  onClick={(event) => {
                    if (insertMenu?.key === row.key) {
                      setInsertMenu(null);
                      insertTriggerRef.current?.focus();
                      return;
                    }
                    insertTriggerRef.current = event.currentTarget;
                    const rect = event.currentTarget.getBoundingClientRect();
                    setInsertMenu({
                      anchor: {left: rect.right + 6, top: rect.top},
                      key: row.key,
                    });
                  }}
                  onMouseDown={(event) => {
                    // Keep focus in the editor (or menu) so the trigger's click
                    // can toggle the menu without a focus-out closing it first.
                    event.preventDefault();
                  }}
                  tabIndex={-1}
                  title="Insert block below"
                  type="button"
                >
                  +
                </button>
              ) : null}
              {editable && !locked ? (
                <button
                  aria-label="Drag to move block"
                  className="lce-block-gutter-button lce-block-gutter-handle"
                  draggable
                  onDragEnd={() => {
                    dragKeyRef.current = null;
                    setDropTarget(null);
                  }}
                  onDragStart={(event) => {
                    dragKeyRef.current = row.key;
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('text/plain', row.key);
                  }}
                  tabIndex={-1}
                  title="Drag to move block"
                  type="button"
                >
                  ⠿
                </button>
              ) : null}
            </span>
          </div>
        );
      })}
      {rows.map((row) => {
        if (row.kind !== 'block') {
          return null;
        }
        const blockPolicy =
          row.blockId !== null ? blocks?.[row.blockId] : undefined;
        const threadIds = row.threadIds.filter((id) => unresolved.has(id));
        const status = blockStatus(blockPolicy, threadIds.length);
        if (status === 'none') {
          return null;
        }
        const notes = threadIds
          .map((id) => threads.find((thread) => thread.id === id))
          .filter((thread): thread is CommentThread => thread !== undefined)
          .map((thread) => ({
            author: thread.author.name,
            body: thread.body,
            id: thread.id,
          }));

        return (
          <div
            className="lce-block-status-lane"
            key={`status:${row.key}`}
            style={{top: row.top}}
          >
            <BlockStatusChip
              canMoveDown={row.canMoveDown}
              canMoveUp={row.canMoveUp}
              instructions={blockPolicy?.instructions ?? null}
              label={blockPolicy?.label ?? 'Block'}
              notes={notes}
              onMoveDown={() => moveBlockBy(editor, row.key, 1, sections ?? {}, blocks ?? {})}
              onMoveUp={() => moveBlockBy(editor, row.key, -1, sections ?? {}, blocks ?? {})}
              onOpenNote={(threadId) => {
                onHoverThread?.(threadId);
                onOpenThread?.(threadId);
              }}
            />
          </div>
        );
      })}
      {hintKey !== null && hintText !== ''
        ? (() => {
            const hintRow = rows.find((row) => row.key === hintKey);
            if (hintRow === undefined) {
              return null;
            }
            return (
              <div
                aria-hidden="true"
                className="lce-block-instruction-hint"
                style={{top: hintRow.top + hintRow.height + 2}}
              >
                {hintText}
              </div>
            );
          })()
        : null}
      {insertMenu !== null ? (
        <BlockMenu
          anchor={insertMenu.anchor}
          includeImage={assets !== null && !readOnly}
          mode="insert"
          onClose={() => setInsertMenu(null)}
          onInsertImage={() => {
            const key = insertMenu.key;
            setInsertMenu(null);
            insertImageAfter(key);
          }}
          onSelect={(kind) => {
            const key = insertMenu.key;
            setInsertMenu(null);
            insertBlockAfter(key, kind);
          }}
          triggerRef={insertTriggerRef}
        />
      ) : null}
    </div>
  );
}
