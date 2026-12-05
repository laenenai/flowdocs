# ADR 0007: Comments — Yjs marks, backend bodies, adapter boundary

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0008, ADR 0018

## Context

Comment anchoring must travel with the document, but comment bodies, authors,
replies, resolved state, moderation, retention, and search have different
access-control and query needs from the CRDT. Coupling them to the document
state would force every host to adopt the same comment schema.

## Decision

The Lexical document stores only the thread id as a mark through
`MarkStateExtension`. Bodies, replies, authors, resolved state, and host
metadata live in the backend.

The React package exposes a `CommentsAdapter` interface, `useComments`, and a
ready-made `createHttpCommentsAdapter`. The component accepts
`comments: {adapter, author, pollIntervalMs?}`. The sandbox implements the
default adapter against the Postgres-backed comments API, but a host can point
the editor at another comments service.

`adapter.create` receives the thread id before the mark is finalized, so the
mark and the persisted thread cannot drift. Deleting a thread removes both the
row and the mark. Resolved threads keep their ids in the document and hide
their highlight through `isMarkIDShown`.

## Consequences

- Comment data stays portable at the anchor level and replaceable at the
  service level.
- The editor can be embedded without adopting FlowDoc’s comments database.
- The adapter owns consistency if a create call fails; the composer stays open
  for retry and removes the mark on cancel.
- Initial delivery is polling on mount, after mutations, and on an optional
  interval. Live delivery is a separate decision (ADR 0008).
- Comment bodies are not encrypted by the document-state key; they remain
  plaintext metadata.

## References

- `docs/DECISION_LOG.md` D12
- `docs/superpowers/specs/2026-12-05-live-comments-design.md`
