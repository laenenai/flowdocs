import {
  memo,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import type {
  AddTreeNodeRequest,
  ProjectedTreeNode,
  ProjectedDocumentTreeSnapshot,
  MoveTreeNodeRequest,
  TreeAddOption,
  TreeLocalizedText,
} from '../api';
import {outlineRows, type OutlineRow} from '../tree';
import {removeReasonCopy, treeMoveTargets, treeRowActions} from './model';

type TreeOutlineProps = {
  snapshot: ProjectedDocumentTreeSnapshot;
  selectedNodeId?: string | null;
  notice?: string | null;
  noticeTone?: 'info' | 'error';
  busy?: boolean;
  onSelect?: (nodeId: string) => void;
  onAdd?: (input: AddTreeNodeRequest) => void;
  onRename?: (nodeId: string, label: string) => void;
  onMove?: (input: MoveTreeNodeRequest) => void;
  onRemove?: (nodeId: string) => void;
};

function text(value: TreeLocalizedText): string {
  if (typeof value === 'string') return value;
  return value.en ?? Object.values(value)[0] ?? 'Section';
}

type RowProps = {
  row: OutlineRow;
  snapshot: ProjectedDocumentTreeSnapshot;
  selected: boolean;
  busy: boolean;
  draggingId: string | null;
  onSelect: (nodeId: string) => void;
  onAdd: (input: AddTreeNodeRequest) => void;
  onRename: (nodeId: string, label: string) => void;
  onMove: (input: MoveTreeNodeRequest) => void;
  onRemove: (nodeId: string) => void;
  onDragStart: (nodeId: string) => void;
  onDragEnd: () => void;
};

const TreeRow = memo(function TreeRow({
  row,
  snapshot,
  selected,
  busy,
  draggingId,
  onSelect,
  onAdd,
  onRename,
  onMove,
  onRemove,
  onDragStart,
  onDragEnd,
}: RowProps) {
  const {node, depth} = row;
  const actions = treeRowActions(node);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(node.label);
  const renameInput = useRef<HTMLInputElement>(null);
  const renameButton = useRef<HTMLButtonElement>(null);
  const wasRenaming = useRef(false);
  useEffect(() => {
    if (renaming) {
      renameInput.current?.focus();
      renameInput.current?.select();
    } else if (wasRenaming.current) {
      renameButton.current?.focus();
    }
    wasRenaming.current = renaming;
  }, [renaming]);

  const parent = snapshot.nodes.find((candidate) => candidate.id === node.parentId);
  const childCount = snapshot.nodes.filter((candidate) => candidate.parentId === node.id).length;
  const targets = treeMoveTargets(snapshot, node.id);
  const canDrag = actions.reorder || actions.reparent;
  const removeLabel = `Delete ${node.label}`;
  const removeReason = removeReasonCopy(actions.removeReason);

  function commitRename() {
    setRenaming(false);
    if (draft !== node.label && draft.trim() !== '') onRename(node.id, draft);
  }
  function renameKeys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setDraft(node.label);
      setRenaming(false);
    }
  }
  function move(value: string) {
    if (value === '') return;
    const target = value === 'up' ? targets.up
      : value === 'down' ? targets.down
      : value === 'indent' ? targets.indent
      : value === 'outdent' ? targets.outdent
      : targets.parents[Number(value.slice(7))] ?? null;
    if (target !== null) onMove({nodeId: node.id, ...target});
  }
  function option(index: number, options: TreeAddOption[]): {option: TreeAddOption; index: number} | null {
    return options[index] === undefined ? null : {option: options[index]!, index};
  }
  function onDrop(event: DragEvent<HTMLLIElement>) {
    event.preventDefault();
    if (draggingId === null || draggingId === node.id || busy) return;
    const source = snapshot.nodes.find((candidate) => candidate.id === draggingId);
    if (source === undefined) return;
    const sourceActions = treeRowActions(source);
    const sourceTargets = treeMoveTargets(snapshot, source.id);
    const target = sourceTargets.parents.find((candidate) => candidate.parentId === node.id);
    if (target !== undefined && sourceActions.reparent) {
      onMove({nodeId: source.id, ...target});
    } else if (source.parentId === node.parentId && source.id !== node.id && sourceActions.reorder && node.parentId != null) {
      onMove({nodeId: source.id, parentId: node.parentId, position: node.position ?? 0});
    }
    onDragEnd();
  }

  return (
    <li
      data-node-id={node.id}
      className={`tree-outline-row${selected ? ' is-selected' : ''}`}
      aria-selected={selected}
      aria-level={depth + 1}
      style={{paddingInlineStart: `${depth * 16}px`}}
      onDragOver={(event) => {
        if (draggingId !== null) event.preventDefault();
      }}
      onDrop={onDrop}
    >
      <div className="tree-outline-row-main">
        {canDrag ? (
          <span
            className="tree-outline-drag"
            aria-hidden="true"
            draggable={!busy}
            onDragStart={(event) => {
              if (busy) {
                event.preventDefault();
                return;
              }
              event.dataTransfer.setData('text/plain', node.id);
              event.dataTransfer.effectAllowed = 'move';
              onDragStart(node.id);
            }}
            onDragEnd={onDragEnd}
          >⋮⋮</span>
        ) : null}
        {renaming ? (
          <input
            ref={renameInput}
            className="tree-outline-rename-input"
            aria-label={`New label for ${node.label}`}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={renameKeys}
          />
        ) : (
          <button
            type="button"
            className="tree-outline-label"
            aria-current={selected ? 'true' : undefined}
            onClick={() => onSelect(node.id)}
          >{node.label}</button>
        )}
      </div>
      {node.authoring !== undefined ? (
        <div className="tree-outline-actions">
          {actions.addChild && node.authoring.addOptions.length > 0 ? (
            <select
              aria-label={`Add child to ${node.label}`}
              value=""
              disabled={busy}
              onChange={(event) => {
                const selectedOption = option(Number(event.target.value), node.authoring!.addOptions);
                if (selectedOption !== null) {
                  onAdd({
                    parentId: node.id,
                    sectionTypeKey: selectedOption.option.sectionTypeKey,
                    placementKey: selectedOption.option.placementKey,
                    position: childCount,
                  });
                }
              }}
            >
              <option value="" disabled>Add child to {node.label}</option>
              {node.authoring.addOptions.map((addOption, index) => (
                <option key={`${addOption.placementKey ?? addOption.sectionTypeKey}-${index}`} value={index}>
                  {text(addOption.label)}
                </option>
              ))}
            </select>
          ) : null}
          {parent?.authoring !== undefined && parent.authoring.actions.addChild && parent.authoring.addOptions.length > 0 && node.parentId != null ? (
            <select
              aria-label={`Add sibling to ${node.label}`}
              value=""
              disabled={busy}
              onChange={(event) => {
                const [placement, rawIndex] = event.target.value.split(':');
                const selectedOption = option(Number(rawIndex), parent.authoring!.addOptions);
                if ((placement === 'before' || placement === 'after') && selectedOption !== null) {
                  const position = (node.position ?? 0) + (placement === 'after' ? 1 : 0);
                  onAdd({
                    parentId: parent.id,
                    sectionTypeKey: selectedOption.option.sectionTypeKey,
                    placementKey: selectedOption.option.placementKey,
                    position,
                  });
                }
              }}
            >
              <option value="" disabled>Add sibling to {node.label}</option>
              {parent.authoring.addOptions.flatMap((addOption, index) => [
                <option key={`before-${addOption.placementKey ?? addOption.sectionTypeKey}-${index}`} value={`before:${index}`}>Before: {text(addOption.label)}</option>,
                <option key={`after-${addOption.placementKey ?? addOption.sectionTypeKey}-${index}`} value={`after:${index}`}>After: {text(addOption.label)}</option>,
              ])}
            </select>
          ) : null}
          {actions.rename ? (
            <button
              ref={renameButton}
              type="button"
              className="tree-outline-icon-button"
              aria-label={`Rename ${node.label}`}
              disabled={busy}
              onClick={() => {
                setDraft(node.label);
                setRenaming(true);
              }}
            >Rename</button>
          ) : null}
          {actions.reorder || actions.reparent ? (
            <select aria-label={`Move ${node.label}`} value="" disabled={busy} onChange={(event) => move(event.target.value)}>
              <option value="" disabled>Move {node.label}</option>
              {targets.up !== null ? <option value="up">Move up</option> : null}
              {targets.down !== null ? <option value="down">Move down</option> : null}
              {targets.indent !== null ? <option value="indent">Indent</option> : null}
              {targets.outdent !== null ? <option value="outdent">Outdent</option> : null}
              {targets.parents.map((target, index) => (
                <option key={`${target.parentId}-${index}`} value={`parent:${index}`}>
                  Move under {snapshot.nodes.find((candidate) => candidate.id === target.parentId)?.label ?? target.parentId}
                </option>
              ))}
            </select>
          ) : null}
          {actions.removeReason !== 'root' ? (
            <button
              type="button"
              className="tree-outline-icon-button tree-outline-delete"
              aria-label={removeLabel}
              disabled={busy || !actions.remove}
              title={removeReason ?? undefined}
              onClick={() => actions.remove && onRemove(node.id)}
            >Delete</button>
          ) : null}
          {!actions.remove && removeReason !== null && actions.removeReason !== 'root' ? (
            <span className="tree-outline-denial">{removeReason}</span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
});

export function TreeOutline({
  snapshot,
  selectedNodeId = null,
  notice = null,
  noticeTone = 'error',
  busy = false,
  onSelect = () => {},
  onAdd = () => {},
  onRename = () => {},
  onMove = () => {},
  onRemove = () => {},
}: TreeOutlineProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const rows = outlineRows(snapshot.nodes);
  return (
    <section className="tree-authoring-outline" aria-label="Outline">
      <h2>Outline</h2>
      <p className="tree-authoring-count" role="status" aria-live="polite">
        {notice !== null && noticeTone === 'info'
          ? notice
          : `${rows.length} visible node${rows.length === 1 ? '' : 's'}`}
      </p>
      {notice !== null && noticeTone === 'error'
        ? <p className="tree-authoring-notice" role="alert">{notice}</p>
        : null}
      {rows.length === 0 ? <p>No bound sections are visible.</p> : (
        <ul className="tree-outline-list" aria-label="Outline sections">
          {rows.map((row) => (
            <TreeRow
              key={row.node.id}
              row={row}
              snapshot={snapshot}
              selected={selectedNodeId === row.node.id}
              busy={busy}
              draggingId={draggingId}
              onSelect={onSelect}
              onAdd={onAdd}
              onRename={onRename}
              onMove={onMove}
              onRemove={onRemove}
              onDragStart={setDraggingId}
              onDragEnd={() => setDraggingId(null)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
