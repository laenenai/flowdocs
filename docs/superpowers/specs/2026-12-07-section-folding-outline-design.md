# Section folding and outline — design

**Date:** 2026-12-07
**Status:** Approved for implementation
**Branch:** `feat/section-folding-outline`

## Intent

Long template documents need two writer affordances without weakening the
document contract:

1. Fold a section body so its header and progress stay visible while the rest
   of the document shrinks.
2. Open an outline of the document's sections to see progress and jump around.

Both are **view features**. They must never change the Lexical document, Yjs
state, the server's section/block projection, or the acceptance digest.

## View-only decision

Fold state lives in React state owned by one editor instance and is applied to
DOM that Lexical already owns. It is not a `SectionNode` field, not a Yjs map,
and not a server concern.

- `SectionNode` still exports only `sectionKey`, `label`, and `instructions`.
- `SectionNode.updateDOM()` still returns `false`; the provider reapplies
  `data-folded`, `hidden`, `inert`, `aria-expanded`, and block-count attributes
  after Lexical reconciles, and after every editor update so collaboratively
  created sections inherit the current fold state.
- A fresh mount starts with an empty fold set, so reloads always open unfolded.
- Folding works without write capability, including host `readOnly` and
  section policies with `write: false`.

## Fold behaviour

- Every section header gets a native `<button class="lce-section-fold">` with
  `aria-expanded` and `aria-controls` pointing at the section content id. It
  sits outside `contentEditable` content (the header is already
  `contentEditable=false`) and is keyboard operable by default.
- Folding sets `hidden`, `inert`, and `aria-hidden="true"` on
  `.lce-section-content`, so the body is removed from layout, focus order, and
  the accessibility tree. Unfolding removes all three.
- The header remains visible. Its existing policy summary
  (`requiredMet/requiredTotal`, read-only, locked) stays in place; folded
  sections additionally reveal a `data-block-count` summary computed from
  direct identified block children.
- If the selection is inside a section that folds, the caret moves to the
  first block of the next visible section. If none follows, it moves to the
  last block of the previous visible section. If no visible section remains,
  it moves to the root's child boundary rather than into hidden content.
- The fold button keeps keyboard focus; the selection move does not steal it.

## Outline behaviour

- The top bar shows an **Outline** button only when the `sections` policy prop
  is present. The button exposes `aria-expanded` and `aria-controls`.
- The panel is an absolutely positioned popover over the editor rather than a
  second sidebar, so the comments panel's right-side layout is unchanged. At
  mobile widths it spans the editor minus a small gutter.
- Entries are built inside `editor.getEditorState().read()` by walking
  `$getRoot()` for `$isSectionNode`, in document order. Each entry has the
  section key, label (server projection label, else the node label), direct
  identified block count, and `requiredMet` / `requiredTotal` copied from
  `SectionPolicy`. Required checks are not recomputed.
- The entry for the section containing the current selection anchor is marked
  with `aria-current="location"` and an active style. The panel refreshes on
  every editor update, including selection-only updates.
- Selecting an entry scrolls the section into view. In editable mode it places
  the caret in the section's first block; in read-only mode it focuses the
  section header (`tabIndex=-1`). If the target was folded, it unfolds first.
- Each entry also has its own fold control. Escape closes the panel and returns
  the top-bar button to `aria-expanded="false"`.

## Compatibility and non-goals

- Existing section labels, instruction popovers, lock/read-only chrome,
  per-section progress, gutter section rows, and comment badges are untouched.
- No block-owner, find/replace, toolbar, or chat work is part of this slice.
- No third-party dependencies were added.

## Verification

Unit tests cover outline ordering, labels, direct block counts, policy progress
copying, all fold-selection fallbacks, and outline start selection. A React
Testing Library integration test covers folding/inert/summary updates, outline
open/highlight/navigate, Escape, read-only fold plus header focus, and that the
editor JSON is unchanged.

Playwright covers the same flow on a real sectioned document: folded content is
hidden, inert, and aria-hidden; the caret leaves the folded section; the
summary reports blocks and required progress; the outline lists every section
and navigates to Legal; Escape closes it; and a reload starts unfolded. The
managed e2e runner publishes `templates/vendor-policy/1.0.0.yaml` into its
isolated database. A direct `scripts/e2e.mjs` run against an external stack
skips this block when that template is not published rather than failing.
