# Commands and mentions — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans
> to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Add `/` block commands and `@` body mentions to the FlowDoc editor,
with host-supplied people search and host-defined commands.

**Architecture:** A new inline `mention` decorator node plus two
`LexicalTypeaheadMenuPlugin` instances. FlowDoc owns triggers, menus, ARIA,
filtering, and insertion; the host supplies `mentions.search` and
`commands.items`. The server gains a headless node twin, validator entries, and
a Markdown rule.

**Spec:** `docs/superpowers/specs/2026-12-07-commands-mentions-design.md`

## Global constraints

- No new dependencies.
- The host never receives a Lexical editor import requirement; commands get
  `insertText` (and may ignore it).
- Read-only/locked sections refuse commands and mentions.
- Stored mention payload is `{id, label}` only.
- `showBlockGutter={false}` stays unaffected.
- Existing block menu, toolbar, and section policy keep working.

---

### Task 1: Mention node and normalization

**Files:**
- Create: `packages/react/src/mentions/MentionNode.tsx`
- Create: `packages/react/src/mentions/types.ts`
- Test: `packages/react/src/mentions/MentionNode.test.ts`

- [ ] Write failing tests: JSON round-trip, `getTextContent()` is the label,
  `isInline()` true, an invalid id imports as plain text, labels truncate to
  the client limit, control characters are rejected.
- [ ] Run and watch them fail (module missing).
- [ ] Implement `normalizeMentionPayload`, constants, `MentionNode`
  (`DecoratorNode<JSX.Element>`), `$createMentionNode`, `$isMentionNode`.
  `createDOM` returns a `span.lce-mention` with `contenteditable="false"` and
  `data-mention-id`; `importJSON` degrades invalid payloads via
  `$createTextNode(label)`.
- [ ] Run tests and typecheck.
- [ ] Commit.

### Task 2: Mentions config, context, and renderer

**Files:**
- Create: `packages/react/src/mentions/MentionsContext.tsx`
- Modify: `packages/react/src/mentions/MentionNode.tsx`

- [ ] Test the renderer through the node: with no config the label renders;
  with a host `render`, the custom component renders; a throwing renderer
  falls back to the label.
- [ ] Implement `MentionsProvider`/`useMentionsConfig` and an error boundary
  inside `MentionNode.decorate`.
- [ ] Commit.

### Task 3: Typeahead menu view

**Files:**
- Create: `packages/react/src/typeahead/TypeaheadMenu.tsx`
- Create: `packages/react/src/typeahead/typeahead.css`
- Test: `packages/react/src/typeahead/TypeaheadMenu.test.tsx`

- [ ] Test: renders a listbox with options, marks the selected option,
  calls `onSelect`, shows an empty state, and does not steal pointer focus
  (`onMouseDown` prevented).
- [ ] Implement a presentational menu (no plugin) plus CSS.
- [ ] Commit.

### Task 4: Command model and shared block actions

**Files:**
- Create: `packages/react/src/commands/blockCommands.ts`
- Create: `packages/react/src/commands/commandOptions.ts`
- Modify: `packages/react/src/Toolbar.tsx`
- Test: `packages/react/src/commands/commandOptions.test.ts`

- [ ] Test filtering by label/keyword/id, built-in order, image/anchor
  inclusion only when configured, host items appended, and
  `includeBuiltins: false`.
- [ ] Extract `applyBlockKind` and table insertion from `Toolbar` into
  `blockCommands.ts`; have `Toolbar` call them (behaviour unchanged).
- [ ] Implement `CommandOption` and `buildCommandOptions`.
- [ ] Run `npm test -w flowdoc` and typecheck.
- [ ] Commit.

### Task 5: Slash and mention plugins

**Files:**
- Create: `packages/react/src/commands/SlashCommandPlugin.tsx`
- Create: `packages/react/src/mentions/MentionPlugin.tsx`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/react/src/index.ts`

- [ ] Implement both plugins on `LexicalTypeaheadMenuPlugin`.
- [ ] Mention search: debounce, abort, cap results, loading/empty states.
- [ ] Preflight `$canMutateSelection` before applying either selection.
- [ ] Mount both inside `EditorWorkspace`; add props and provider wiring.
- [ ] Add mention chip and menu styles.
- [ ] Run tests/typecheck/build.
- [ ] Commit.

### Task 6: Server node, validation, and Markdown

**Files:**
- Create: `packages/server/src/mention-node.ts`
- Modify: `packages/server/src/editor.ts`
- Modify: `packages/server/src/flowdoc/document.ts`
- Test: `packages/server/src/mention-node.test.ts`
- Test: `packages/server/src/flowdoc/document.test.ts`

- [ ] Write failing tests: mention allowed inline, unknown fields rejected,
  over-long/control-char payloads degrade to text, Markdown exports
  `@label`, JSON round-trips.
- [ ] Implement the headless node + mdast export rule, register it, extend
  `KNOWN_NODE_TYPES`, `NODE_FIELDS`, `INLINE_CHILDREN`, and `LINK_CHILDREN`.
- [ ] Run the server tests.
- [ ] Commit.

### Task 7: Host demo and documentation

**Files:**
- Modify: `apps/web/src/pages/DocumentPage.tsx`
- Modify: `README.md`

- [ ] Supply a small demo directory through `mentions` and one host command
  (`Insert date`) through `commands`.
- [ ] Document the split, the API, and the body-only mention decision.
- [ ] Commit.

### Task 8: E2E and full verification

**Files:**
- Modify: `scripts/e2e.mjs`

- [ ] In a fresh document, type `/table`, choose Table, assert the table.
- [ ] Type `@fin`, choose Finance Reviewer, assert the mention chip and its
  accessible text. Assert that no mention menu remains.
- [ ] Run the gate: server (real PG), flowdoc, web, MCP, typecheck, build,
  docs check.
- [ ] Run Playwright and the live section walkthrough.
- [ ] Commit and report.
