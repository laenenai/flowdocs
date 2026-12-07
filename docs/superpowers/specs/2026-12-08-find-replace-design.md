# Find and replace — design

Date: 2026-12-08
Status: implemented on `feat/find-replace`

## Scope

Writers can search the live document text, move through matches, and replace
one or all matches.

- `Cmd/Ctrl+F` opens a floating find bar while the editor has focus, and the
  topbar **Find** button opens it from the chrome.
- Escape closes the bar and returns focus to the editor.
- Search is case-insensitive by default with a **Match case** toggle. It
  matches within a single Lexical text node: no regex, whole-word, or
  cross-node matching in this slice.
- The bar shows `current of total`; next/previous wrap and are disabled when
  there are no matches. Enter navigates next and Shift+Enter navigates
  previous.
- Results refresh as the document changes. The current match is preserved by
  its exact range where possible, then by the same node at or after the old
  offset.
- Every match is highlighted without mutating the editor. The CSS Custom
  Highlight API holds a `lce-find-match` registry entry and a
  `lce-find-current` entry. Hosts without it get the current match selected as
  a fallback.
- Selecting a match sets the Lexical selection, scrolls it into view, and
  focuses the editor.
- Replace and Replace all are single `editor.update` calls, so they stay in
  normal Lexical history and undo with `Cmd/Ctrl+Z`. Replacements are plain
  text inside the matched node; surrounding text and the node's format are
  preserved. An empty search or empty replacement writes nothing.
- Replace all re-validates every expected substring at apply time. A match
  whose text changed after the search snapshot is skipped instead of
  corrupting the node.
- Query, replacement, match case, and open state are React state only. They
  are never written to the document, Yjs, the server projection, history, or
  the acceptance digest.

## Policy handling

`SectionPolicyPlugin` guards Lexical commands, but `editor.update` mutations
bypass command guards. The find plugin therefore does its own policy check:

- Resolve the section with `sectionForNode(node)` and the block with
  `$blockForNode(node)` plus `$getBlockId(block)` from `@lexical/extension`.
- A match is eligible only when `canEditSection(sections, sectionKey)` is true
  and the block is absent from `blocks[id]?.locked`.
- A read-only editor finds and navigates matches but hides the replacement
  input and buttons.
- Matches in read-only sections or locked blocks still count and can be
  navigated to. **Replace** is disabled when the current match is ineligible.
  **Replace all** replaces eligible matches and reports the rest, for example
  `Replaced 3 · 2 skipped (locked/read-only)`.
- Eligibility is recomputed inside the replacement update, so a block that
  moved or locked after the search is not written.

## Non-goals

- Regex, whole-word, and match-across-formatting search.
- Search or replacement inside decorator content such as mention labels and
  host anchors. They are not Lexical text nodes and are not edited by this
  plugin.
- Rewriting link URLs. Link anchor text is ordinary text; its `href` is left
  untouched.
- A persistent search UI, search history, or server-side search.
- Collapsing the comments, outline, debug, or table chrome to make room for
  the find bar. It floats above the editor and uses a full-width minus gutter
  layout on narrow screens.
