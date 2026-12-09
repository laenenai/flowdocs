# Paragraph Indentation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a writer indent whole paragraphs 0–4 levels from the toolbar or `⌘]`/`⌘[`, persist the level in the collaborative Lexical document, render it in the editor, previews, and HTML export, and make the Markdown behavior explicit.

**Architecture:** Add an `IndentedParagraphNode` (a `ParagraphNode` subclass with a distinct `indented-paragraph` type and a 0–4 `indent` attribute) to the shared editor package, register it through the existing extension graph, and mirror the node in the server headless editor. Commands convert a base paragraph to the indented node in place and back at level 0. The editor renders the level as an inline start margin; HTML export uses `data-indent` plus `margin-inline-start`. Markdown exports an HTML paragraph block so the continuous reader previews keep the indentation; Markdown import intentionally does not reconstruct it.

**Tech Stack:** Lexical, React 19, TypeScript, `@lexical/mdast`, Vitest/Testing Library, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-09-continuous-tree-view-design.md` (Indent paragraph section)

## Global Constraints

- Indent is **whole-paragraph block indent**, 0–4 levels.
- Do **not** overload `Tab`; it stays list nesting/keyboard navigation. Use `⌘]`/`⌘[` on macOS and `Ctrl]`/`Ctrl[` elsewhere.
- Existing paragraphs remain base `ParagraphNode` until first indented.
- Indenting replaces the node in place without changing text, marks, format, or direction.
- Outdenting at 0 converts back to a base `ParagraphNode`.
- The collaborative JSON is the source of truth; undo/redo, copy/paste, collaboration, and RTL must work.
- Markdown export must not crash and must keep indentation visible in the continuous preview; Markdown import on the server may flatten it (documented).
- No new runtime dependency.

## Review Focus

- Indenting a selection with mixed paragraph types changes only paragraph blocks, clamps at 4, and preserves inline marks.
- Outdenting at 0 returns a base paragraph; a second outdent is a no-op.
- A structural change (tree version) or reload reopens the same levels.
- Previews fetched through the Markdown endpoint show the same visual indent as the editor.
- RTL uses a logical inline-start margin, not a hard-coded left margin.
- Keyboard shortcuts do not fire inside a read-only editor or a protected/locked section.

---

### Task 1: Indented paragraph node and registration

**Files:**
- Create: `packages/react/src/writing/IndentedParagraphNode.tsx`
- Create: `packages/react/src/writing/IndentedParagraphNode.test.ts`
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- Produces:
  ```ts
  export const INDENTED_PARAGRAPH_TYPE = 'indented-paragraph';
  export const MAX_PARAGRAPH_INDENT = 4;
  export function $createIndentedParagraphNode(indent?: number): IndentedParagraphNode;
  export function $isIndentedParagraphNode(node: unknown): node is IndentedParagraphNode;
  export const IndentedParagraphExtension: LexicalExtension<...>;
  ```
- `IndentedParagraphNode extends ParagraphNode`; `getType()` returns `INDENTED_PARAGRAPH_TYPE`; the level uses the inherited `getIndent()/setIndent()` so JSON and HTML round-trip with Lexical's built-in element fields.

- [ ] **Step 1: Write the failing node tests**

In `IndentedParagraphNode.test.ts` (`// @vitest-environment jsdom`), build an editor from `IndentedParagraphExtension` plus `RichTextExtension` and assert:
- `$createIndentedParagraphNode(2)` reports type `indented-paragraph`, indent `2`, and is a `ParagraphNode`.
- `createDOM` emits `<p>` with `data-indent="2"` and `style.marginInlineStart === '3rem'`; indent `0` emits no margin and may omit `data-indent`.
- `updateDOM` adds the margin when the level rises and removes it at `0`.
- JSON: append text with bold format, `editor.getEditorState().toJSON()`, parse into a fresh editor, and read back the same type, level, text, and format.
- `$createIndentedParagraphNode(9)` clamps to `4`.
- A plain `$createParagraphNode()` in the same editor stays `paragraph`.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w flowdoc -- src/writing/IndentedParagraphNode.test.ts`
Expected: FAIL on missing module.

- [ ] **Step 3: Implement the node and CSS**

Implement the class with:
- `static getType()`, `static clone(node)`, `static importJSON` (read `indent`, clamp, set format/direction), and `exportJSON` (spread `super.exportJSON`, override `type`, set `version: 1`).
- `createDOM(config)` calls `super.createDOM(config)` then applies `data-indent` and `style.marginInlineStart = `${indent * 1.5}rem`` when `indent > 0`.
- `updateDOM(prevNode, dom, config)` updates only when the level changed and returns `false`.
- `canIndent()` is not needed; keep Lexical's built-in `insertNewAfter` but override it to return an indented paragraph at the same level so Enter continues the indentation.
- A `normalizeIndent(value)` helper clamps to `0..MAX_PARAGRAPH_INDENT`.

Add to `extensions.ts`:
```ts
export const IndentedParagraphExtension = defineExtension({
  name: 'flowdoc/IndentedParagraph',
  nodes: () => [IndentedParagraphNode],
});
```
The node type is distinct, so it registers alongside `RichTextExtension`'s base `ParagraphNode`; do **not** replace the base paragraph. Task 2 adds the shortcut registration.

Add CSS:
```css
.lce-paragraph[data-indent] { margin-inline-start: 1.5rem; }
```
and per-level attribute rules (`[data-indent='2']`, etc.) so the editor DOM keeps a logical inline-start margin even before the inline style is applied.

Export the node and helpers from `index.ts`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w flowdoc -- src/writing/IndentedParagraphNode.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/writing/IndentedParagraphNode.tsx packages/react/src/writing/IndentedParagraphNode.test.ts \
  packages/react/src/extensions.ts packages/react/src/editor.css packages/react/src/index.ts
git commit -m "feat(editor): add an indented paragraph node"
```

---

### Task 2: Commands, keyboard shortcuts, and toolbar controls

**Files:**
- Create: `packages/react/src/writing/indentCommands.ts`
- Create: `packages/react/src/writing/indentCommands.test.ts`
- Modify: `packages/react/src/Toolbar.tsx`
- Modify: `packages/react/src/Toolbar.test.tsx`
- Modify: `packages/react/src/extensions.ts`

**Interfaces:**
- Produces:
  ```ts
  export function $adjustParagraphIndent(delta: -1 | 1): boolean;
  export function registerIndentShortcuts(editor: LexicalEditor): () => void;
  ```
- `registerIndentShortcuts` listens on `KEY_DOWN_COMMAND` and handles `Meta+]`/`Ctrl+]` → `+1`, `Meta+[`/`Ctrl+[` → `-1`, returning `true` when a paragraph changed.

- [ ] **Step 1: Write the failing command tests**

In `indentCommands.test.ts` (`// @vitest-environment jsdom`):
- Selecting two base paragraphs and applying `+1` converts both to `indented-paragraph` level `1`, keeps their text and bold marks, and leaves a heading untouched.
- Applying `+1` four times clamps at `4`; a fifth call is a no-op.
- Applying `-1` at `1` returns a base `ParagraphNode`; applying `-1` again is a no-op.
- A collapsed selection indents the containing paragraph.
- `registerIndentShortcuts` handles `Meta+]` on macOS and `Ctrl+]` elsewhere; `Tab` is left untouched.
- A read-only editor does not change indentation when the shortcut fires.

- [ ] **Step 2: Write the failing toolbar assertions**

In `Toolbar.test.tsx`, assert two labelled buttons:
- `Increase indent` and `Decrease indent`;
- `Decrease indent` is disabled when the caret paragraph is at level 0;
- `Increase indent` is disabled at level 4;
- clicking each dispatches the adjustment and updates the DOM `data-indent`;
- the buttons are absent when the toolbar policy denies mutations.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w flowdoc -- src/writing/indentCommands.test.ts src/Toolbar.test.tsx`
Expected: FAIL on missing commands/buttons.

- [ ] **Step 4: Implement the commands and UI**

Implement `$adjustParagraphIndent` by collecting the selected block nodes (`selection.getNodes()` plus their top-level block parents, deduplicated), skipping non-paragraph blocks, and converting/reverting each:
- next level `0` from an indented node → `node.replace($createParagraphNode())` with children/format/direction copied;
- otherwise set the level on an indented node, or replace a base paragraph with `$createIndentedParagraphNode(nextLevel)` copying children/format/direction/text format/style.

Register the shortcuts in `IndentedParagraphExtension` with `register: registerIndentShortcuts`.

Add two `ToolbarButton`s in their own group, using the same `canMutateNow()` guard as the other block controls and `disabled` at the bounds. Use `aria-label` `Increase indent` / `Decrease indent` and titles that show the shortcut. Icon text: `→|` and `|←` or equivalent, with `aria-hidden`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test -w flowdoc -- src/writing/indentCommands.test.ts src/Toolbar.test.tsx`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/react/src/writing/indentCommands.ts packages/react/src/writing/indentCommands.test.ts \
  packages/react/src/Toolbar.tsx packages/react/src/Toolbar.test.tsx packages/react/src/extensions.ts
git commit -m "feat(editor): indent paragraphs from the toolbar and keyboard"
```

---

### Task 3: Server node, HTML export, and preview rendering

**Files:**
- Create: `packages/server/src/indented-paragraph-node.ts`
- Create: `packages/server/src/indented-paragraph-node.test.ts`
- Modify: `packages/server/src/editor.ts`
- Modify: `packages/react/src/translation/markdownHtml.ts`
- Create: `packages/react/src/translation/markdownHtml.indent.test.ts`

**Interfaces:**
- Consumes: `INDENTED_PARAGRAPH_TYPE`, `MAX_PARAGRAPH_INDENT`, and the JSON shape from Task 1.
- Produces:
  - Server `IndentedParagraphNodeExtension` registered in `createHeadlessEditor`.
  - `markdownHtml.ts` renders the HTML paragraph block from Task 3 into an indented preview paragraph.

- [ ] **Step 1: Write the failing server tests**

In `indented-paragraph-node.test.ts`:
- Import a serialized document containing an `indented-paragraph` level `2` with bold text; read it back as `IndentedParagraphNode` with level `2`.
- `$generateHtmlFromNodes` on that document emits a `<p>` with `data-indent="2"` and a logical `margin-inline-start`/`padding-inline-start`.
- `$convertToMarkdownString()` on an indented paragraph produces a parseable Markdown block whose raw HTML opens with `<p data-indent="2">` and contains the text. The call must not throw or drop the paragraph.
- A base paragraph still exports as ordinary Markdown.

- [ ] **Step 2: Run the server tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/indented-paragraph-node.test.ts`
Expected: FAIL on an unregistered `indented-paragraph` node.

- [ ] **Step 3: Implement the server node and Markdown mapping**

Mirror the client class in `packages/server/src/indented-paragraph-node.ts` (same type, version, clamp, `importJSON`/`exportJSON`, `exportDOM` adding `data-indent` and `margin-inline-start`). Register it in `createHeadlessEditor`.

For Markdown export, register a rule for `INDENTED_PARAGRAPH_TYPE` that returns a raw HTML block:
```
<p data-indent="2">

embedded Markdown

</p>
```
Use `@lexical/mdast`'s `rawHtmlBlock` with `{flow: ctx.exportChildren(node)}` if available (and register `MdastHtmlExtension`). If the serializer requires DOM-only state on the server, fall back to a plain `html` mdast node whose value is `<p data-indent="N">` plus the paragraph's plain text, and pin that flatter shape in the test. The rule must never throw.

Do **not** add a server import rule for the HTML block; server-side Markdown import intentionally creates a base paragraph (indent flattened). Document this in the test name.

- [ ] **Step 4: Render indentation in the continuous preview**

In `markdownHtml.ts`, register the indent node and `MdastHtmlExtension` in `translationExtension`, and provide the same `importDOM` rule as the editor (`p[data-indent]` reads the level). Add `markdownHtml.indent.test.ts`:
- `markdownToHtml('<p data-indent="2">\n\nHello\n\n</p>')` returns HTML whose paragraph has `data-indent="2"` and a non-zero `margin-inline-start`;
- a normal paragraph is unchanged;
- a level above 4 clamps.

Run: `npm test -w flowdoc -- src/translation/markdownHtml.indent.test.ts`
Expected: PASS after the registration.

- [ ] **Step 5: Run both suites**

```bash
npm test -w @lexical-collab/server -- src/indented-paragraph-node.test.ts
npm test -w flowdoc -- src/translation/markdownHtml.indent.test.ts
```
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/indented-paragraph-node.ts packages/server/src/indented-paragraph-node.test.ts \
  packages/server/src/editor.ts packages/react/src/translation/markdownHtml.ts \
  packages/react/src/translation/markdownHtml.indent.test.ts
git commit -m "feat(server): persist and render indented paragraphs"
```

---

### Task 4: Browser proof and documentation

**Files:**
- Modify: `scripts/app-tree-e2e.mjs`
- Modify: `docs/superpowers/specs/2026-12-09-continuous-tree-view-design.md` (mark the indent decision as shipped)
- Modify: `apps/flowdoc-app/web/src/styles.css` only if preview paragraph spacing needs a tweak

- [ ] **Step 1: Add the failing browser assertions**

After the blank-tree section is edited, in `runTreeProof`:
- click into the editor, select the paragraph, press `⌘]`/`Ctrl+]` twice;
- assert the editor paragraph has `data-indent="2"` and a non-zero inline-start margin;
- press `⌘[`/`Ctrl[` once and assert `data-indent="1"`;
- reload, reopen the section, and assert the level survives;
- assert the read-only preview for that section renders the same `data-indent` after leaving the editor.

- [ ] **Step 2: Run the proof to verify it fails**

Run: `APP_ISOLATED=1 node scripts/app-tree-e2e.mjs`
Expected: FAIL until the shortcuts and preview rendering are wired.

- [ ] **Step 3: Implement any remaining wiring**

Update selectors, wait for the collab debounce after the shortcut, and use the same `APP_ISOLATED` stack. Keep the existing continuous-view checks. If the preview fetch is still in flight, wait for `.section-preview[data-indent="1"]` rather than a fixed timeout.

- [ ] **Step 4: Run the full verification**

```bash
npm test -w flowdoc
npm test -w @lexical-collab/server
npm test -w @flowdoc/app-web
npm run typecheck -w flowdoc
npm run typecheck -w @lexical-collab/server
npm run typecheck -w @flowdoc/app-web
npm run build -w flowdoc
npm run build -w @flowdoc/app-web
APP_ISOLATED=1 node scripts/app-tree-e2e.mjs
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/app-tree-e2e.mjs docs/superpowers/specs/2026-12-09-continuous-tree-view-design.md apps/flowdoc-app/web/src/styles.css
git commit -m "test(editor): prove paragraph indentation end to end"
```

---

## Self-Review

- Spec coverage: 0–4 levels, whole-paragraph semantics, `⌘]`/`⌘[`, JSON persistence, HTML/CSS mapping, Markdown decision, preview parity, RTL, undo/copy/paste, and tests.
- The node type is distinct so existing base paragraphs are untouched until first indented.
- Markdown is explicitly HTML-block based; server-side re-import flattens indentation by design, and the test names that limitation.
- The browser proof covers the actual continuous reader, not only the editor.
- Indent remains a separate editor-package phase; the continuous-view branch is already merged and is not touched by these tasks.
