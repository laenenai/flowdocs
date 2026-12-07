# Writing polish — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans.
> Implement inline, test-first, and commit each task.

**Goal:** Add markdown shortcuts, auto-linking, a floating link editor,
dividers, and richer table insertion/actions without changing the server
schema.

**Spec:** `docs/superpowers/specs/2026-12-07-writing-polish-design.md`

## Constraints

- No new third-party dependency. `@lexical/markdown` becomes explicit (same
  version, already transitive).
- The gutter, slash commands, mentions, sections, locks, and comments keep
  working.
- `npm test -w flowdoc`, `npm run typecheck`, build, Playwright, and the live
  walkthrough must pass.

---

### Task 1: Markdown shortcuts and auto-linking

**Files:**
- Modify: `packages/react/package.json`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Create: `packages/react/src/writing/linkMatchers.ts`
- Test: `packages/react/src/writing/linkMatchers.test.ts`
- Modify: `scripts/e2e.mjs`

- [ ] Write failing matcher tests (http/https, www, email, punctuation).
- [ ] Implement `LINK_MATCHERS` with `createLinkMatcherWithRegExp`.
- [ ] Mount `MarkdownShortcutPlugin` and `AutoLinkPlugin` in the editor when
  not read-only; transformers are HEADING, QUOTE, UNORDERED_LIST,
  ORDERED_LIST, CHECK_LIST.
- [ ] Export the matcher module for tests.
- [ ] Add an e2e step: typing `## ` at the start of an empty block creates a
  heading, and typing a URL links it.
- [ ] Run tests/typecheck; commit.

### Task 2: Divider

**Files:**
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/BlockMenu.tsx`
- Modify: `packages/react/src/commands/blockCommands.ts`
- Modify: `packages/react/src/commands/commandOptions.ts`
- Test: `packages/react/src/commands/commandOptions.test.ts`

- [ ] Extend the command-option test with `divider`.
- [ ] Register `HorizontalRuleExtension`; add the theme class and CSS.
- [ ] Add `divider` to `BlockMenuKind`, the menu list, and
  `applyBlockMenuKind` via `INSERT_HORIZONTAL_RULE_COMMAND`.
- [ ] Run tests/typecheck; commit.

### Task 3: Floating link editor

**Files:**
- Create: `packages/react/src/writing/LinkEditor.tsx`
- Create: `packages/react/src/writing/link-editor.css`
- Test: `packages/react/src/writing/LinkEditor.test.tsx`
- Modify: `packages/react/src/Toolbar.tsx`
- Modify: `packages/react/src/FloatingToolbar.tsx`
- Modify: `packages/react/src/CollaborativeEditor.tsx`

- [ ] Write component tests: shows the current URL, submits on Enter, Remove,
  Escape, and outside click.
- [ ] Implement the popover component and an `OPEN_LINK_EDITOR_COMMAND`.
- [ ] Implement the plugin: auto-open for a caret inside a link; position at
  the link or selection rect; apply `TOGGLE_LINK_COMMAND`.
- [ ] Replace both `window.prompt` calls with the command.
- [ ] Add e2e: select text, press Link, type a URL, assert the anchor.
- [ ] Run tests/typecheck; commit.

### Task 4: Table size picker and table actions

**Files:**
- Create: `packages/react/src/TableSizePicker.tsx`
- Create: `packages/react/src/table-size-picker.css`
- Test: `packages/react/src/TableSizePicker.test.tsx`
- Modify: `packages/react/src/commands/blockCommands.ts`
- Modify: `packages/react/src/commands/SlashCommandPlugin.tsx`
- Modify: `packages/react/src/Toolbar.tsx`
- Modify: `packages/react/src/TableActionBar.tsx`
- Modify: `packages/react/src/table-action-bar.css`
- Test: `packages/react/src/sections/gutter-snapshot.test.ts` (unchanged) or a
  new headless table-actions test.

- [ ] Write size-picker tests (hover preview, click dimensions, Escape).
- [ ] Implement the picker; use it from `/table` and the block menu.
- [ ] Parameterize `insertTableAtSelection(editor, {rows, columns})`.
- [ ] Extend the table action bar: header row/column toggles, merge/unmerge,
  insert above/below and left/right, delete table. Keep existing quick
  buttons. Show the bar for table selections.
- [ ] Add a headless test for header toggles and merge/unmerge.
- [ ] E2E: pick 2×3, toggle the header row, merge two cells.
- [ ] Run tests/typecheck/build; commit.

### Task 5: Docs, e2e, full gate

- [ ] README: mention markdown shortcuts, auto-link, link editor, divider,
  table size picker and table actions.
- [ ] Run the full gate, Playwright, and the live walkthrough.
- [ ] Commit.
