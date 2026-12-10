# Outline drag-and-drop for moving sections — design

Date: 2026-12-10
Status: proposed (awaiting approval)

## Intent

Structural moves in the outline currently require the row's “more actions” menu:
**Move up** for reordering and a parent-select + numeric-position form for
reparenting. That works, and stays, but it is slow and indirect for the common
“put this section here” gesture. This adds direct manipulation: drag a section
row and drop it where it belongs.

The feature is for the unbound tree-wide owner only. The server already
authorizes structural moves and returns per-node `authoring.actions` hints
(`reorder`, `reparent`) only for owner projections, so the UI does not invent
permissions — it enables dragging only where the server says the node may move.

## Goals

- Reorder a section among its siblings by dragging it between rows.
- Reparent a section by dropping it onto another row's middle.
- Show a clear, non-ambiguous drop indicator before committing.
- Keep the existing menu controls as the keyboard and touch fallback. Accessibility is not regressed.
- Reuse the existing `POST /api/documents/:id/tree/move` API, `handleMove`, error banner, and refresh flow. No server or contract changes.

## Non-goals

- Dragging sections in the main document body. The body is a text-editing surface; this is outline-only.
- Touch/pen drag. The menu remains the touch path. (Pointer-event DnD is a possible later upgrade; the drop-target logic would be reused.)
- Multi-select drag.
- New move semantics. This is a new input surface for the existing move transaction.

## Anti-goals (failure even if it “works”)

- A drop that silently does nothing or moves to an unexpected place.
- A drag affordance on a row the user cannot move.
- A drop that fights clicking a row, expanding a node, or opening the row menu.
- Removing or degrading the menu controls.

## Constraints

- **Permissions:** a row is draggable only when `node.authoring?.actions.reorder === true || node.authoring?.actions.reparent === true`. The root is never draggable (its actions are false). The move route remains `authorizeOwner`.
- **Server is authoritative:** template policy can reject a move (root, depth, child type, sibling bounds, cycles). The client prevents only the obvious invalid cases (self and descendants); a rejected drop surfaces through the existing `actionError` banner. No new error UI.
- **Busy:** dragging is disabled while the page is `busy` or a mutation is in flight.
- **Versioning:** `handleMove` already sends `If-Match` with the current `treeVersion`; a 409 refreshes the tree exactly as the menu path does.
- **Position semantics:** the API's `position` is the desired index in the destination sibling list *after* the dragged node is removed from it (`planTreeMutation` clamps to the sibling count). The client computes that index, not a raw visual index.
- **No dependencies:** native HTML5 drag-and-drop. No DnD library.

## Approach chosen

**Native HTML5 drag-and-drop**, chosen over pointer-events drag and `@dnd-kit`:
it is UI-only, dependency-free, fits a desktop owner admin surface, and the
retained menu covers touch and keyboard. Pointer events were rejected as
needless complexity now; `@dnd-kit` was rejected as a new runtime dependency for
an owner-only surface. The full trade-off discussion is in the conversation
record.

## Interaction design

- A small grab handle appears at the start of each movable row. The handle is
  the draggable element and carries `aria-label="Move <label>"`; draggable rows
  also get a `grab`/`grabbing` cursor. Using a handle keeps drag from competing
  with the row's select button and the menu button.
- While dragging, rows are hit-tested by pointer position within the row:
  - top ~25% → **insert before** that row under that row's parent;
  - bottom ~25% → **insert after** that row under that row's parent;
  - middle ~50% → **nest** as that row's last child.
- Drop indicator:
  - reorder: a horizontal line at the top or bottom edge of the target row;
  - nest: the target row is highlighted.
  - The indicator is cleared on `dragleave`, `dragend`, and `drop`.
- The dragged node cannot be dropped on itself or any of its descendants; those
  targets show no indicator.
- Dropping on the list's empty space below the last row is out of scope; the
  last row's bottom edge covers appending at its parent.

Destination computation for a drop on target `T` by dragged `D`:

1. If the drop is a nest: `parentId = T.id`, `position = number of T's children`.
2. Otherwise `parentId = T.parentId ?? rootId`. Build the target parent's current
   sibling list, remove `D` if present, and set `position` to the index of `T`
   in that list (before) or that index + 1 (after).

Then call the existing `onMove(D.id, parentId, position)`. The server normalizes
and validates; on success the outline refreshes from the returned snapshot, and
on failure the existing error banner explains why.

## Accessibility

- The menu keeps **Move up** and the reparent form, so every move is reachable
  by keyboard and touch.
- Dragging is an enhancement, not the only path. The grab handle is a focusable
  button, but activating it is not required to move; it is a visible affordance.
- A polite live region announces the current drop target while dragging (e.g.
  “Move Overview before Summary” / “Move Overview into Summary”) so screen
  reader users get feedback even though native DnD itself is pointer-only.

## What is left to the builder

- Extract the pure destination calculation into a helper
  (`dragDropTarget.ts`) so it can be unit-tested without DOM geometry.
- Implement the drag state and event wiring in `TreeOutline.tsx`, the handle and
  indicator markup, and the small additions to `styles.css`.
- Mock `getBoundingClientRect` in component tests to exercise the three drop
  zones; assert `onMove` arguments and that non-movable rows/root cannot start a
  drag.
- Keep the existing menu markup and tests untouched.

## Testing plan

- Unit: before/after/nest index math, same-parent reorder (including moving down
  after removal), reparent append, self/descendant rejection.
- Component: drag start only on movable non-root rows; each drop zone calls
  `onMove` once with the computed parent and position; indicator appears and
  clears; menu still works.
- No server changes, so no new server tests; the existing move integration
  coverage stands.
