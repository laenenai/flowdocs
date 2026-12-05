# ADR 0009: Editor chrome as portal overlays and namespaced styles

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0003, ADR 0010

## Context

The editor needs a Notion-style block gutter, a floating selection toolbar, an
inline comment composer, and table action controls. Making these Lexical nodes
would add CRDT noise, serialization, history entries, and undo steps for pure
UI. The reusable component also must not leak generic CSS selectors into a host
app.

## Decision

Render all floating and block-adjacent controls as React portal overlays
outside `.lce-root`, positioned with `position: fixed`:

- block gutter, insert menu, drag handle, comment badge;
- floating selection toolbar and inline comment composer;
- table action bar.

None of them enters the Yjs document. Comment counts come from the mark IDs
already stored by `MarkStateExtension`.

All CSS is `lce-` namespaced. The package emits `dist/index.css`, auto-imports
it, and also exposes `styles.css` for bundlers that prefer an explicit import.
The content editable uses `dir="auto"`; block text uses
`unicode-bidi: plaintext`; tables and comment quotes use logical `start`
alignment.

## Consequences

- Agents, Markdown, history, and exports see only real document content.
- The gutter depends on DOM measurement and re-measures on editor, container,
  and window resize. An unusual host scroll container may need a re-measure
  hook.
- Portals live outside `.lce-root`, so each floating component carries fallback
  `--lce-*` variables and clamps itself to the viewport.
- Focus restoration and outside-click dismissal are per-overlay
  responsibilities.
- Drag and drop is top-level block reordering, not intra-list or multi-block
  selection.

## References

- `docs/DECISION_LOG.md` D13, D16, D18
