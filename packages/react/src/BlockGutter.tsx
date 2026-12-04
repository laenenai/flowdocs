import {$getBlockId} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$getNodeMarkIDs} from '@lexical/mark';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {$createHeadingNode, $createQuoteNode} from '@lexical/rich-text';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {
  $createParagraphNode,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isElementNode,
  $isRangeSelection,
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
import {BlockMenu, type BlockMenuKind} from './BlockMenu';
import type {CommentThread} from './comments/types';

type BlockSnapshot = {
  key: string;
  blockId: string | null;
  threadIds: string[];
};

type GutterRow = BlockSnapshot & {
  top: number;
  height: number;
};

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
};

function $blockSnapshots(): BlockSnapshot[] {
  return $getRoot()
    .getChildren()
    .map((node) => {
      const threadIds = new Set<string>();
      const visit = (current: LexicalNode): void => {
        for (const id of $getNodeMarkIDs(current)) {
          threadIds.add(id);
        }
        if ($isElementNode(current)) {
          for (const child of current.getChildren()) {
            visit(child);
          }
        }
      };
      visit(node);
      return {
        blockId: $getBlockId(node),
        key: node.getKey(),
        threadIds: [...threadIds],
      };
    });
}

function $activeBlockKey(): string | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) {
    return null;
  }
  const root = $getRoot();
  let node: LexicalNode | null = selection.anchor.getNode();
  while (node !== null && node.getParent() !== root) {
    node = node.getParent();
  }
  return node?.getKey() ?? null;
}

/**
 * Notion-style block controls in the left margin. The gutter is an overlay so
 * it never enters the document model or the collaborative state.
 */
export function BlockGutter({
  threads,
  onHoverThread,
  onOpenThread,
}: BlockGutterProps): JSX.Element {
  const [editor] = useLexicalComposerContext();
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

    for (const snapshot of editor.getEditorState().read($blockSnapshots)) {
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
  }, [editor]);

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

  const insertBlockAfter = (key: string, kind: BlockMenuKind) => {
    if (kind === 'table') {
      editor.update(
        () => {
          const node = $getNodeByKey(key);
          if (!node || node.getParent() !== $getRoot()) {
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
        if (!node || node.getParent() !== $getRoot()) {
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
        if (!from || !to || from.getParent() !== $getRoot()) {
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

  const handleDragOver = (
    event: DragEvent<HTMLDivElement>,
    key: string,
  ) => {
    if (!dragKeyRef.current) {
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
    if (fromKey) {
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
        const threadIds = row.threadIds.filter((id) => unresolved.has(id));
        const visible =
          row.key === hoveredKey ||
          row.key === activeKey ||
          threadIds.length > 0;
        return (
          <div
            aria-hidden={visible ? undefined : true}
            className={`lce-block-gutter-row${
              visible ? ' lce-block-gutter-row--visible' : ''
            }`}
            data-block-id={row.blockId ?? undefined}
            key={row.key}
            onDragOver={(event) => handleDragOver(event, row.key)}
            onDrop={(event) => handleDrop(event, row.key)}
            onPointerEnter={() => setHoveredKey(row.key)}
            style={{height: row.height, top: row.top}}
          >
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
            {threadIds.length > 0 ? (
              <button
                aria-label={`${threadIds.length} open ${
                  threadIds.length === 1 ? 'comment' : 'comments'
                }`}
                className="lce-block-gutter-comment"
                onClick={() => {
                  onHoverThread?.(threadIds[0]);
                  onOpenThread?.(threadIds[0]);
                }}
                onPointerEnter={() => onHoverThread?.(threadIds[0])}
                onPointerLeave={() => onHoverThread?.(null)}
                title={`${threadIds.length} open ${
                  threadIds.length === 1 ? 'comment' : 'comments'
                }`}
                type="button"
              >
                {threadIds.length}
              </button>
            ) : null}
          </div>
        );
      })}
      {insertMenu !== null ? (
        <BlockMenu
          anchor={insertMenu.anchor}
          mode="insert"
          onClose={() => setInsertMenu(null)}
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
