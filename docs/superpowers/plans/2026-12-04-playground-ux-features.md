# Playground-Inspired UX Features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add four high-impact editing UX features modeled on the Lexical playground: a floating selection toolbar, an inline comment composer, a block type/insert menu, and a table action bar.

**Architecture:** Each feature is a focused React component rendered in a portal over the editor. Shared state stays in `CollaborativeEditor`; presentational menus/composers receive anchors and callbacks. No Yjs or comments-API schema changes.

**Tech Stack:** React 19, Lexical 0.54.0 (`@lexical/table`, `@lexical/list`, `@lexical/rich-text`), `react-dom` portals, Playwright E2E, tsup, TypeScript.

**Spec:** The approved playground feature list from the 2026-12-04 conversation. Relevant decisions are in `docs/DECISION_LOG.md`.

## Global Constraints

- Keep every Lexical package at `0.54.0`; do not add dependencies unless the task names one.
- All CSS classes must be namespaced with `lce-`.
- Floating UI must render through a `react-dom` portal to `document.body` and use `position: fixed` so it is not clipped by the editor card.
- Every floating control must close on Escape, must not steal the editor selection on mousedown, and must be keyboard reachable.
- The workspace is not a git repository; no commits. Use the listed commands as checkpoints.
- Run `npm run build -w @lexical-collab/react` before `npm run e2e`.
- Keep the existing comments adapter contract and resolved-thread hiding behavior unchanged.

## Review Focus

- Selection toolbar must disappear for a collapsed selection and for selections outside the editor.
- Inline comment submit must not duplicate the sidebar composer; cancel must remove the pending mark.
- Block menu insertion after a list or table must not create an invalid empty list item or orphan block.
- Table actions must work from any cell, including the last row/column, and must not crash when the selection leaves the table.
- RTL/Arabic selections: toolbar and composer positioning must remain on-screen and usable with right-to-left text.

---

### Task 1: Floating selection toolbar

**Files:**
- Create: `packages/react/src/FloatingToolbar.tsx`
- Create: `packages/react/src/floating-toolbar.css`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Produces: `export function FloatingToolbar({onAddComment}: {onAddComment?: () => void}): JSX.Element | null`
- Consumes: `useLexicalComposerContext`, `FORMAT_TEXT_COMMAND`, `TOGGLE_LINK_COMMAND`, `$getSelection`, `$isRangeSelection`.

- [ ] **Step 1: Add the failing E2E assertion**

After the first bidirectional-sync log, select five characters of the typed text and assert the toolbar:

```js
await pageA.locator('.lce-content').click();
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 5; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
await pageA.locator('.lce-floating-toolbar').waitFor({timeout: 15000});
await pageA.getByRole('button', {name: 'Bold', exact: true}).click();
await pageA.locator('.lce-content strong').first().waitFor({timeout: 15000});
console.log('floating toolbar: ok');
```

- [ ] **Step 2: Run E2E and verify it fails**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: FAIL waiting for `.lce-floating-toolbar`.

- [ ] **Step 3: Implement `FloatingToolbar`**

Create the component with:
- `useLexicalComposerContext`.
- A `selectionchange`/`editor.registerUpdateListener` sync that hides the toolbar when the selection is collapsed, outside the editor root, or has a zero-size rect.
- `getBoundingClientRect()` for the current range; position `top = rect.top - 48`, horizontally centered on the range, clamped to an 8px viewport margin.
- Buttons: Bold, Italic, Underline, Strikethrough, Inline code, Add link, Add comment (only when `onAddComment` is set).
- `onMouseDown={(event) => event.preventDefault()}` on the toolbar so clicking keeps the editor selection.
- `createPortal(..., document.body)`.
- Recompute on window `scroll` and `resize`.

- [ ] **Step 4: Add the toolbar CSS**

Create `floating-toolbar.css` with `.lce-floating-toolbar`, `.lce-floating-toolbar-button`, active/selected states, and a small shadow. Keep it compact and non-wrapping.

- [ ] **Step 5: Mount the toolbar**

In `CollaborativeEditor.tsx`, render `<FloatingToolbar onAddComment={comments ? beginComment : undefined} />` after `<Toolbar ... />`.

- [ ] **Step 6: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS with `floating toolbar: ok`.

---

### Task 2: Inline comment composer

**Files:**
- Create: `packages/react/src/comments/InlineCommentComposer.tsx`
- Create: `packages/react/src/comments/inline-comment-composer.css`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Produces: `export function InlineCommentComposer({anchor, author, error, onSubmit, onCancel}: InlineCommentComposerProps): JSX.Element`
- `anchor: {top: number; left: number; width: number; height: number}`
- `author: CommentAuthor`
- `onSubmit: (body: string) => Promise<void>`
- `onCancel: () => void`
- `error?: string | null`

- [ ] **Step 1: Update the E2E comment flow to use the inline composer**

Replace the panel composer interaction with:

```js
const inlineComposer = pageA.locator('.lce-inline-comment');
await inlineComposer.waitFor({timeout: 15000});
await inlineComposer.getByLabel('Comment body').fill('Please review this section.');
await inlineComposer.getByRole('button', {name: 'Add comment', exact: true}).click();
await commentsPanel.getByText('Please review this section.').waitFor({timeout: 15000});
```

Add an assertion that the selection mark still exists after cancel on a second comment attempt, then cancel it.

- [ ] **Step 2: Run E2E and verify it fails**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: FAIL waiting for `.lce-inline-comment`.

- [ ] **Step 3: Implement `InlineCommentComposer`**

Render a portal/fixed card containing:
- The quote preview.
- Author name/avatar.
- `<textarea aria-label="Comment body" autoFocus>`.
- `Add comment` submit and `Cancel` buttons.
- Escape cancels; `Meta+Enter`/`Ctrl+Enter` submits.
- The submit button is disabled while the body is empty or busy.
- On submission failure, show the error and keep the draft.

- [ ] **Step 4: Capture the selection anchor and mount the composer**

In `CollaborativeEditor.tsx`:
- Extend `pendingComment` to `{id: string; quote: string; anchor: {top; left; width; height} | null}`.
- In `beginComment`, after adding the mark, capture `window.getSelection()?.getRangeAt(0).getBoundingClientRect()` into `anchor`.
- Render `<InlineCommentComposer ...>` when `pendingComment?.anchor` is present.
- Pass `pending={pendingComment?.anchor ? null : pendingComment}` to `CommentsPanel` so the sidebar composer is only the fallback.
- Keep `cancelPendingComment` and `submitPendingComment` behavior unchanged.

- [ ] **Step 5: Add the composer CSS**

Create `inline-comment-composer.css` with the fixed card, quote, textarea, actions, and mobile max-width (`min(360px, calc(100vw - 24px))`).

- [ ] **Step 6: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS with the inline comment flow and the existing reply/resolve checks.

---

### Task 3: Block type menu and gutter insert menu

**Files:**
- Create: `packages/react/src/BlockMenu.tsx`
- Create: `packages/react/src/block-menu.css`
- Modify: `packages/react/src/Toolbar.tsx`
- Modify: `packages/react/src/BlockGutter.tsx`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Produces:
  - `export type BlockMenuKind = 'paragraph' | 'h1' | 'h2' | 'h3' | 'quote' | 'bullet' | 'number' | 'check' | 'table'`
  - `export function BlockMenu({anchor, mode, onClose, onSelect}: BlockMenuProps): JSX.Element`
  - `anchor: {top: number; left: number}`, `mode: 'turn-into' | 'insert'`
- Consumes: `$createParagraphNode`, `$createHeadingNode`, `$createQuoteNode`, `$createListNode`, `$createListItemNode`, `INSERT_TABLE_COMMAND`.

- [ ] **Step 1: Add the failing E2E assertions**

Add:
```js
await pageA.getByRole('button', {name: 'Block type'}).click();
await pageA.getByRole('menuitem', {name: 'Heading 2'}).click();
await pageA.locator('.lce-content h2').first().waitFor({timeout: 15000});
console.log('block type menu: ok');

const insertBlock = pageA.locator('.lce-block-gutter-row--visible').first();
await insertBlock.getByRole('button', {name: 'Insert block below'}).click();
await pageA.getByRole('menuitem', {name: 'Bullet list'}).click();
await pageA.locator('.lce-content ul').first().waitFor({timeout: 15000});
console.log('gutter insert menu: ok');
```

- [ ] **Step 2: Run E2E and verify it fails**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: FAIL waiting for the `Block type` button.

- [ ] **Step 3: Implement `BlockMenu`**

Render a portal menu with `role="menu"` and `role="menuitem"` buttons for:
Paragraph, Heading 1, Heading 2, Heading 3, Quote, Bullet list, Numbered list, Check list, Table.
Close on Escape, outside click, and item selection. Support Up/Down/Enter keyboard navigation.

- [ ] **Step 4: Replace the toolbar block buttons with a `Block type` dropdown**

In `Toolbar.tsx`:
- Keep undo/redo and the text-format groups.
- Replace the paragraph/H1/H2/H3/quote and list groups with one button labelled `Block type` that opens `BlockMenu` in `turn-into` mode.
- Use `changeBlockKind`/`toggleList` for selection; add `INSERT_CHECK_LIST_COMMAND` for `check`.
- Extend `BlockKind`/`readToolbarState` to recognize the `check` list type.
- Remove the old separate list buttons from the toolbar but keep the table/link/comment groups.

- [ ] **Step 5: Open `BlockMenu` from the gutter plus button**

In `BlockGutter.tsx`:
- Replace the direct `insertAfter` paragraph call with menu state anchored to the plus button.
- Implement `insertBlockAfter(blockKey, kind)`:
  - Paragraph/heading/quote: create, insert after, select.
  - Bullet/number/check: create a `ListNode` with one `ListItemNode`, insert after, select the list start.
  - Table: insert a paragraph after, select it, and dispatch `INSERT_TABLE_COMMAND` with 3 rows and 3 columns.
- Close the menu after insertion.

- [ ] **Step 6: Add the menu CSS**

Create `block-menu.css` with fixed positioning, min-width 190px, menu item hover/focus states, and shortcut labels.

- [ ] **Step 7: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS with `block type menu: ok` and `gutter insert menu: ok`.

---

### Task 4: Table action bar

**Files:**
- Create: `packages/react/src/TableActionBar.tsx`
- Create: `packages/react/src/table-action-bar.css`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Test: `scripts/e2e.mjs`

**Interfaces:**
- Produces: `export function TableActionBar(): JSX.Element | null`
- Consumes: `$getTableCellNodeFromLexicalNode`, `$getTableNodeFromLexicalNodeOrThrow`, `$insertTableRowAtSelection`, `$insertTableColumnAtSelection`, `$deleteTableRowAtSelection`, `$deleteTableColumnAtSelection`.

- [ ] **Step 1: Add the failing E2E table assertion**

After the existing table insertion check:
```js
await pageA.locator('.lce-content table td').first().click();
await pageA.locator('.lce-table-actions').waitFor({timeout: 15000});
const rowsBefore = await pageA.locator('.lce-content table tr').count();
await pageA.getByRole('button', {name: 'Add row below'}).click();
await pageA.waitForFunction(
  (count) => document.querySelectorAll('.lce-content table tr').length === count + 1,
  rowsBefore,
  {timeout: 15000},
);
await pageA.getByRole('button', {name: 'Add column right'}).click();
console.log('table action bar: ok');
```

- [ ] **Step 2: Run E2E and verify it fails**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: FAIL waiting for `.lce-table-actions`.

- [ ] **Step 3: Implement `TableActionBar`**

On selection/update changes:
- Read the anchor selection; find the containing `TableCellNode`.
- Show only when a cell is selected.
- Position a fixed toolbar at the table element's top-right, clamped to the viewport.
- Buttons: `Add row below`, `Add column right`, `Delete row`, `Delete column`.
- Use editor updates with `{discrete: true}` and `onMouseDown` preventDefault.
- Hide when the selection leaves the table or the table becomes invalid.

- [ ] **Step 4: Add the bar CSS**

Create `table-action-bar.css` with a compact horizontal toolbar and subtle shadow.

- [ ] **Step 5: Mount the bar**

Render `<TableActionBar />` inside the editor main area (sibling of the content editable and gutter).

- [ ] **Step 6: Rebuild and run E2E**

Run: `npm run build -w @lexical-collab/react && npm run e2e`
Expected: PASS with `table action bar: ok`.

---

### Final verification

- [ ] Run `npm run typecheck`
- [ ] Run `npm test`
- [ ] Run `npm run build`
- [ ] Run `npm run smoke:collab`
- [ ] Run `npm run smoke:history`
- [ ] Run `npm run smoke:mcp`
- [ ] Run `npm run e2e`
- [ ] Update `README.md` and `docs/DECISION_LOG.md` with the new editor controls.
- [ ] Refresh `docs/screenshots/editor-e2e.png`.
