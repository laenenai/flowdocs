import { useMemo, useState } from 'react';

import type { TreeNode } from '../api/trees';

export type TreeOutlineProps = {
  nodes: TreeNode[];
  rootId: string;
  selectedId: string | null;
  onSelect(nodeId: string): void;
  onAdd(
    parentId: string,
    sectionTypeKey: string,
    placementKey: string | null,
    position: number,
  ): void;
  onRename(nodeId: string, label: string): void;
  onMove(nodeId: string, parentId: string, position: number): void;
  onRemove(nodeId: string): void;
};

type OrderedNode = {
  node: TreeNode;
  depth: number;
  childCount: number;
};

/**
 * Build the root-first pre-order the server's policy graph uses. A
 * section-scoped snapshot has no parent/position structure; those nodes keep
 * the server's array order at depth 0, so the outline never invents a parent.
 */
function orderNodes(nodes: TreeNode[], rootId: string): OrderedNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, TreeNode[]>();
  const flat: TreeNode[] = [];
  for (const node of nodes) {
    if (node.parentId === null || node.parentId === undefined || !byId.has(node.parentId)) {
      flat.push(node);
      continue;
    }
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  for (const list of children.values()) {
    list.sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
  }

  const ordered: OrderedNode[] = [];
  const seen = new Set<string>();
  const visit = (node: TreeNode, depth: number): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    ordered.push({
      node,
      depth,
      childCount: (children.get(node.id) ?? []).length,
    });
    for (const child of children.get(node.id) ?? []) visit(child, depth + 1);
  };

  const root = byId.get(rootId);
  if (root !== undefined) visit(root, 0);
  for (const node of flat) visit(node, 0);
  for (const node of nodes) visit(node, 0);
  return ordered;
}

/**
 * The structural outline: root-first rows, one selection, and only the
 * authoring actions the server returned for that node. The component never
 * infers add/rename/move/remove policy from a role or capability.
 */
export function TreeOutline({
  nodes,
  rootId,
  selectedId,
  onSelect,
  onAdd,
  onRename,
  onMove,
  onRemove,
}: TreeOutlineProps) {
  const ordered = useMemo(() => orderNodes(nodes, rootId), [nodes, rootId]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [addChoice, setAddChoice] = useState<Record<string, number>>({});
  const [moveTargets, setMoveTargets] = useState<
    Record<string, { parentId: string; position: number }>
  >({});

  const startRename = (node: TreeNode): void => {
    setEditingId(node.id);
    setDraft(node.label);
  };

  const saveRename = (node: TreeNode): void => {
    const label = draft.trim();
    if (label === '') return;
    onRename(node.id, label);
    setEditingId(null);
    setDraft('');
  };

  return (
    <nav className="tree-outline" aria-label="Tree structure">
      <ul className="tree-outline-list">
        {ordered.map(({ node, depth, childCount }) => {
          const authoring = node.authoring;
          const actions = authoring?.actions;
          const options = authoring?.addOptions ?? [];
          const choice = addChoice[node.id] ?? 0;
          const option = options[choice] ?? options[0];
          const selected = selectedId === node.id;
          const moveTarget = moveTargets[node.id] ?? {
            parentId: node.parentId ?? rootId,
            position: node.position ?? 0,
          };
          const parentOptions = ordered.filter(
            (entry) => entry.node.id !== node.id,
          );
          return (
            <li
              key={node.id}
              className={`tree-outline-row${selected ? ' is-selected' : ''}`}
              style={{ paddingLeft: `${depth * 1.25}rem` }}
            >
              <div className="tree-outline-main">
                <button
                  type="button"
                  className="tree-outline-select"
                  aria-label={`Select ${node.label}`}
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => onSelect(node.id)}
                >
                  <span className="tree-outline-label">{node.label}</span>
                  <span className="tree-outline-type">{node.sectionTypeKey ?? 'section'}</span>
                </button>
                <div className="tree-outline-actions">
                  {actions?.addChild === true && option !== undefined ? (
                    <>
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
                          {options.map((entry, index) => (
                            <option key={`${entry.sectionTypeKey}\n${entry.placementKey ?? ''}`} value={index}>
                              {typeof entry.label === 'string' ? entry.label : entry.label.en ?? entry.sectionTypeKey}
                            </option>
                          ))}
                        </select>
                      ) : null}
                      <button
                        type="button"
                        className="button button-small"
                        aria-label={`Add child to ${node.label}`}
                        onClick={() =>
                          onAdd(node.id, option.sectionTypeKey, option.placementKey, childCount)
                        }
                      >
                        Add child
                      </button>
                    </>
                  ) : null}

                  {actions?.rename === true ? (
                    editingId === node.id ? (
                      <>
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
                        <button
                          type="button"
                          className="button button-small"
                          aria-label={`Cancel rename for ${node.label}`}
                          onClick={() => {
                            setEditingId(null);
                            setDraft('');
                          }}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="button button-small"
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
                      className="button button-small"
                      aria-label={`Move ${node.label} up`}
                      onClick={() =>
                        onMove(
                          node.id,
                          node.parentId ?? rootId,
                          (node.position ?? 0) - 1,
                        )
                      }
                    >
                      Move up
                    </button>
                  ) : null}

                  {actions?.reparent === true && parentOptions.length > 0 ? (
                    <div className="tree-outline-reparent">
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
                          const position = Math.max(
                            0,
                            Number(event.currentTarget.value),
                          );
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
                        onClick={() =>
                          onMove(
                            node.id,
                            moveTarget.parentId,
                            moveTarget.position,
                          )
                        }
                      >
                        Move
                      </button>
                    </div>
                  ) : null}

                  {actions?.remove === true ? (
                    <button
                      type="button"
                      className="button button-small tree-outline-remove"
                      aria-label={`Remove ${node.label}`}
                      onClick={() => onRemove(node.id)}
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {ordered.length === 0 ? (
        <p className="muted">This tree has no visible sections.</p>
      ) : null}
    </nav>
  );
}
