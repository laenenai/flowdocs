# ADR 0017: FlowDoc import/export container

- **Status:** Accepted; implementation follows the approved 2026-12-05
  pre-implementation review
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
for the v1.1 roadmap and `merge` is out of scope. Restoring a backup is an
import, so the restored document gets a new id; v1 accepts this id rotation.
Export uses a durable revision, flushes pending history, and records the
revision in the manifest.

Validation covers ZIP structure, entry/path/size/ratio limits, MIME sniffing,
image re-encoding, link schemes, node types and versions, anchors, and comment
limits. Export authorization is gated by profile: `archive` — including its
opt-in history — requires the document `owner`, while `content` requires `read`.
The `owner` gate is deliberate: comments, all live assets, and history are bulk
egress and must not be reachable by every reader. Import requires bucket/prefix
`write` and authorizes before parsing. Both write a transfer audit row.

The surface is `GET /api/documents/:id/export`, multipart
`POST /api/buckets/:bucket/documents/import`, and MCP `export_flowdoc` /
`import_flowdoc`. The web UI is a later, small addition.

## Consequences

- Templates and backups preserve fidelity that Markdown cannot.
- Archives are plaintext ZIPs in v1. Export is an explicit, owner-authorized
  egress: it is audited, served with `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment`,
  and documented with a DLP warning that the file no longer has the server's
  protection. Encrypted archives are a later addition.
- Exports are capped by `FLOWDOC_EXPORT_MAX_BYTES` (default 250 MiB),
  independent of the 100 MiB import cap, and preflighted from metadata before
  decrypt or ZIP build; a 413 names the knob. Until streaming export exists,
  image-heavy documents above the ceiling are not backup-able.
- History exports deeper than 200 versions are truncated to the latest 200
  with `historyTruncated: true` and a warning instead of failing the export;
  `includeHistory=false` always works.
- Restore rotates the document id. `doc`-claim tokens and bookmarks must be
  re-issued after a restore; a `replace` mode (same key, new id, closing live
  connections like a move) is on the v1.1 roadmap.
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
- Export reads a repeatable snapshot and detects over-cap history rather than
  truncating it silently.
- Import/export have concurrency, aggregate-size, and request-time limits.
- ZIP, multipart, node, CSS, URL, and temp-file handling are hardened against
  untrusted input.
- Automated imports support idempotency keys.
- Error codes are aligned with the existing `NoSuchKey` and `DocumentMoved`
  vocabulary.
- The MCP surface grows from 15 to 17 tools.

The product owner approved the previously open decisions (D1–D7) on
2026-12-05: `owner`-gated `archive` export, plaintext archives with audit,
no-store/nosniff/attachment headers and a DLP warning, the 250 MiB
`FLOWDOC_EXPORT_MAX_BYTES` ceiling, `historyTruncated` truncation for deep
history, accepted document-id rotation on restore with `replace` on the v1.1
roadmap, 365-day audit retention with alerts to the operations/on-call
channel, and initial per-actor quotas (import 10/hour, export 30/hour; RPO
24h, RTO 4h). The review document records the binding text.

## References

- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
- `docs/superpowers/plans/2026-12-05-flowdoc-format.md`
- `docs/superpowers/reviews/2026-12-05-flowdoc-format-review.md`
