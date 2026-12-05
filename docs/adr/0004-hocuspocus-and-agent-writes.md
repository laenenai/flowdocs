# ADR 0004: Hocuspocus, Yjs 13, and live-room agent writes

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0006, ADR 0007, ADR 0010, ADR 0020

## Context

Humans and agents must edit the same live document. The server must persist a
CRDT state that survives reconnects, while agent REST calls must not leave
connected humans stale.

## Decision

Use Hocuspocus 4.x with Yjs 13. Do not migrate to Yjs 14 and `@lexical/y` now;
the peer dependency and transport are incompatible, so that migration is a
separate relay project.

Agent block and Markdown writes open a direct Hocuspocus connection, bind a
headless Lexical editor to the live `Y.Doc`, apply the change, and broadcast
it. Writes are serialized per document with an in-process lock.

## Consequences

- Humans and agents share one CRDT room and one update stream.
- A REST write reaches connected clients immediately instead of waiting for a
  snapshot reload.
- The in-process lock is single-process only. Horizontal scaling requires a
  shared lock, optimistic concurrency, or document affinity (ADR 0020).
- The server’s headless extension set must stay aligned with the client’s
  extension set.
- A Yjs 14 migration remains a deliberate future project, not an incidental
  upgrade.

## References

- `docs/DECISION_LOG.md` D3, D8
- `docs/PLATFORM.md`
