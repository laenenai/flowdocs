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
  $isRootNode,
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
import {InfoPopover} from './sections/InfoPopover';
import {$isSectionNode} from './sections/SectionNode';
import {$walkDocumentBlocks} from './sections/walk';
import {
  $blockForNode,
  canEditSection,
  canMutateRange,
  isBlockLocked,
  sectionForNode,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from './sections/policy';
import type {CommentThread} from './comments/types';

type BlockSnapshot = {
  kind: 'block';
  key: string;
  blockId: string | null;
  sectionKey: string | null;
  threadIds: string[];
};

type SectionSnapshot = {
  kind: 'section';
  key: string;
  sectionKey: string;
  label: string;
  requiredMet: number | null;
  requiredTotal: number | null;
  writable: boolean;
  lockedCount: number;
};

type AddSnapshot = {
  kind: 'add';
  key: string;
  sectionKey: string;
  sectionNodeKey: string;
  label: string;
  targetKey: string | null;
};

type GutterSnapshot = BlockSnapshot | SectionSnapshot | AddSnapshot;

type GutterRow = GutterSnapshot & {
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
  /** Section policy from the requirements projection. */
  sections?: SectionPolicyMap;
  /** Live block lock and instruction state from the projection. */
  blocks?: BlockPolicyMap;
};

function threadIdsForNode(node: LexicalNode): string[] {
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
  return [...threadIds];
}

/**
 * Flattens the document into section header rows and their blocks. The section
 * wrapper is never a block row; it contributes a header row and an "Add block"
 * row at the end of a writable section. Stray root-level blocks render as flat
 * rows until the policy transform normalizes them.
 */
function $gutterSnapshots(
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): GutterSnapshot[] {
  const blocksBySection = new Map<string, BlockSnapshot[]>();
  const looseBlocks: BlockSnapshot[] = [];

  for (const {sectionKey, node} of $walkDocumentBlocks()) {
    const snapshot: BlockSnapshot = {
      blockId: $getBlockId(node),
      key: node.getKey(),
      kind: 'block',
      sectionKey,
      threadIds: threadIdsForNode(node),
    };
    if (sectionKey === null) {
      looseBlocks.push(snapshot);
    } else {
      const sectionBlocks = blocksBySection.get(sectionKey) ?? [];
      sectionBlocks.push(snapshot);
      blocksBySection.set(sectionKey, sectionBlocks);
    }
  }

  const snapshots: GutterSnapshot[] = [];
  for (const child of $getRoot().getChildren()) {
    if (!$isSectionNode(child)) {
      continue;
    }
    const sectionKey = child.getSectionKey();
    const policy = sections[sectionKey];
    const sectionBlocks = blocksBySection.get(sectionKey) ?? [];
    const lockedCount = sectionBlocks.filter(
      (block) => block.blockId !== null && blocks[block.blockId]?.locked === true,
    ).length;

    snapshots.push({
      key: child.getKey(),
      kind: 'section',
      label: child.getLabel(),
      lockedCount,
      requiredMet: policy?.requiredMet ?? null,
      requiredTotal: policy?.requiredTotal ?? null,
      sectionKey,
      writable: policy?.capabilities.write === true,
    });
    snapshots.push(...sectionBlocks);

    if (policy?.capabilities.write === true) {
      snapshots.push({
        key: `add:${child.getKey()}`,
        kind: 'add',
        label: policy.label,
        sectionKey,
        sectionNodeKey: child.getKey(),
        targetKey: sectionBlocks.at(-1)?.key ?? null,
      });
    }
  }

  snapshots.push(...looseBlocks);
  return snapshots;
}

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
 * Notion-style block controls in the left margin. The gutter is an overlay so
 * it never enters the document model or the collaborative state. When section
 * policy is supplied it renders section header rows, hides destructive
 * controls for locked/read-only blocks, and adds “Add block” at the end of
 * each writable section.
 */
export function BlockGutter({
  threads,
  onHoverThread,
  onOpenThread,
  sections,
  blocks,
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
      if (snapshot.kind === 'block') {
        const element = editor.getElementByKey(snapshot.key);
        if (!element) {
          continue;
        }
        const rect = element.getBoundingClientRect();
        elements.set(snapshot.key, element);
        if (snapshot.sectionKey !== null) {
          sectionBottoms.set(snapshot.sectionKey, rect.bottom - containerRect.top);
        }
        next.push({
          ...snapshot,
          height: rect.height,
          top: rect.top - containerRect.top,
        });
        continue;
      }

      if (snapshot.kind === 'section') {
        const sectionElement = editor.getElementByKey(snapshot.key);
        const header =
          sectionElement?.querySelector<HTMLElement>('.lce-section-header') ??
          sectionElement;
        if (!header) {
          continue;
        }
        const rect = header.getBoundingClientRect();
        elements.set(snapshot.key, header);
        sectionBottoms.set(snapshot.sectionKey, rect.bottom - containerRect.top);
        next.push({
          ...snapshot,
          height: rect.height,
          top: rect.top - containerRect.top,
        });
        continue;
      }

      next.push({
        ...snapshot,
        height: 24,
        top: sectionBottoms.get(snapshot.sectionKey) ?? 0,
      });
    }

    elementsRef.current = elements;
    setRows(next);
  }, [blocks, editor, sections]);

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
        if (!node || !$isBlockParent(parent)) {
          return;
        }
        if (!canEditSection(sections ?? {}, sectionForNode(node))) {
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

  const addBlockToSection = (
    sectionNodeKey: string,
    targetKey: string | null,
  ) => {
    editor.update(
      () => {
        const section = $getNodeByKey(sectionNodeKey);
        if (!section || !$isSectionNode(section)) {
          return;
        }
        if (!canEditSection(sections ?? {}, section.getSectionKey())) {
          return;
        }

        const paragraph = $createParagraphNode();
        if (targetKey !== null) {
          const target = $getNodeByKey(targetKey);
          if (target !== null && target.getParent() === section) {
            target.insertAfter(paragraph);
            paragraph.select();
            return;
          }
        }
        section.append(paragraph);
        paragraph.select();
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

  /**
   * Whether a drag would actually be accepted. Checking it on dragover keeps
   * the drop line off read-only sections and locked blocks instead of showing
   * an affordance that `moveBlock` will silently refuse.
   */
  const canDropOn = (fromKey: string, toKey: string): boolean => {
    const fromRow = rows.find((row) => row.key === fromKey);
    const toRow = rows.find((row) => row.key === toKey);
    if (fromRow?.kind !== 'block' || toRow?.kind !== 'block') {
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
  const activeSection =
    rows.find((row) => row.key === (hoveredKey ?? activeKey))?.sectionKey ?? null;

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
        if (row.kind === 'section') {
          const visible =
            row.key === hoveredKey ||
            row.key === activeKey ||
            row.sectionKey === activeSection;
          return (
            <div
              aria-hidden={visible ? undefined : true}
              className={`lce-block-gutter-row lce-block-gutter-row--section${
                visible ? ' lce-block-gutter-row--visible' : ''
              }${row.writable ? '' : ' lce-block-gutter-row--readonly'}`}
              data-readonly={row.writable ? undefined : 'true'}
              key={row.key}
              onPointerEnter={() => setHoveredKey(row.key)}
              style={{height: row.height, top: row.top}}
            >
              <span
                className="lce-block-gutter-section-label"
                title={row.label}
              >
                {row.label}
              </span>
              {row.requiredTotal !== null && row.requiredMet !== null ? (
                <span className="lce-block-gutter-section-progress">
                  {row.requiredMet}/{row.requiredTotal}
                </span>
              ) : null}
              {row.lockedCount > 0 ? (
                <span
                  className="lce-block-gutter-section-lock"
                  title={`${row.lockedCount} locked ${
                    row.lockedCount === 1 ? 'block' : 'blocks'
                  }`}
                >
                  {row.lockedCount}
                </span>
              ) : null}
            </div>
          );
        }

        if (row.kind === 'add') {
          return (
            <div
              className="lce-block-gutter-row lce-block-gutter-row--add lce-block-gutter-row--visible"
              key={row.key}
              onPointerEnter={() => setHoveredKey(row.key)}
              style={{height: row.height, top: row.top}}
            >
              <button
                aria-label={`Add block to ${row.label}`}
                className="lce-block-gutter-add"
                onClick={() => addBlockToSection(row.sectionNodeKey, row.targetKey)}
                tabIndex={0}
                title={`Add block to ${row.label}`}
                type="button"
              >
                Add block
              </button>
            </div>
          );
        }

        const threadIds = row.threadIds.filter((id) => unresolved.has(id));
        const editable = canEditSection(sections ?? {}, row.sectionKey);
        const locked = isBlockLocked(lockedBlockIds, row.blockId);
        const blockPolicy =
          row.blockId !== null ? blocks?.[row.blockId] : undefined;
        const hasInstructions =
          blockPolicy !== undefined &&
          blockPolicy.instructions !== null &&
          blockPolicy.instructions.trim() !== '';
        // Instruction rows stay visible so their info control is never a
        // hover-only, aria-hidden affordance for keyboard users.
        const visible =
          row.key === hoveredKey ||
          row.key === activeKey ||
          threadIds.length > 0 ||
          hasInstructions;

        return (
          <div
            aria-hidden={visible ? undefined : true}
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
            {hasInstructions && blockPolicy !== undefined ? (
              <InfoPopover
                className="lce-block-gutter-info"
                instructions={blockPolicy.instructions ?? ''}
                label={blockPolicy.label}
              />
            ) : null}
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
