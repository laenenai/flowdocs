# ADR 0008: Live comments through authenticated SSE

- **Status:** Proposed
- **Date:** 2026-12-05
- **Related:** ADR 0007, ADR 0012, ADR 0019

## Context

Comment bodies are backend data, not Yjs content. Users want comments to appear
while both parties are online, but offline composition is not a requirement.
Putting bodies into Yjs would bloat history, enter undo scope, and require
commenters to have document-write access.

## Decision

Keep bodies, replies, authors, and host metadata in Postgres behind REST.
Publish a tiny event after each mutation:

```json
{"documentId": "...", "threadId": "...", "kind": "created|updated|deleted", "at": "..."}
```

`pg_notify` on `flowdoc_comments` feeds an authenticated SSE endpoint,
`GET /api/documents/:id/comments/events`. Events never contain bodies, author
data, or host metadata.

`CommentsAdapter.subscribe` is optional. `createHttpCommentsAdapter`
implements it with fetch streaming so the bearer token stays in the
`Authorization` header. `useComments` refreshes on an event, debounced, and
keeps polling as a fallback. Comment threads gain an optional opaque `ref`
(max 512 characters, no control characters) for host-owned metadata.

## Consequences

- Online users see comment changes immediately; offline users do not.
- The SSE stream needs its own connection lifecycle, heartbeat, reconnect, and
  abort handling.
- Comment mutations remain REST, so agents and humans share one policy path.
- Polling remains the fallback when `subscribe` is absent or disconnected.
- A leaked event reveals only that a thread changed, not its content.

## References

- `docs/superpowers/specs/2026-12-05-live-comments-design.md`
- `docs/superpowers/plans/2026-12-05-live-comments.md`
