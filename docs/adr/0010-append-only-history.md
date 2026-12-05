# ADR 0010: History as an append-only Yjs snapshot log

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0004, ADR 0006

## Context

Users need “who changed what, when” and a restore point. The editor’s undo
stack is local and ephemeral, and the live room can be unloaded as soon as its
last connection closes.

## Decision

Add `document_versions(document_id, actor, actors, summary, state, created_at)`.
Hocuspocus `onChange` records a snapshot after 1.5 seconds of quiet, capped at
5 seconds. The snapshot is captured at change time, not read later from a
possibly destroyed room.

The API exposes list, preview, and restore. Restoring appends a new version; it
never overwrites or deletes history. The summary is computed by diffing block
ids, types, and text between consecutive snapshots.

## Consequences

- History is CRDT-correct and independent of the editor’s undo stack.
- The block-level summary is readable without a character-level diff engine.
- A full Yjs state per coalesced version grows faster than incremental updates.
  Production needs retention, compaction, or periodic checkpoints.
- “Edited 1 block” does not say which words changed.
- History snapshots are encrypted at rest once the encryption slice lands
  (ADR 0013).

## References

- `docs/DECISION_LOG.md` D17
- `docs/SECURITY.md` §4
