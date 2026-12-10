# Outline Drag-and-Drop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the unbound tree-wide owner move sections by dragging rows in the outline, reordering among siblings or reparenting into another row, without regressing the existing keyboard/touch menu.

**Architecture:** A pure `computeDropDestination` helper turns a dragged node, a target row, and a drop zone (`before` / `after` / `nest`) into the API's `{parentId, position}`. `TreeOutline` grows native HTML5 drag state, a per-row drag handle, drop indicators, and a polite live region; `TreePage` passes its existing `busy` flag through. The server move route and its validation are unchanged.

**Tech Stack:** React + TypeScript, native HTML5 drag-and-drop, Vitest + Testing Library (jsdom), existing CSS in `styles.css`.

**Spec:** `docs/superpowers/specs/2026-12-10-outline-drag-drop-design.md`

## Global Constraints

- Outline-only; no main-document-body drag, no server/API/OpenAPI/route-coverage changes.
- Native HTML5 drag-and-drop only; add no dependency.
- A row is draggable only when its server projection says `authoring.actions.reorder === true` or `authoring.actions.reparent === true`, and it is not the root (`parentId !== null`). The root is never draggable.
- Drop zones: top 25% of a row = insert before it; bottom 25% = insert after it; middle 50% = nest as that row's last child.
- `position` is the index in the destination sibling list **after** the dragged node is removed from it; the server clamps it.
- Keep the existing row menu (**Move up**, reparent form, add, rename, remove) unchanged and working.
- Dragging is disabled while the page is `busy`.
- The server remains authoritative for template policy; rejected drops use the existing error banner and must not optimistically reorder the outline.

## Review Focus

- **Root drag:** the root row has no drag handle and cannot start a drag, even though the owner sees `authoring` on it.
- **Cycle drop:** dropping a section onto itself or a descendant must never call `onMove`.
- **Downward reorder:** moving a row below a later sibling must use the post-removal index, or it lands one slot off.
- **Busy page:** a drag during an in-flight mutation must not issue a second move.
- **Policy rejection:** the outline must not mutate locally on a drop; a server 409/422 arrives through the existing error banner.
- **Menu fallback:** keyboard and touch users still have the Move up + reparent form (existing tests must stay green).

---

### Task 1: Drop-destination helper

**Files:**
- Create: `apps/flowdoc-app/web/src/components/dragDropTarget.ts`
- Test: `apps/flowdoc-app/web/src/components/dragDropTarget.test.ts`

**Interfaces:**
- Consumes: `TreeNode` from `../api/trees` (`id`, `parentId`, `position`, `authoring.actions.reorder`, `authoring.actions.reparent`).
- Produces:
  ```ts
  export type DropKind = 'before' | 'after' | 'nest';
  export type MoveDestination = { parentId: string; position: number };
  export function isDraggableNode(node: TreeNode): boolean;
  export function computeDropDestination(input: {
    nodes: readonly TreeNode[];
    rootId: string;
    draggedId: string;
    targetId: string;
    kind: DropKind;
  }): MoveDestination | null;
  ```

- [ ] **Step 1: Write the failing tests**

Create `apps/flowdoc-app/web/src/components/dragDropTarget.test.ts`:

```ts
import { describe, expect, it } from 'vitest';

import type { TreeAuthoringHint, TreeNode } from '../api/trees';
import {
  computeDropDestination,
  isDraggableNode,
  type DropKind,
} from './dragDropTarget';

function actions(overrides: Partial<TreeAuthoringHint['actions']> = {}): TreeAuthoringHint['actions'] {
  return {
    addChild: false, rename: false, reorder: false, reparent: false,
    remove: false, removeReason: null, ...overrides,
  };
}

function node(
  id: string,
  parentId: string | null,
  position: number,
  overrides: Partial<TreeNode> = {},
): TreeNode {
  return {
    id, parentId, position, label: id, kind: 'section',
    contentDocumentId: `content-${id}`, sectionTypeKey: 'section', ...overrides,
  };
}

const movable = (reorder: boolean, reparent: boolean): Pick<TreeNode, 'authoring'> => ({
  authoring: {
    presence: 'optional', removal: 'subtree',
    addChildren: { mode: 'none', sectionTypeKeys: [] }, minChildren: 0, maxChildren: null,
    renamable: false, movable: { reorder, reparent },
    addOptions: [], actions: actions({ reorder, reparent }),
  },
});

// root
//   a (0) -> a1 (0)
//   b (1) -> b1 (0)
//   c (2)
const NODES: TreeNode[] = [
  node('root', null, 0),
  node('a', 'root', 0, movable(true, true)),
  node('a1', 'a', 0, movable(true, true)),
  node('b', 'root', 1),
  node('b1', 'b', 0),
  node('c', 'root', 2),
];

function destination(draggedId: string, targetId: string, kind: DropKind) {
  return computeDropDestination({ nodes: NODES, rootId: 'root', draggedId, targetId, kind });
}

describe('isDraggableNode', () => {
  it('requires a non-root parent and a move action', () => {
    expect(isDraggableNode(NODES[1]!)).toBe(true);
    expect(isDraggableNode(NODES[0]!)).toBe(false); // root
    expect(isDraggableNode(NODES[3]!)).toBe(false); // no authoring
  });
});

describe('computeDropDestination', () => {
  it('inserts before and after a sibling using the post-removal index', () => {
    expect(destination('a', 'b', 'before')).toEqual({ parentId: 'root', position: 0 });
    expect(destination('a', 'b', 'after')).toEqual({ parentId: 'root', position: 1 });
    // Moving c above a: after removing c, [a, b], so a is index 0.
    expect(destination('c', 'a', 'before')).toEqual({ parentId: 'root', position: 0 });
    // Moving a below c: after removing a, [b, c], so after c is index 2.
    expect(destination('a', 'c', 'after')).toEqual({ parentId: 'root', position: 2 });
  });

  it('nests as the last child, excluding the dragged node from the count', () => {
    expect(destination('a', 'b', 'nest')).toEqual({ parentId: 'b', position: 1 });
    expect(destination('b1', 'c', 'nest')).toEqual({ parentId: 'c', position: 0 });
    // Already a child: appending is a same-parent reorder to the last slot.
    expect(destination('a', 'root', 'nest')).toEqual({ parentId: 'root', position: 2 });
  });

  it('rejects self and descendant targets', () => {
    expect(destination('a', 'a', 'nest')).toBeNull();
    expect(destination('a', 'a1', 'before')).toBeNull();
    expect(destination('a', 'a1', 'nest')).toBeNull();
  });

  it('cannot place a node before or after the root', () => {
    expect(destination('a', 'root', 'before')).toBeNull();
    expect(destination('a', 'root', 'after')).toBeNull();
  });

  it('requires reorder for a same-parent move and reparent for a cross-parent move', () => {
    const reorderOnly = node('r', 'root', 0, movable(true, false));
    const nodes = [NODES[0]!, NODES[1]!, reorderOnly, NODES[3]!];
    const input = (kind: DropKind, targetId: string) =>
      computeDropDestination({ nodes, rootId: 'root', draggedId: 'r', targetId, kind });
    expect(input('before', 'a')).not.toBeNull(); // same parent -> reorder
    expect(input('nest', 'b')).toBeNull(); // cross parent -> reparent required
    expect(input('before', 'a1')).toBeNull(); // cross parent -> reparent required
  });

  it('returns null for unknown nodes', () => {
    expect(destination('missing', 'a', 'before')).toBeNull();
    expect(destination('a', 'missing', 'before')).toBeNull();
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/dragDropTarget.test.ts`

Expected: FAIL because `./dragDropTarget` does not exist.

- [ ] **Step 3: Implement `dragDropTarget.ts`**

```ts
import type { TreeNode } from '../api/trees';

export type DropKind = 'before' | 'after' | 'nest';
export type MoveDestination = { parentId: string; position: number };

export function isDraggableNode(node: TreeNode): boolean {
  return node.parentId !== null &&
    (node.authoring?.actions.reorder === true || node.authoring?.actions.reparent === true);
}

function childrenOf(nodes: readonly TreeNode[], parentId: string): TreeNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => (left.position - right.position) || left.id.localeCompare(right.id));
}

function isSelfOrDescendant(
  nodes: readonly TreeNode[], ancestorId: string, candidateId: string,
): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  let cursor = byId.get(candidateId);
  while (cursor !== undefined && cursor.parentId !== null) {
    if (cursor.parentId === ancestorId) return true;
    if (seen.has(cursor.id)) return false;
    seen.add(cursor.id);
    cursor = byId.get(cursor.parentId);
  }
  return false;
}

/**
 * Resolve a drop into the move API's `{parentId, position}`. `position` is the
 * index in the destination sibling list after the dragged node is removed, the
 * same normalization `planTreeMutation` applies on the server.
 */
export function computeDropDestination(input: {
  nodes: readonly TreeNode[];
  rootId: string;
  draggedId: string;
  targetId: string;
  kind: DropKind;
}): MoveDestination | null {
  const byId = new Map(input.nodes.map((node) => [node.id, node]));
  const dragged = byId.get(input.draggedId);
  const target = byId.get(input.targetId);
  if (dragged === undefined || target === undefined || !isDraggableNode(dragged)) return null;
  if (input.kind !== 'nest' && target.parentId === null) return null;
  if (dragged.id === target.id || isSelfOrDescendant(input.nodes, dragged.id, target.id)) return null;

  const parentId = input.kind === 'nest' ? target.id : target.parentId!;
  const sameParent = dragged.parentId === parentId;
  const allowed = sameParent
    ? dragged.authoring?.actions.reorder === true
    : dragged.authoring?.actions.reparent === true;
  if (!allowed) return null;

  const siblings = childrenOf(input.nodes, parentId).filter((node) => node.id !== dragged.id);
  if (input.kind === 'nest') return { parentId, position: siblings.length };
  const index = siblings.findIndex((node) => node.id === target.id);
  if (index < 0) return null;
  return { parentId, position: input.kind === 'before' ? index : index + 1 };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/components/dragDropTarget.test.ts`

Expected: PASS (all cases).

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web/src/components/dragDropTarget.ts apps/flowdoc-app/web/src/components/dragDropTarget.test.ts
git commit -m "feat(web): compute outline drop destinations"
```

---

### Task 2: Drag handles, drop indicators, and wiring

**Files:**
- Modify: `apps/flowdoc-app/web/src/components/TreeOutline.tsx`
- Modify: `apps/flowdoc-app/web/src/components/TreeOutline.test.tsx`
- Modify: `apps/flowdoc-app/web/src/pages/TreePage.tsx:676-684` (pass `busy`)
- Modify: `apps/flowdoc-app/web/src/styles.css:1560-1750`

**Interfaces:**
- Consumes: `isDraggableNode`, `computeDropDestination`, `DropKind`, `MoveDestination` from Task 1; existing `onMove(nodeId, parentId, position)` prop.
- Produces: `TreeOutlineProps` gains `busy?: boolean`; the `TreeOutline` markup gains `.tree-outline-drag-handle`, `.tree-outline-drag-spacer`, `.tree-outline-row.is-drop-before|is-drop-after|is-drop-nest`, and a `role="status"` live region.

- [ ] **Step 1: Write the failing component tests**

Append to `apps/flowdoc-app/web/src/components/TreeOutline.test.tsx` (add `busy` to `renderOutline` props only when a test passes it; the helper already spreads `overrides`). Add this helper near the top:

```ts
function rowRect(element: Element, top = 100, height = 40): void {
  element.getBoundingClientRect = () => ({
    top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top,
    toJSON: () => ({}),
  }) as DOMRect;
}

function fireDrag(
  element: Element,
  type: 'dragstart' | 'dragover' | 'drop' | 'dragend' | 'dragleave',
  clientY = 0,
): void {
  element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientY }));
}
```

Add these tests inside the `describe('TreeOutline', ...)`:

```ts
it('renders a drag handle only on movable non-root rows', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const movable = node({
    id: 'intro', parentId: 'root', position: 0, label: 'Intro',
    authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
  });
  const fixed = node({ id: 'fixed', parentId: 'root', position: 1, label: 'Fixed' });
  renderOutline({ nodes: [root, movable, fixed] });
  expect(screen.getByRole('button', { name: 'Move Intro' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Move Tree' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Move Fixed' })).toBeNull();
});

it('drops before a sibling using the post-removal position', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
  const intro = node({ id: 'intro', parentId: 'root', position: 1, label: 'Intro', authoring: handleNode });
  const details = node({ id: 'details', parentId: 'root', position: 2, label: 'Details' });
  const props = renderOutline({ nodes: [root, intro, details] });

  const target = screen.getByRole('treeitem', { name: /Details/ });
  rowRect(target, 100, 40);
  fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
  fireDrag(target, 'dragover', 105); // top quarter -> before
  fireDrag(target, 'drop', 105);

  expect(props.onMove).toHaveBeenCalledTimes(1);
  expect(props.onMove).toHaveBeenCalledWith('intro', 'root', 0);
});

it('nests a drop in the middle of a row as its last child', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
  const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro', authoring: handleNode });
  const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details' });
  const child = node({ id: 'details-child', parentId: 'details', position: 0, label: 'Details child' });
  const props = renderOutline({ nodes: [root, intro, details, child] });

  const target = screen.getByRole('treeitem', { name: /Details/ });
  rowRect(target, 100, 40);
  fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
  fireDrag(target, 'dragover', 120); // middle -> nest
  expect(screen.getByRole('status').textContent).toContain('Move Intro into Details');
  expect(target.className).toContain('is-drop-nest');
  fireDrag(target, 'drop', 120);

  expect(props.onMove).toHaveBeenCalledWith('intro', 'details', 1);
});

it('does not move a section onto itself or a descendant', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
  const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro', authoring: handleNode });
  const child = node({ id: 'child', parentId: 'intro', position: 0, label: 'Child' });
  const props = renderOutline({ nodes: [root, intro, child] });

  const target = screen.getByRole('treeitem', { name: /Child/ });
  rowRect(target, 100, 40);
  fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
  fireDrag(target, 'dragover', 120);
  fireDrag(target, 'drop', 120);

  expect(props.onMove).not.toHaveBeenCalled();
  expect(target.className).not.toMatch(/is-drop-/);
});

it('leaves the rendered order unchanged on drop', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
  const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro' });
  const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details', authoring: handleNode });
  const props = renderOutline({ nodes: [root, intro, details] });

  const target = screen.getByRole('treeitem', { name: /Intro/ });
  rowRect(target, 100, 40);
  fireDrag(screen.getByRole('button', { name: 'Move Details' }), 'dragstart');
  fireDrag(target, 'dragover', 105);
  fireDrag(target, 'drop', 105);

  expect(props.onMove).toHaveBeenCalledWith('details', 'root', 0);
  const labels = screen.getAllByRole('treeitem').map((item) => item.textContent ?? '');
  expect(labels[1]).toContain('Intro');
  expect(labels[2]).toContain('Details');
});

it('does not start or complete a drag while busy', () => {
  const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
  const intro = node({
    id: 'intro', parentId: 'root', position: 0, label: 'Intro',
    authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
  });
  const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details' });
  const props = renderOutline({ nodes: [root, intro, details], busy: true });

  const handle = screen.getByRole('button', { name: 'Move Intro' });
  expect(handle.getAttribute('draggable')).toBe('false');
  const target = screen.getByRole('treeitem', { name: /Details/ });
  rowRect(target, 100, 40);
  fireDrag(handle, 'dragstart');
  fireDrag(target, 'dragover', 105);
  fireDrag(target, 'drop', 105);
  expect(props.onMove).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @flowdoc/app-web -- src/components/TreeOutline.test.tsx`

Expected: FAIL — no `Move …` handle, no `role="status"`, and `onMove` is not called by drag events.

- [ ] **Step 3: Implement the drag state and markup in `TreeOutline.tsx`**

Add imports:

```ts
import {
  computeDropDestination,
  isDraggableNode,
  type DropKind,
  type MoveDestination,
} from './dragDropTarget';
```

Add to `TreeOutlineProps`:

```ts
  busy?: boolean;
```

Add `busy` to the destructured props (default is `false` in `TreePage`; make the prop optional and treat `undefined` as not busy).

Add state and helpers inside the component:

```ts
const [draggedId, setDraggedId] = useState<string | null>(null);
const [drop, setDrop] = useState<
  { targetId: string; kind: DropKind; destination: MoveDestination } | null
>(null);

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
  if (busy === true || !isDraggableNode(node)) {
    event.preventDefault();
    return;
  }
  setOpenMenuId(null);
  setRenamingId(null);
  setDrop(null);
  setDraggedId(node.id);
  event.dataTransfer?.setData('text/plain', node.id);
  if (event.dataTransfer !== null && event.dataTransfer !== undefined) {
    event.dataTransfer.effectAllowed = 'move';
  }
}

function overDrag(event: React.DragEvent<HTMLLIElement>, node: TreeNode): void {
  if (draggedId === null || busy === true) return;
  const kind = dropKindAt(event.currentTarget, event.clientY);
  const destination = computeDropDestination({
    nodes, rootId, draggedId, targetId: node.id, kind,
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
```

In the row render, compute `const draggable = isDraggableNode(node);` and add to the `<li>`:

```tsx
className={`tree-outline-row${selected ? ' is-selected' : ''}${visible && !selected ? ' is-visible' : ''}${drop?.targetId === node.id ? ` is-drop-${drop.kind}` : ''}`}
onDragOver={(event) => overDrag(event, node)}
onDrop={(event) => endDrag(event, node)}
onDragLeave={leaveDrag}
```

Before the disclosure button, render the handle or a spacer:

```tsx
{draggable ? (
  <button
    type="button"
    className="tree-outline-drag-handle"
    draggable={busy !== true}
    aria-label={`Move ${node.label}`}
    onDragStart={(event) => startDrag(event, node)}
    onDragEnd={clearDrag}
  >
    ⠿
  </button>
) : (
  <span className="tree-outline-drag-spacer" aria-hidden="true" />
)}
```

Add the live region inside `<nav>`, before the `<ul>`:

```tsx
<p className="tree-outline-drag-status" role="status" aria-live="polite">
  {dragAnnouncement()}
</p>
```

- [ ] **Step 4: Run the component tests to verify they pass**

Run: `npm test -w @flowdoc/app-web -- src/components/TreeOutline.test.tsx`

Expected: PASS, including the existing menu tests.

- [ ] **Step 5: Pass `busy` from `TreePage`**

In `apps/flowdoc-app/web/src/pages/TreePage.tsx`, in the `<TreeOutline …>` call, add `busy={busy}`.

- [ ] **Step 6: Add the styles**

In `apps/flowdoc-app/web/src/styles.css`, after the existing `.tree-outline-main` rule, add:

```css
.tree-outline-drag-handle,
.tree-outline-drag-spacer {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font-size: 13px;
  line-height: 1;
}

.tree-outline-drag-handle {
  cursor: grab;
}

.tree-outline-drag-handle:hover {
  background: var(--surface-subtle);
  color: var(--text);
}

.tree-outline-drag-handle:active {
  cursor: grabbing;
}

.tree-outline-row.is-drop-before {
  box-shadow: 0 -2px 0 0 var(--accent);
}

.tree-outline-row.is-drop-after {
  box-shadow: 0 2px 0 0 var(--accent);
}

.tree-outline-row.is-drop-nest {
  background: var(--accent-soft);
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.tree-outline-drag-status {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
```

- [ ] **Step 7: Run the focused suites and typecheck**

Run:
- `npm test -w @flowdoc/app-web -- src/components/TreeOutline.test.tsx src/components/dragDropTarget.test.ts src/pages/TreePage.test.tsx`
- `npm run typecheck -w @flowdoc/app-web`

Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/web/src/components/TreeOutline.tsx apps/flowdoc-app/web/src/components/TreeOutline.test.tsx apps/flowdoc-app/web/src/pages/TreePage.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(web): drag outline sections to move them"
```

---

## Final verification

- `npm run build`
- `npm test`
- `npm run typecheck`

Expected: green. No server or contract changes.
