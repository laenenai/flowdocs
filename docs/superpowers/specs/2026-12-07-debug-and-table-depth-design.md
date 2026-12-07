# Debug panel and table depth — design

**Date:** 2026-12-07
**Status:** Approved in conversation ("yes go ahead solve for this too")
**Branch:** `feat/debug-and-tables`

## Intent

Two follow-ups after the writing-polish slice:

1. A host opt-in debug panel so editor, collaboration, and performance issues
   can be inspected without browser-only tooling.
2. Table depth borrowed from the Lexical playground, without its heavy
   drag-and-drop dependency or its 500 × 50 extremes.

## Debug panel decisions

- New `debug?: boolean` prop, default off. The sandbox enables it with
  `?debug=1`.
- A fixed right-hand panel with four tabs: overview, state (JSON), selection,
  and perf.
- Data shown: connection status, user, read-only flag, section/block counts,
  locked blocks, comment counts, awareness size, Yjs state bytes, unsynced
  changes, current selection (anchor/focus keys, block id, section), editor
  update count, dirty element/leaf counts, and last key-to-update latency.
- Security: no access tokens, no decrypted asset bytes, no Yjs document
  contents (size only). The editor JSON is the writer's own visible content.
- Not a production feature: hosts must opt in; the sandbox URL is the demo.

## Table decisions

- **Custom size:** the quick grid stays 1–6 × 1–6; custom inputs allow up to
  50 rows × 12 columns. Larger extremes are rejected rather than copied from
  the playground.
- **Hover insert:** a `+` beside the hovered row and above the hovered column
  inserts a row below or a column to the right. No drag reordering and no
  Atlaskit dependency.
- **Column resizing:** dragging a cell's right edge writes
  `TableNode.colWidths`; the document format already validates it. The live
  preview uses the table's `colgroup`.
- **Options menu:** freeze first row/column, row striping, cell vertical
  alignment, and a small fill palette. Header, merge/unmerge, and delete stay
  in the inline bar.
- **Scroll shadows:** CSS only on the scrollable wrapper.
- **Rejected:** nested tables and fit-to-nested-table, drag row/column
  reordering, and 500-row dialogs.

## Verification

Unit tests for table actions (freeze, striping, alignment, fill), the size
picker (custom bounds), debug formatting/selection; Playwright for custom
size, header toggle, freeze/striping, and hover insert; the full gate and live
walkthrough.
