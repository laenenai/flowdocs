# ADR 0017: FlowDoc import/export container

- **Status:** Accepted; implementation gated by the pre-implementation review
- **Date:** 2026-12-05
- **Related:** ADR 0005, ADR 0016, ADR 0019

## Context

Documents are reachable only through a live server. There is no supported way
to take one out, restore it elsewhere, or start a curated template. Markdown is
lossy for custom nodes, block ids, images, anchors, and comment marks.

## Decision

Define `.flowdoc` as a ZIP container with two profiles:

- **`content`** — Lexical `SerializedEditorState` plus the images it references.
  Comment marks are stripped; there are no comments or history. This is the
  template/interchange profile.
- **`archive`** — content plus all live images and comments. History is opt-in
  with `includeHistory=true`. This is the backup/portability profile.

`document.json` is a pure Lexical editor state. `manifest.json` carries the
format version, profile, source, revision, Lexical version, required features,
asset index, comment/history flags, and checksums. Block ids and `$` node-state
keys are preserved.

Import is `new` only in v1: new document, asset, thread, and reply ids; block
ids preserved; comment marks and image anchors remapped. `replace` is reserved
and `merge` is out of scope. Export uses a durable revision, flushes pending
history, and records the revision in the manifest.

Validation covers ZIP structure, entry/path/size/ratio limits, MIME sniffing,
image re-encoding, link schemes, node types and versions, anchors, and comment
limits. Export requires document `read`; import requires bucket/prefix `write`
and authorizes before parsing. Both write a transfer audit row.

The surface is `GET /api/documents/:id/export`, multipart
`POST /api/buckets/:bucket/documents/import`, and MCP `export_flowdoc` /
`import_flowdoc`. The web UI is a later, small addition.

## Consequences

- Templates and backups preserve fidelity that Markdown cannot.
- Archives are plaintext ZIPs; export is an explicit egress that must be
  audited, and optional encryption is a later addition.
- Translations are excluded as derived projections.
- The format gains a future `workflow.json` when the workflow slice lands
  (ADR 0001).
- Import must be treated as untrusted input; the plan uses `yauzl`, `yazl`, and
  a bounded multipart upload.

## Review amendments

The 2026-12-05 CTPO/CISO review tightened this decision before implementation:

- The audit table is a versioned migration, not runtime DDL.
- Every transfer attempt is audited, including denials and failures.
- Import uses a staging/ready lifecycle so a partial import is never visible.
- Export reads a repeatable snapshot and detects history truncation.
- Import/export have concurrency, aggregate-size, and request-time limits.
- ZIP, multipart, node, CSS, URL, and temp-file handling are hardened against
  untrusted input.
- Automated imports support idempotency keys.
- Error codes are aligned with the existing `NoSuchKey` and `DocumentMoved`
  vocabulary.
- The MCP surface grows from 15 to 17 tools.

The archive-export role, plaintext-archive acceptance, export-size ceiling,
history truncation policy, and restore-in-place semantics still need product
sign-off; see the review document.

## References

- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
- `docs/superpowers/plans/2026-12-05-flowdoc-format.md`
- `docs/superpowers/reviews/2026-12-05-flowdoc-format-review.md`
