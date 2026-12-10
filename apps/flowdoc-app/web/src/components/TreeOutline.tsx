import { useEffect, useMemo, useRef, useState } from 'react';

import type { TreeSectionReviewState } from '../api/review';
import type { TreeNode } from '../api/trees';
import {
  computeDropDestination,
  isDraggableNode,
  type DropKind,
  type MoveDestination,
} from './dragDropTarget';
import { orderTreeNodes } from './treeOrder';

/**
 * Private drag type. The outline keeps identity in component state; setting
 * only this type prevents a drag released outside the outline (e.g. over the
 * Lexical document) from inserting the section id as text.
 */
const SECTION_DRAG_MIME = 'application/x-flowdoc-section';

export type TreeOutlineStatus = {
  state: TreeSectionReviewState;
  blockingFailures: number;
};

export type TreeOutlineProps = {
  nodes: TreeNode[];
  rootId: string;
  activeId: string | null;
  visibleId: string | null;
  statusByNode: ReadonlyMap<string, TreeOutlineStatus>;
  onActivate(nodeId: string): void;
  onAdd(
    parentId: string,
    sectionTypeKey: string,
    placementKey: string | null,
    position: number,
  ): void;
  onRename(nodeId: string, label: string): void;
  onMove(nodeId: string, parentId: string, position: number): void;
  onRemove(nodeId: string): void;
  /** Disables dragging while a structural mutation is in flight. */
  busy?: boolean;
};

function statusLabel(status: TreeOutlineStatus): string {
  const state = status.state.charAt(0).toUpperCase() + status.state.slice(1);
  return status.blockingFailures > 0
    ? `${state} · ${status.blockingFailures} blocking`
    : state;
}

/**
 * The compact structural navigator: root-first rows, scroll-spy highlighting,
 * active-row authority, and only the actions the server returned for a node.
 * Structural controls live in the row menu rather than turning the outline
 * into a form.
 */
export function TreeOutline({
  nodes,
  rootId,
  activeId,
  visibleId,
  statusByNode,
  onActivate,
  onAdd,
  onRename,
  onMove,
  onRemove,
  busy = false,
}: TreeOutlineProps) {
  const ordered = useMemo(() => orderTreeNodes(nodes, rootId), [nodes, rootId]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [addChoice, setAddChoice] = useState<Record<string, number>>({});
  const [moveTargets, setMoveTargets] = useState<
    Record<string, { parentId: string; position: number }>
  >({});
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{
    targetId: string;
    kind: DropKind;
    destination: MoveDestination;
  } | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (activeId === null) return;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    setCollapsed((current) => {
      const next = new Set(current);
      let cursor = byId.get(activeId)?.parentId ?? null;
      while (cursor !== null) {
        next.delete(cursor);
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      return next;
    });
  }, [activeId, nodes]);

  const rows = useMemo(() => {
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const hidden = (node: TreeNode): boolean => {
      let cursor = node.parentId ?? null;
      while (cursor !== null) {
        if (collapsed.has(cursor)) return true;
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      return false;
    };
    return ordered.filter(({ node }) => !hidden(node));
  }, [collapsed, nodes, ordered]);

  function toggle(nodeId: string): void {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }

  function startRename(node: TreeNode): void {
    setRenamingId(node.id);
    setDraft(node.label);
  }

  function saveRename(node: TreeNode): void {
    const label = draft.trim();
    if (label === '') return;
    onRename(node.id, label);
    setRenamingId(null);
    setDraft('');
    setOpenMenuId(null);
  }

  function clearDrag(): void {
    setDraggedId(null);
    setDrop(null);
  }

  function dropKindAt(element: HTMLElement, clientY: number): DropKind {
    const rect = element.getBoundingClientRect();
    const ratio = rect.height > 0 ? (clientY - rect.top) / rect.height : 0.5;
    if (ratio < 0.25) return 'before';
    if (ratio > 0.75) return 'after';
    return 'nest';
  }

  function startDrag(event: React.DragEvent<HTMLButtonElement>, node: TreeNode): void {
    if (busy || !isDraggableNode(node)) {
      event.preventDefault();
      return;
    }
    setOpenMenuId(null);
    setRenamingId(null);
    setDrop(null);
    setDraggedId(node.id);
    event.dataTransfer?.setData(SECTION_DRAG_MIME, node.id);
    if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
      event.dataTransfer.effectAllowed = 'move';
    }
  }

  function overDrag(event: React.DragEvent<HTMLLIElement>, node: TreeNode): void {
    if (draggedId === null || busy) return;
    const kind = dropKindAt(event.currentTarget, event.clientY);
    const destination = computeDropDestination({
      nodes,
      rootId,
      draggedId,
      targetId: node.id,
      kind,
    });
    if (destination === null) {
      setDrop(null);
      return;
    }
    event.preventDefault();
    if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
      event.dataTransfer.dropEffect = 'move';
    }
    setDrop({ targetId: node.id, kind, destination });
  }

  function endDrag(event: React.DragEvent<HTMLLIElement>, node: TreeNode): void {
    event.preventDefault();
    if (draggedId !== null && drop !== null && drop.targetId === node.id) {
      onMove(draggedId, drop.destination.parentId, drop.destination.position);
    }
    clearDrag();
  }

  function leaveDrag(event: React.DragEvent<HTMLLIElement>): void {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    setDrop(null);
  }

  function dragAnnouncement(): string {
    if (draggedId === null || drop === null) return '';
    const dragged = nodes.find((node) => node.id === draggedId);
    const target = nodes.find((node) => node.id === drop.targetId);
    if (dragged === undefined || target === undefined) return '';
    return drop.kind === 'nest'
      ? `Move ${dragged.label} into ${target.label}`
      : `Move ${dragged.label} ${drop.kind} ${target.label}`;
  }

  function handleRowKey(event: React.KeyboardEvent<HTMLButtonElement>, index: number, node: TreeNode): void {
    const buttons = [...rowRefs.current.values()];
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[Math.min(buttons.length - 1, index + 1)]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[Math.max(0, index - 1)]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === 'ArrowRight' && (ordered.find((entry) => entry.node.id === node.id)?.childCount ?? 0) > 0) {
      event.preventDefault();
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(node.id);
        return next;
      });
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (collapsed.has(node.id) || (ordered.find((entry) => entry.node.id === node.id)?.childCount ?? 0) > 0) {
        setCollapsed((current) => new Set(current).add(node.id));
      } else if (node.parentId !== null) {
        rowRefs.current.get(node.parentId)?.focus();
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onActivate(node.id);
    }
  }

  return (
    <nav className="tree-outline" aria-label="FlowDoc structure">
      <p className="tree-outline-drag-status" role="status" aria-live="polite">
        {dragAnnouncement()}
      </p>
      <ul className="tree-outline-list" role="tree">
        {rows.map(({ node, depth, childCount }, index) => {
          const authoring = node.authoring;
          const actions = authoring?.actions;
          const draggable = isDraggableNode(node);
          const options = authoring?.addOptions ?? [];
          const choice = addChoice[node.id] ?? 0;
          const option = options[choice] ?? options[0];
          const selected = activeId === node.id;
          const visible = visibleId === node.id;
          const status = statusByNode.get(node.id);
          const isCollapsed = collapsed.has(node.id);
          const moveTarget = moveTargets[node.id] ?? {
            parentId: node.parentId ?? rootId,
            position: node.position ?? 0,
          };
          const parentOptions = ordered.filter((entry) => entry.node.id !== node.id);
          return (
            <li
              key={node.id}
              className={`tree-outline-row${selected ? ' is-selected' : ''}${visible && !selected ? ' is-visible' : ''}${drop?.targetId === node.id ? ` is-drop-${drop.kind}` : ''}`}
              style={{ paddingLeft: `${depth * 1.25}rem` }}
              role="treeitem"
              aria-level={depth + 1}
              aria-current={selected ? 'true' : undefined}
              onDragOver={(event) => overDrag(event, node)}
              onDrop={(event) => endDrag(event, node)}
              onDragLeave={leaveDrag}
            >
              <div className="tree-outline-main">
                {draggable ? (
                  <button
                    type="button"
                    className="tree-outline-drag-handle"
                    draggable={!busy}
                    aria-label={`Move ${node.label}`}
                    onDragStart={(event) => startDrag(event, node)}
                    onDragEnd={clearDrag}
                  >
                    ⠿
                  </button>
                ) : (
                  <span className="tree-outline-drag-spacer" aria-hidden="true" />
                )}
                {childCount > 0 ? (
                  <button
                    type="button"
                    className="tree-outline-disclosure"
                    aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${node.label}`}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggle(node.id)}
                  >
                    {isCollapsed ? '▸' : '▾'}
                  </button>
                ) : (
                  <span className="tree-outline-disclosure-spacer" aria-hidden="true" />
                )}
                <button
                  ref={(element) => {
                    if (element === null) rowRefs.current.delete(node.id);
                    else rowRefs.current.set(node.id, element);
                  }}
                  type="button"
                  className="tree-outline-select"
                  aria-label={`Select ${node.label}`}
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => onActivate(node.id)}
                  onKeyDown={(event) => handleRowKey(event, index, node)}
                >
                  <span className="tree-outline-label">{node.label}</span>
                  <span className="tree-outline-type">{node.sectionTypeKey ?? 'section'}</span>
                </button>
                {status !== undefined ? (
                  <span
                    className={`tree-outline-status is-${status.state}`}
                    title={statusLabel(status)}
                  >
                    {statusLabel(status)}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="tree-outline-menu-button"
                  aria-label={`More actions for ${node.label}`}
                  aria-haspopup="menu"
                  aria-expanded={openMenuId === node.id}
                  onClick={() => {
                    setOpenMenuId((current) => (current === node.id ? null : node.id));
                    setRenamingId(null);
                  }}
                >
                  ⋯
                </button>
              </div>

              {openMenuId === node.id ? (
                <div className="tree-outline-menu" role="menu" onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    setOpenMenuId(null);
                    rowRefs.current.get(node.id)?.focus();
                  }
                }}>
                  {actions?.addChild === true && option !== undefined ? (
                    <div className="tree-outline-menu-row">
                      {options.length > 1 ? (
                        <select
                          aria-label={`Choose child type for ${node.label}`}
                          value={String(choice)}
                          onChange={(event) =>
                            setAddChoice((current) => ({
                              ...current,
                              [node.id]: Number(event.currentTarget.value),
                            }))
                          }
                        >
                          {options.map((entry, optionIndex) => (
                            <option key={`${entry.sectionTypeKey}\n${entry.placementKey ?? ''}`} value={optionIndex}>
                              {typeof entry.label === 'string' ? entry.label : entry.label.en ?? entry.sectionTypeKey}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      <button
                        type="button"
                        className="button button-small"
                        aria-label={`Add child to ${node.label}`}
                        onClick={() => {
                          onAdd(node.id, option.sectionTypeKey, option.placementKey, childCount);
                          setOpenMenuId(null);
                        }}
                      >
                        Add child
                      </button>
                    </div>
                  ) : null}

                  {actions?.rename === true ? (
                    renamingId === node.id ? (
                      <div className="tree-outline-menu-row">
                        <input
                          className="tree-outline-rename"
                          aria-label={`New name for ${node.label}`}
                          value={draft}
                          maxLength={200}
                          onChange={(event) => setDraft(event.currentTarget.value)}
                        />
                        <button
                          type="button"
                          className="button button-small"
                          aria-label={`Save name for ${node.label}`}
                          disabled={draft.trim() === ''}
                          onClick={() => saveRename(node)}
                        >
                          Save
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="tree-outline-menu-item"
                        aria-label={`Rename ${node.label}`}
                        onClick={() => startRename(node)}
                      >
                        Rename
                      </button>
                    )
                  ) : null}

                  {actions?.reorder === true && (node.position ?? 0) > 0 ? (
                    <button
                      type="button"
                      className="tree-outline-menu-item"
                      aria-label={`Move ${node.label} up`}
                      onClick={() => {
                        onMove(node.id, node.parentId ?? rootId, (node.position ?? 0) - 1);
                        setOpenMenuId(null);
                      }}
                    >
                      Move up
                    </button>
                  ) : null}

                  {actions?.reparent === true && parentOptions.length > 0 ? (
                    <div className="tree-outline-menu-row tree-outline-reparent">
                      <select
                        aria-label={`New parent for ${node.label}`}
                        value={moveTarget.parentId}
                        onChange={(event) => {
                          const parentId = event.currentTarget.value;
                          setMoveTargets((current) => ({
                            ...current,
                            [node.id]: { ...moveTarget, parentId },
                          }));
                        }}
                      >
                        {parentOptions.map(({ node: parent }) => (
                          <option key={parent.id} value={parent.id}>
                            {parent.label}
                          </option>
                        ))}
                      </select>
                      <input
                        aria-label={`New position for ${node.label}`}
                        type="number"
                        min={0}
                        value={moveTarget.position}
                        onChange={(event) => {
                          const position = Math.max(0, Number(event.currentTarget.value));
                          setMoveTargets((current) => ({
                            ...current,
                            [node.id]: { ...moveTarget, position },
                          }));
                        }}
                      />
                      <button
                        type="button"
                        className="button button-small"
                        aria-label={`Move ${node.label} to parent`}
                        onClick={() => {
                          onMove(node.id, moveTarget.parentId, moveTarget.position);
                          setOpenMenuId(null);
                        }}
                      >
                        Move
                      </button>
                    </div>
                  ) : null}

                  {actions?.remove === true ? (
                    <button
                      type="button"
                      className="tree-outline-menu-item tree-outline-remove"
                      aria-label={`Remove ${node.label}`}
                      onClick={() => {
                        onRemove(node.id);
                        setOpenMenuId(null);
                      }}
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
