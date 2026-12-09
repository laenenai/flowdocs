# Continuous FlowDoc view — design

Date: 2026-12-09
Status: proposed for approval

## Terminology (user-facing)

The product name for a document is **FlowDoc** (plural **FlowDocs**); the
template gallery is **FlowDoc Templates**.

- “Tree” / “trees” → **FlowDoc** / **FlowDocs** in all user-facing copy.
- “Template(s)” → **FlowDoc Template(s)** in gallery and authoring copy.
- Examples: “Back to FlowDocs”, “New FlowDoc”, “FlowDoc version 4”,
  “FlowDoc Templates”, “Your FlowDocs”.
- “Section”, “review”, “accept”, “return”, and “version” keep their names.
- Internal code, API fields, database tables, and `treeGrants` keep `tree`
  terminology in this change. Renaming those is a mechanical, high-risk
  refactor and is not part of this design.

## Intent

The FlowDoc page currently behaves like a section inspector: a narrow
`260–340px` outline beside a single section editor inside a `960px` page.
Every outline row also renders structural form controls, so the outline is
hard to scan, the document feels small, and a reader cannot see or browse all
the sections they are allowed to read.

The page should feel like one document again: a continuous, readable view of
every section the server returns, with a compact navigator that makes
browsing and jumping between sections effortless. Editing stays focused and
safe: clicking a section turns it into the live editor in place.

## Goals

- Render **every visible section** in one continuous column, in tree order.
- Use **exactly the server-filtered snapshot**: a section-scoped token sees
  only its own section(s); the client never widens or reconstructs visibility.
- Make the outline a true navigator: compact, scannable, sticky, status-aware,
  keyboard-accessible, and synchronized with scrolling.
- Remove structural forms from outline rows; move them into a row menu.
- Give the document a comfortable width with a readable prose measure.
- Keep exactly **one live collaborative editor** at a time (the active
  section), so sockets and tree-generation-bound tokens stay bounded.
- Preserve existing review, comments, mentions, history, members, and
  authoring behavior.

## Non-goals

- A WYSIWYG print/PDF layout or pagination.
- Simultaneous live editing of every section.
- Per-section membership or new visibility rules.
- Changing the tree schema, review engine, or authorization model.
- Replacing the editor (`packages/react`) or the tree API.

## Approaches considered

### A. Continuous reader with inline activation (chosen)

All visible sections render in one column. Each section shows its heading,
status/check chip, and a read-only preview; clicking or pressing Enter on a
section swaps that section into the live collaborative editor in place. The
sticky outline tracks the active section via scroll-spy and jumps on click.
Structural actions move into a `⋯` menu. One live editor at a time.

Trade-off: editing starts with a click. That is acceptable and keeps sockets,
tokens, and state predictable.

### B. Every editable section live while scrolling

Each visible editable section lazily mounts its own collaborative editor.
Trade-off: direct typing anywhere, but many rooms/tokens, higher memory and
reconnect load, more tree-version invalidation edge cases, and harder focus
management. Rejected.

### C. Improved single-section inspector

Keep one editor and make the outline prettier. Trade-off: does not solve
browsing or “see all sections.” Rejected by the product owner.

## Decisions from the builder check

1. **Visible and active are separate states.** Scroll-spy sets `visibleId`
   (subtle outline highlight); clicking or pressing Enter sets `activeId`
   (accent row, `aria-current`, inline editor). Scrolling never swaps or
   unmounts the active editor.
2. **Activation depends on capability.** A section with `edit` becomes the
   live editor. A section with `comment` but not `edit` mounts the existing
   read-only editor so comments remain available. A read-only section with
   neither stays a static preview with no activation affordance.
3. **Preview payload uses the existing read API.** Fetch
   `GET /api/documents/:contentDocumentId/markdown` lazily for near-viewport
   previews, convert with the editor package's `markdownToHtml`, and rewrite
   `asset:<uuid>` links to the authenticated asset endpoint. No new server
   endpoint in phase 1. Requests are throttled to stay under the existing
   expensive-endpoint limiter, aborted on unmount, and cached by content id
   plus the section's digest/tree version. Unknown blocks fall back to a text
   summary.
4. **Freshness rule.** Invalidate the active section's preview on edit
   deactivation, on `contentRevision`, on tree version change, and on SSE
   review/structure events. Cross-user content edits publish a transient wake-up
   after the revision store commits; the reader refetches only the changed
   preview. A missed wake-up (listener reconnect, sleep) resyncs every mounted
   preview on the next stream open and never affects the live editor.
5. **Review and history stay tree-level.** The existing tree-wide review and
   history panels move to a rail below/next to the active section; they are
   not split into duplicated per-section components. Section content history
   still binds to the active section's content id.
6. **No-review rows have no chip.** Sections with `review: 'none'` render no
   status chip and no progress contribution. Blank/no-requirements FlowDocs show
   the authoring or empty state instead of a fabricated progress count.

## UX specification

### Page

- Tree page max width becomes `1280px` (authoring stays `1400px`; other pages
  keep `960px`). Horizontal gutters stay `24px`.
- Workspace: sticky navigator `300–360px` + document column `minmax(0, 1fr)`.
- Document prose is constrained to `72ch`; media/tables may use the full
  column.
- Below `1024px`, the navigator becomes an off-canvas drawer toggled from the
  header; the document column takes the full width.
- Header: FlowDoc title, compact progress (`3 of 5 accepted` when the projection
  has review), Members, and a “Sections” drawer button on narrow screens.

### Outline navigator

- Root-first pre-order from the server snapshot, indentation guides for depth.
- Each row: disclosure chevron (when it has children), section label, section
  type (muted), and one status/check chip:
  - `draft`, `submitted`, `accepted`, `returned`, `changed`;
  - a warning dot/count when blocking checks fail.
- Selected/active row uses the accent soft background and `aria-current`.
- Click scrolls the section into view and makes it active. Keyboard:
  `↑`/`↓` move, `→` expand, `←` collapse, `Enter` activate/edit, `Home`/`End`
  jump. `⌘K` (or `/`) focuses a section filter.
- Collapse/expand subtrees without hiding the active section’s ancestors.
- Structural actions live in a per-row `⋯` menu: Add child, Rename, Move,
  Remove — rendered only when the server’s `authoring` permits them. Rename
  and Move use small dialogs/popovers, not inline form rows.
- A progress summary at the top of the navigator, e.g. accepted required
  sections and failing checks; no counts that the projection did not return.
- The navigator is sticky under the app header and independently scrollable.

### Document column

- One `<section>` per visible node, anchored `id="node-<nodeId>"`, with a
  real heading level derived from depth (clamped to `h2`/`h3`).
- Section header: label, type, status/check chip, and the same `⋯` actions
  menu for the active section. Metadata is compact and does not repeat the
  outline verbatim.
- Inactive section: read-only preview. Clicking the section body or its
  “Edit” affordance activates it.
- Active section: the existing `SectionEditor` mounts in place, with the
  existing key (`contentDocumentId:treeVersion:contentRevision`) so structural
  changes still remount safely. Editor gets focus without scrolling the page
  unexpectedly.
- Review panel, comments, mentions, commands, and history remain available
  for the active section. Review/history may render in an inline drawer below
  the active section or a right-side panel on wide screens; the section’s
  content stays visible.
- Sections the user can read but not edit render as previews with no Edit
  affordance.
- Host sections (`contentDocumentId === null`) render their existing
  “hosted outside the editor” state.
- Empty FlowDoc: a single centered “Add the first section” state when authoring
  is allowed; otherwise a read-only empty state.

### Preview source and performance

- Previews must not open a WebSocket per section. Fetch each visible section’s
  read-only content through the existing document read API (blocks/markdown)
  and render a lightweight preview that preserves paragraphs, lists, tables,
  images, and block status reasonably.
- Previews fetch when their section card mounts, abort on unmount, refetch on
  tree version change, revision restore, and a content-change wake-up, and
  retry a 429 once. No preview opens a collaboration socket.
- The active editor is never unmounted by scrolling; inactive previews are
  released with their cards.
- Scroll-spy uses IntersectionObserver with a sticky-header offset; programmatic
  jumps suppress the observer briefly to avoid flicker.
- One tab-scoped `/api/content-events` stream carries transient
  `document.changed` wake-ups for the section content documents on the page. It
  is not a replay log; a reconnect resyncs all mounted previews.

### Accessibility

- The navigator is a labelled `<nav>` with a tree/list pattern; rows are
  buttons or links with `aria-current="true"` for the active section.
- Section headings form a sensible document outline; focus moves to the
  activated editor, and Escape returns focus to the section heading.
- Status is conveyed by text, not color alone; chips include an accessible
  label.
- The `⋯` menu is a labelled menu button with roving focus and Escape.
- Reduced-motion users get instant scrolls; focus rings remain visible.

### Permissions and correctness

- The page renders only `snapshot.nodes`; no client-side ancestor synthesis,
  role inference, or hidden-section placeholders.
- Every mutation still comes from server `authoring` hints and the same
  `If-Match` tree version handling.
- Section-scoped snapshots that contain one node render that one section
  without an outline (or with a single-row outline).
- Existing 409/428 recovery and SSE refresh behavior is preserved.

## Indent paragraph (phase 2, separate editor change)

The view change does not require the indent feature; it should land after or
independently because it touches the shared editor package and export formats.

Recommended semantics: **whole-paragraph block indent**, 0–4 levels, persisted
in the Lexical document JSON.

- Add an `IndentedParagraphNode` (subclass of Lexical `ParagraphNode`) with an
  `indent` attribute, `exportJSON`/`importJSON`, and `createDOM` emitting
  `data-indent` plus a CSS left margin (e.g. `1.5rem × indent`).
- Register the node and a paragraph-indent command in `packages/react`; toolbar
  actions “Increase indent” / “Decrease indent”; keymap `⌘]` / `⌘[`
  (`Ctrl+]`/`[` on non-Mac). Do not overload `Tab`, which is needed for list
  nesting and keyboard navigation.
- Existing paragraphs stay base `ParagraphNode` until indented; indenting
  replaces the node in place without changing text or marks. Outdenting at 0
  returns to a base paragraph.
- HTML serialization maps indent to a `data-indent` attribute and inline
  margin; Markdown export needs an explicit decision: either emit an HTML
  `<p style="margin-left:…">` block or document that indent is editor/HTML-only
  and not represented in Markdown. The former is recommended for round-trip
  fidelity.
- Undo/redo, copy/paste, collaboration, and RTL mirror the margin.
- Tests: node JSON round-trip, DOM/HTML, keymap/toolbar, max clamp, copy/paste,
  undo, RTL, and Markdown policy.

This is a separate small project; it should be planned after the continuous
view is approved and landed.

## Testing

- Component tests: outline ordering/collapse/status/keyboard/actions menu;
  continuous section rendering; activation swaps only one editor; scroll-spy
  and jump behavior with mocked observers; preview fetch abort/cache; empty
  and section-scoped snapshots; reduced-motion.
- Integration/browser proof: create a FlowDoc with several sections, verify all
  visible sections render, outline jumps, activation edits the right section,
  review status updates over SSE, comments/history still work, and a
  section-scoped identity sees only its section.
- Accessibility checks: heading order, focus return, menu keyboard, status
  text.
- Performance check: many sections (e.g. 50) do not open one socket per
  section; only near-viewport previews fetch.

## Risks

- Preview fidelity: the lightweight renderer may not match the live editor for
  every block type. Keep media/tables supported; fall back to a text summary
  for unknown blocks.
- Many preview requests: lazy loading and caching are required; a naive
  all-at-once fetch would regress large trees.
- Scroll-spy jitter with lazy content heights: reserve section min-heights or
  measure after preview load.
- Active editor remount on structural changes remains intentional; preserve
  the existing key and focus restoration.
- Markdown/HTML export semantics for indent need an explicit product decision.

## Rollout

No feature flag is needed for the app (the Go SPA is the only client). Land the
view change first, update the browser proof, then plan the paragraph-indent
editor change separately.
