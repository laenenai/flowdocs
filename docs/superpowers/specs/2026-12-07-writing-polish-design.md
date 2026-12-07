# Writing polish — design

**Date:** 2026-12-07
**Status:** Approved in conversation ("I agree with the next slice 1-4")
**Branch:** `feat/writing-polish`

## Intent

Close the most visible daily-writing gaps against the Lexical playground
without expanding the document contract. Borrow the playground's ergonomics,
not its content widgets.

## Scope

1. **Markdown shortcuts and auto-linking.** Typing `# `, `- `, `1. `, `> `
   and checklist markers becomes the matching block; typing a URL links it
   once the writer reaches a separator. Auto-linking is deliberately gated to
   the text being typed, so opening an approved document never rewrites an
   existing URL and changes its digest.
2. **Floating link editor.** Replace both `window.prompt('Link URL')` calls
   with an inline popover that can create, edit, open, and remove a link.
3. **Divider.** A horizontal rule in the `/` menu and the block menu. The
   server already allows `horizontalrule`; no schema change.
4. **Table maturity.** A 1–6 × 1–6 size picker for `/table` and the block
   menu, plus header row/column toggles, merge/unmerge, and delete table. The
   existing add/delete row and column quick actions stay. The server already
   validates `headerState`, `colSpan`, `rowSpan`, and the table node; no
   migration.

## Non-goals

- Code blocks, embeds, Excalidraw/Figma, polls, layout columns, pagination.
- A collapsible node; section folding is slice 5 and should reuse FlowDoc's
  existing `SectionNode`.
- Fonts, colors, and font sizes; templates keep control of the design.
- Rich comment bodies.

## Decisions

- `@lexical/markdown` becomes an explicit dependency of the React package. It
  is already a direct dependency of `@lexical/react` at the same version, so
  this adds no new package to the tree.
- Markdown shortcuts use `HEADING`, `QUOTE`, `UNORDERED_LIST`,
  `ORDERED_LIST`, and `CHECK_LIST` only. Code is deferred with code blocks.
- The link editor opens when the caret is inside a link and when either
  toolbar's link button is pressed. It is a portal with a URL field, Open,
  Remove, and Escape-to-close; it never navigates on its own.
- The table action bar expands in place. Existing quick actions keep their
  labels so current tests and muscle memory hold. Merge requires a table
  selection; Unmerge appears only for a merged cell.
- The size picker is a 6×6 grid with hover preview. The toolbar's direct
  `Insert 3 by 3 table` button keeps its one-click behavior.

## Risks

- **Shortcut collisions:** markdown shortcuts must not fire inside the `/` or
  `@` query. The typeahead plugins consume their key events first; the
  transformers only see inserted text.
- **Link auto-open noise:** the editor appears whenever the caret enters a
  link, matching the playground. It is dismissed by Escape or an outside
  click and never steals focus from typing.
- **Table selection:** the action bar previously hid for any non-collapsed
  selection. It must now stay open for a `TableSelection` while still hiding
  for ordinary text selection.
- **Read-only:** markdown shortcuts and the link editor are not mounted for a
  read-only editor; table actions remain guarded by the section policy.

## Verification

Unit tests for the link editor, size picker, table header/merge helpers, and
command options; Playwright for a markdown shortcut, divider, link popover,
table size picker, header toggle, and merge; the full gate and live
walkthrough.
