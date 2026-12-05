# Live comments without comment bodies in Yjs

## Decision

Comment bodies, replies, authors, and host metadata stay in Postgres behind
the comments REST API. The collaborative document keeps only the text marks it
already stores. Live delivery is provided by authenticated server-sent events
(SSE), not by putting conversation content into Yjs.

This is the "online is okay" option: comments appear immediately while users
are connected, but offline composition is not a requirement.

## Why not Yjs bodies

- Commenters are read-only over Hocuspocus; a single document cannot safely
  distinguish comment writes from content writes.
- Comment bodies in Yjs would enter document history and undo scope.
- Reply volume would grow every document snapshot.
- Per-comment authorization, moderation, search, and notifications still need
  a relational projection.
- Agents already use REST and must remain on the same policy path.

## Architecture

```text
Comment mutation (REST / MCP)
  -> Postgres commit
  -> NOTIFY flowdoc_comments {documentId, threadId, kind}
  -> SSE endpoint /api/documents/:id/comments/events
  -> Comment adapter refetches the thread list
  -> UI updates
```

Events contain identifiers and the mutation kind only. They never contain
comment bodies, author data, or host metadata.

## Interfaces

- `GET /api/documents/:id/comments/events`
  - Requires the `read` capability.
  - `text/event-stream`; heartbeat every 25 seconds.
  - Event name `comments`.
  - Payload: `{documentId, threadId, kind: 'created'|'updated'|'deleted', at}`.
- `CommentsAdapter.subscribe?(documentId, listener, signal?) => () => void`
  - Optional; the existing polling path remains a fallback.
- `createHttpCommentsAdapter` implements `subscribe` with `fetch` streaming so
  the bearer token stays in the `Authorization` header.
- `useComments` refreshes on an event (debounced) and keeps polling as a
  fallback when `subscribe` is absent or disconnected.
- Comment threads gain an optional opaque `ref` (max 512 chars, no control
  characters) for host-owned metadata, mirroring host anchors. The editor
  never fetches it.

## Security

- SSE uses the same document capability check as comment reads.
- Events carry no sensitive content; a leaked event reveals only that a thread
  changed.
- The stream is closed on document deletion, auth failure, or client abort.
- Host refs are untrusted document input.
- Postgres `NOTIFY` payloads stay tiny and are parameterized.
- Agents go through the same REST mutation path, so they emit the same events
  and obey the same comment capability.

## Acceptance

- Two browsers: Alice creates a comment; Bob sees it without reload within two
  seconds.
- Resolving or deleting a thread updates the other browser live.
- A viewer can subscribe but cannot create comments.
- The adapter reconnects after a dropped stream and polling still works.
