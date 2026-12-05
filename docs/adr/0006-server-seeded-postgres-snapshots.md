# ADR 0006: Server-seeded state and Postgres snapshot persistence

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0004, ADR 0010, ADR 0013

## Context

A new document must not be bootstrapped independently by every client, and the
live Yjs room needs a durable snapshot that a late debounced store cannot use
to resurrect a deleted document.

## Decision

Every new document is created with a server-generated Yjs state containing one
empty paragraph. Clients never seed a new room.

Persist the current snapshot in:

```sql
documents(id, title, state, created_at, updated_at)
```

Hocuspocus stores with `UPDATE state = ... WHERE id = ...` only. It never
inserts a document. History is a separate append-only log (ADR 0010); asset
metadata and comments have their own tables.

## Consequences

- Two clients opening a new document cannot race to create duplicate blocks.
- The server’s headless Lexical extension set is part of document creation and
  must stay in sync with the client.
- A late store cannot recreate a deleted document.
- The live room has one current snapshot; version history does not alter the
  live write path.
- Other metadata (title, comments, translations) is not encrypted by the state
  ciphertext (ADR 0013).

## References

- `docs/DECISION_LOG.md` D6, D7
- `docs/SECURITY.md` §7
