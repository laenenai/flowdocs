# Writer-first block gutter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the four-icon block gutter with two hover verbs on the left and one status chip on the right, keep instructions visible while writing, and move section chrome into the section header.

**Architecture:** The gutter stays a DOM overlay outside the Yjs document. A pure helper module decides chip state and move eligibility; a new `BlockStatusChip` component renders instructions, notes, and keyboard move actions; `BlockGutter` drops its section/add rows and renders the verbs, the chip lane, and a focus hint. CSS owns the lanes and the narrow fallback.

**Tech Stack:** React 19, Lexical 0.54, Yjs/Hocuspocus, vitest + jsdom + Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-07-block-gutter-writer-first-design.md`

## Global Constraints

- No new dependencies.
- The gutter never enters the document model or Yjs state; only DOM overlays and attributes.
- Server authorization is unchanged; the gutter is UX, not a security boundary.
- Keep `showBlockGutter={false}` working.
- Instructions and note counts must remain reachable without hover (keyboard and pointer).
- Flat documents keep today's insert/drag behaviour.
- `npm run typecheck`, `npm test -w flowdoc`, `npm test -w @lexical-collab/web`, the Playwright e2e, and the live section walkthrough must pass.

## Review Focus

1. A template where every block has instructions must not become a wall of chips; exactly one chip per block.
2. A table or image block must not have the chip overlap its content at any width.
3. The focus hint must never break typing, caret placement, or follow-block position; closing it must restore the block's original margin.
4. A keyboard-only writer must be able to read instructions, jump to notes, and move a block without a pointer.
5. Narrow viewports and RTL text must not put controls over content.

---

### Task 1: Gutter model helpers

**Files:**
- Modify: `packages/react/src/sections/policy.ts`
- Test: `packages/react/src/sections/policy.test.ts`

**Interfaces:**
- Produces:
```ts
export type BlockStatus = 'none' | 'instructions' | 'notes' | 'both';
export function blockStatus(
  block: BlockPolicy | undefined,
  openNotes: number,
): BlockStatus;
export function blockStatusLabel(input: {
  label: string;
  status: BlockStatus;
  openNotes: number;
}): string;
export function canMoveBetween(input: {
  sections: SectionPolicyMap;
  fromSection: string | null;
  toSection: string | null;
  locked: boolean;
}): boolean;
```
- `blockStatusLabel` returns e.g. `Budget: instructions, 2 open notes`, `Budget: instructions`, `Budget: 1 open note`, `Budget`.

- [ ] **Step 1: Write the failing tests**

```ts
it('derives the chip state from instructions and open notes', () => {
  const block = {blockId: 'b1', label: 'Budget', instructions: 'Rows', locked: false};
  expect(blockStatus(block, 0)).toBe('instructions');
  expect(blockStatus({...block, instructions: null}, 2)).toBe('notes');
  expect(blockStatus(block, 2)).toBe('both');
  expect(blockStatus({...block, instructions: null}, 0)).toBe('none');
  expect(blockStatus(undefined, 2)).toBe('notes');
});

it('names the chip for assistive technology', () => {
  expect(blockStatusLabel({label: 'Budget', status: 'both', openNotes: 2}))
    .toBe('Budget: instructions, 2 open notes');
  expect(blockStatusLabel({label: 'Budget', status: 'notes', openNotes: 1}))
    .toBe('Budget: 1 open note');
});

it('refuses a move into a section the caller cannot write or from a locked block', () => {
  const sections = {finance: policy({write: true}), legal: policy({write: false})};
  expect(canMoveBetween({sections, fromSection: 'finance', toSection: 'legal', locked: false})).toBe(false);
  expect(canMoveBetween({sections, fromSection: 'finance', toSection: 'finance', locked: true})).toBe(false);
  expect(canMoveBetween({sections, fromSection: 'finance', toSection: 'finance', locked: false})).toBe(true);
  expect(canMoveBetween({sections: {}, fromSection: null, toSection: null, locked: false})).toBe(true);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -w flowdoc -- src/sections/policy.test.ts`
Expected: FAIL — `blockStatus`, `blockStatusLabel`, `canMoveBetween` are not exported.

- [ ] **Step 3: Implement the helpers in `policy.ts`**

`blockStatus` treats an unknown block as instructions-free; `blockStatusLabel` pluralizes `note`. `canMoveBetween` returns false for `locked`, otherwise delegates to `canMutateRange({sections, touched: [fromSection, toSection]})` so the section policy stays the single authority.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npm test -w flowdoc -- src/sections/policy.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/sections/policy.ts packages/react/src/sections/policy.test.ts
git commit -m "feat(editor): add block status and move helpers"
```

---

### Task 2: Status chip component

**Files:**
- Create: `packages/react/src/sections/BlockStatusChip.tsx`
- Test: `packages/react/src/sections/BlockStatusChip.test.tsx`
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- Consumes: `BlockStatus`, `blockStatus`, `blockStatusLabel` from Task 1.
- Produces:
```ts
export type BlockStatusChipProps = {
  label: string;
  instructions: string | null;
  notes: Array<{id: string; author: string; body: string}>;
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onOpenNote: (threadId: string) => void;
};
```
- Renders a button `className="lce-block-status"` with `aria-expanded`/`aria-controls`, a label from `blockStatusLabel`, and a popover `role="dialog"` with the instructions, the notes (author + body), “Move up”, “Move down”, and “Open in comments”.

- [ ] **Step 1: Write the failing tests (jsdom)**

```tsx
// @vitest-environment jsdom
it('renders nothing without instructions or notes', () => {
  const {container} = render(chip({instructions: null, notes: []}));
  expect(container.querySelector('.lce-block-status')).toBeNull();
});

it('shows the count, opens instructions and notes, and returns focus on Escape', () => {
  render(chip({instructions: 'One row per cost centre.', notes: [
    {id: 't1', author: 'Finance Reviewer', body: 'Is this multi-year?'},
  ]}));
  const trigger = screen.getByRole('button', {name: /Budget: instructions, 1 open note/});
  fireEvent.click(trigger);
  expect(screen.getByText('One row per cost centre.')).toBeTruthy();
  expect(screen.getByText('Is this multi-year?')).toBeTruthy();
  fireEvent.keyDown(document, {key: 'Escape'});
  expect(document.activeElement).toBe(trigger);
});

it('disables move actions the caller cannot perform', () => {
  render(chip({canMoveUp: false, canMoveDown: true}));
  fireEvent.click(screen.getByRole('button', {name: /Budget/}));
  expect((screen.getByRole('button', {name: 'Move up'}) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', {name: 'Move down'}) as HTMLButtonElement).disabled).toBe(false);
});
```

- [ ] **Step 2: Run the tests and confirm they fail**

Run: `npm test -w flowdoc -- src/sections/BlockStatusChip.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the component**

Mirror `InfoPopover`'s accessibility: Escape closes and returns focus, outside click closes, click toggles. The trigger shows `i` when the status includes instructions, a count bubble when it includes notes, and both when both. Export it from `packages/react/src/index.ts`.

- [ ] **Step 4: Run the tests and confirm they pass**

Run: `npm test -w flowdoc -- src/sections/BlockStatusChip.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/sections/BlockStatusChip.tsx packages/react/src/sections/BlockStatusChip.test.tsx packages/react/src/index.ts
git commit -m "feat(editor): add a block status chip for instructions and notes"
```

---

### Task 3: Gutter restructure and CSS

**Files:**
- Modify: `packages/react/src/BlockGutter.tsx`
- Modify: `packages/react/src/editor.css`

**Interfaces:**
- Consumes: `BlockStatusChip` from Task 2; `canMoveBetween` from Task 1.
- Produces: `$gutterSnapshots(sections, blocks)` returns only block rows (exported for tests). No section or add rows.

- [ ] **Step 1: Write the failing headless snapshot test**

```ts
it('returns block rows only, in document order', () => {
  // build a sectioned editor state with finance/legal and three blocks
  const snapshots = editor.getEditorState().read(() => $gutterSnapshots({}, {}));
  expect(snapshots.map((s) => s.kind)).toEqual(['block', 'block', 'block']);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm test -w flowdoc -- src/sections/gutter-snapshot.test.ts`
Expected: FAIL — `$gutterSnapshots` is not exported / still returns section rows.

- [ ] **Step 3: Refactor the gutter**

- Delete `SectionSnapshot`, `AddSnapshot`, the section/add branches in `$gutterSnapshots`, and the `addBlockToSection` path.
- Row content becomes: the verb rail (`+` when writable, `⠿` when writable and unlocked) and, when the block has instructions or open notes, a `<BlockStatusChip>` in the right lane.
- Remove the `InfoPopover` import and the comment-count badge from rows.
- `onMoveUp`/`onMoveDown` find the adjacent sibling inside the same parent and call the existing move path, guarded by `canMoveBetween`. `canMoveUp`/`canMoveDown` are false at the ends, for locked blocks, and when the target section is not writable.
- `notes` maps the block's open `threadIds` to `{id, author: thread.author.name, body: thread.body}`.
- Keep `data-block-id`, hover/active keys, drop handling, and the insert menu.
- Section label/progress/lock already render in the section header via `SectionPolicyPlugin`; do not duplicate them.

- [ ] **Step 4: Rewrite the gutter CSS**

- Rail width ~46px inside the existing 84px content padding; row width ~50px.
- Right lane: `.lce-block-status { position:absolute; right:6px; top:... }`; `.lce-content` right padding 48px.
- Remove `.lce-block-gutter-row--section`, `--add`, `.lce-block-gutter-section-*`, `.lce-block-gutter-add`, `.lce-block-gutter-info`, `.lce-block-gutter-comment`.
- `@media (max-width: 720px)`: hide the right lane; render the chip beside the block from the rail column so it never overlaps text.

- [ ] **Step 5: Run the tests and typecheck**

Run: `npm test -w flowdoc` and `npm run typecheck -w flowdoc`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/react/src/BlockGutter.tsx packages/react/src/editor.css packages/react/src/sections/gutter-snapshot.test.ts
git commit -m "feat(editor): split the gutter into verbs and status"
```

---

### Task 4: Focus instruction hint

**Files:**
- Modify: `packages/react/src/BlockGutter.tsx`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/sections/policy.ts`
- Test: `packages/react/src/sections/policy.test.ts`

**Interfaces:**
- Produces:
```ts
export function showInstructionHint(
  instructions: string | null,
  state: {focused: boolean; empty: boolean},
): boolean;
```
- The hint renders as `.lce-block-instruction-hint` under the focused block, `aria-hidden="true"` (the chip carries the accessible copy), `pointer-events:none`.

- [ ] **Step 1: Write the failing test**

```ts
it('shows the hint only for a focused or empty block with instructions', () => {
  expect(showInstructionHint('Rows', {focused: true, empty: false})).toBe(true);
  expect(showInstructionHint('Rows', {focused: false, empty: true})).toBe(true);
  expect(showInstructionHint('Rows', {focused: false, empty: false})).toBe(false);
  expect(showInstructionHint(null, {focused: true, empty: true})).toBe(false);
});
```

- [ ] **Step 2: Run it and confirm it fails**

Run: `npm test -w flowdoc -- src/sections/policy.test.ts`
Expected: FAIL — not exported.

- [ ] **Step 3: Implement the hint**

Read the active block in the gutter; when `showInstructionHint` is true, store the block element's `style.marginBottom`, set it to `26px`, and render the hint at `top + height + 2` spanning `left: 84px; right: 48px`. On blur, unmount, or block change, restore the stored margin and re-measure. The hint text is the instruction, truncated to one line with CSS.

- [ ] **Step 4: Run the tests and typecheck**

Run: `npm test -w flowdoc` and `npm run typecheck -w flowdoc`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/BlockGutter.tsx packages/react/src/editor.css packages/react/src/sections/policy.ts packages/react/src/sections/policy.test.ts
git commit -m "feat(editor): show block instructions while writing"
```

---

### Task 5: Docs, e2e selectors, and full verification

**Files:**
- Modify: `README.md`
- Modify: `scripts/e2e.mjs`

- [ ] **Step 1: Update the e2e selectors**

Replace the comment-badge assertion (`.lce-block-gutter-comment`) with `.lce-block-status` and assert the accessible name contains the note count. Keep the insert and drag assertions unchanged. Assert the gutter has no `.lce-block-gutter-row--section` and no `.lce-block-gutter-row--add` when a sectioned document is open. Focus a block with instructions and assert `.lce-block-instruction-hint` appears with the instruction text and that moving focus to a block without instructions removes it.

- [ ] **Step 2: Update the README**

Feature story and “Core choices”: schema-2 templates, sections, named section roles, requirements workflow, soft locks. API summary: templates, requirements, approvals, submit/accept/return/reopen, block lock route, `templateRoles`. Persistence list: add `templates`, `document_sections`, `document_blocks`, `document_block_lock_events`, `document_block_signoffs`, `document_status_events`, `comment_blocking_events`, `flowdoc_concurrency_leases`, `flowdoc_imports`, `flowdoc_transfers`. Seed behaviour: plain docs get one paragraph; template docs are seeded from the manifest. Verification numbers: server 1268 with real PG (1205 pass / 63 skip without), flowdoc 94, web 104, MCP 37. Limitations: per-block locks are audited soft controls, not confidentiality; the gutter is section-aware.

- [ ] **Step 3: Run the full gate**

```bash
TEST_DATABASE_URL=postgres://lexical@127.0.0.1:55432/flowdoc_sections_test npm test -w @lexical-collab/server
npm test -w flowdoc
npm test -w @lexical-collab/web
npm test -w @lexical-collab/mcp
npm run typecheck
npm run build
npm run docs:mcp:check
```

Expected: all PASS.

- [ ] **Step 4: Run the browser suite and the live walkthrough**

```bash
WEB_URL=http://localhost:5273 E2E_API_URL=http://localhost:3100 E2E_COLLAB_URL=ws://127.0.0.1:1334 node scripts/e2e.mjs
node /tmp/flowdoc-live-sections.mjs
```

Expected: e2e exit 0; live checks all pass.

- [ ] **Step 5: Commit**

```bash
git add README.md scripts/e2e.mjs
git commit -m "docs: document the writer-first gutter and the shipped template features"
```
