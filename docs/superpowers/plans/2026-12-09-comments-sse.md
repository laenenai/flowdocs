# Live Comments SSE Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver comment create/reply/resolve/delete events to connected browsers over an authenticated SSE stream, with the existing polling path as a fallback.

**Architecture:** Comment mutations call `pg_notify` on a dedicated channel after they commit. A listener fans events into a document-scoped event source. A new `GET /api/documents/:id/comments/events` route streams identifiers only. The React adapter gains an optional `subscribe` that parses the stream with `fetch`; `useComments` refreshes on events and keeps polling as a fallback.

**Tech Stack:** TypeScript, Express, Postgres `LISTEN/NOTIFY`, `pg`, React, Vitest, Go BFF.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` and `docs/superpowers/specs/2026-12-05-live-comments-design.md`

## Global Constraints

- Events carry identifiers only: `{documentId, threadId, kind, at, annotationId?}`. Never bodies, authors, or geometry.
- SSE requires the `read` capability. Comment writes still require `comment`.
- Authenticate every document before opening the stream; failures are normal JSON errors, not SSE.
- Heartbeat every 25 seconds. Close on token expiry, client abort, document deletion, or backpressure.
- Comment bodies stay in Postgres. Do not move them into Yjs.
- Polling remains the fallback when `subscribe` is absent or disconnected.
- Every task ends with a commit.

## Review Focus

- A viewer (read-only) must be able to subscribe but must not create comments.
- A dropped or slow connection must not buffer unbounded or leak listeners.
- A mutation that fails must not emit an event; a committed mutation must emit exactly one.
- Opening the stream for a document the caller cannot read must return a JSON error, not an endless `200`.
- Reconnect and polling fallback must not duplicate threads or lose the latest event.

---

### Task 1: Define comment events and publish to Postgres

**Files:**
- Create: `packages/server/src/comment-events.ts`
- Create: `packages/server/src/comment-events.test.ts`
- Modify: `packages/server/src/comments-db.ts`

**Interfaces:**
- Produces:
  ```ts
  export const COMMENT_EVENT_CHANNEL = 'flowdoc_comments';
  export type CommentEventKind = 'created' | 'updated' | 'deleted';
  export type CommentEvent = {
    documentId: string;
    threadId: string;
    kind: CommentEventKind;
    at: string;
    annotationId?: string;
  };
  export async function notifyCommentChanged(
    event: CommentEvent,
    client?: {query: (text: string, values?: unknown[]) => Promise<unknown>},
  ): Promise<void>;
  ```

- [ ] **Step 1: Write the failing publisher test**

```ts
import {notifyCommentChanged, COMMENT_EVENT_CHANNEL} from './comment-events.js';

test('publishes a parameterized identifier-only payload', async () => {
  const calls: unknown[][] = [];
  const client = {query: async (text: string, values?: unknown[]) => { calls.push([text, values]); }};
  await notifyCommentChanged({documentId: 'doc', threadId: 't1', kind: 'created', at: '2026-12-09T00:00:00.000Z'}, client);
  expect(String(calls[0][0])).toContain('pg_notify');
  const payload = String((calls[0][1] as unknown[])[1]);
  expect(payload).not.toContain('body');
  expect(JSON.parse(payload)).toMatchObject({documentId: 'doc', threadId: 't1', kind: 'created'});
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/comment-events.test.ts`
Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the publisher**

Use `SELECT pg_notify($1, $2)` with the channel as `$1` and `JSON.stringify(event)` as `$2`. If no client is supplied, use the pool.

- [ ] **Step 4: Publish from each mutation**

In `comments-db.ts`, after a successful insert/update/delete, call `notifyCommentChanged` with the same client:
- `createCommentThread` → `created`
- `addCommentReply` → `updated` (and set `updated_at = now()`)
- `setCommentResolved` → `updated`
- `deleteCommentThread` → `deleted`

- [ ] **Step 5: Write mutation tests and run them**

Add tests that spy on `notifyCommentChanged` and assert one call per successful mutation and zero calls on a failed one.

Run: `npm test -w @lexical-collab/server -- src/comment-events.test.ts src/comments-db.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/comment-events.ts packages/server/src/comment-events.test.ts packages/server/src/comments-db.ts packages/server/src/comments-db.test.ts
git commit -m "feat(comments): publish identifier-only comment events"
```

---

### Task 2: Listen for comment events in Postgres

**Files:**
- Modify: `packages/server/src/comment-events.ts`
- Create: `packages/server/src/comment-events-listener.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface CommentEventSource {
    subscribe(documentId: string, listener: (event: CommentEvent) => void): () => void;
  }
  export class PostgresCommentEventListener implements CommentEventSource {
    constructor(options: {connectionString: string; onError?: (error: Error) => void});
    start(): Promise<void>;
    stop(): Promise<void>;
    subscribe(documentId: string, listener: (event: CommentEvent) => void): () => void;
  }
  export const NO_COMMENT_EVENTS: CommentEventSource;
  ```

- [ ] **Step 1: Write the failing fan-out test**

```ts
test('fans out only to subscribers of the event document', async () => {
  const source = new MemoryCommentEventSource(); // test double exported for tests
  const a: CommentEvent[] = []; const b: CommentEvent[] = [];
  const offA = source.subscribe('doc-a', (e) => a.push(e));
  source.subscribe('doc-b', (e) => b.push(e));
  source.publish({documentId: 'doc-a', threadId: 't', kind: 'created', at: 'now'});
  expect(a).toHaveLength(1);
  expect(b).toHaveLength(0);
  offA();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/comment-events-listener.test.ts`
Expected: FAIL because the source does not exist.

- [ ] **Step 3: Implement the listener and memory source**

Copy the structure of `packages/server/src/content-events.ts`: a dedicated `pg.Client`, `LISTEN flowdoc_comments`, parameterless payload parsing, reconnect with 1 s → 30 s backoff, `subscribe` returning an unsubscribe function, and defensive JSON parsing that ignores malformed payloads. Export `MemoryCommentEventSource` for tests and local development.

- [ ] **Step 4: Add a malformed-payload test**

Publish `not a json` through the test double's parser and assert no listener throws.

- [ ] **Step 5: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/comment-events-listener.test.ts src/content-events.test.ts`
Expected: PASS.

```bash
git add packages/server/src/comment-events.ts packages/server/src/comment-events-listener.test.ts
git commit -m "feat(comments): listen for comment events from Postgres"
```

---

### Task 3: Mount the comments SSE route

**Files:**
- Create: `packages/server/src/comment-event-stream.ts`
- Create: `packages/server/src/comment-event-stream.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/index.ts`

**Interfaces:**
- Produces: `mountCommentEventStream(app, {source, heartbeatMs?})` mounting `GET /api/documents/:id/comments/events`.
- Consumes: `CommentEventSource` and `requireDocumentAccess`.

- [ ] **Step 1: Write the failing route test**

```ts
test('rejects a document the caller cannot read before opening a stream', async () => {
  const res = await request(`/api/documents/${DOCUMENT_ID}/comments/events`).set('Authorization', viewerNoAccess);
  expect(res.status).toBe(404);
  expect(res.headers['content-type']).not.toContain('text/event-stream');
});

test('streams a created event with SSE headers', async () => {
  // start stream, publish through the test source, read one chunk
  expect(headers['content-type']).toContain('text/event-stream');
  expect(chunk).toContain('event: comments');
  expect(chunk).toContain('"kind":"created"');
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/comment-event-stream.test.ts`
Expected: FAIL because the route is not mounted.

- [ ] **Step 3: Implement the route**

Copy `mountContentEventStream` in `packages/server/src/tree/event-stream.ts`. Set `text/event-stream`, `no-cache, no-transform`, `X-Accel-Buffering: no`, `Connection: keep-alive`, `res.setTimeout(0)`, `flushHeaders()`. Send `: connected`, then `: ready`. Emit `event: comments\ndata: <json>\n\n`. Heartbeat `: heartbeat` every 25 s. Close on `res.write` backpressure, `close`, or token expiry. Unsubscribe in cleanup.

- [ ] **Step 4: Wire the source**

In `api.ts`, add `commentEvents` to the API options and call `mountCommentEventStream` next to the content stream. In `index.ts`, create `PostgresCommentEventListener` from the DB connection string and pass it; default to `NO_COMMENT_EVENTS` in tests.

- [ ] **Step 5: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/comment-event-stream.test.ts src/tree/event-stream.test.ts`
Expected: PASS.

```bash
git add packages/server/src/comment-event-stream.ts packages/server/src/comment-event-stream.test.ts packages/server/src/api.ts packages/server/src/index.ts
git commit -m "feat(comments): stream comment events over SSE"
```

---

### Task 4: Update route inventory, auth matrix, and OpenAPI

**Files:**
- Modify: `packages/server/src/tree/route-coverage.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `packages/server/src/openapi.test.ts`
- Modify: `docs/openapi.json`

**Interfaces:**
- Produces: the new route is covered by the existing route inventory and capability assertions.

- [ ] **Step 1: Write the failing inventory/auth tests**

Add the route to the expected map with capability `read`, and add a viewer-allowed/commenter-allowed case to the auth matrix.

- [ ] **Step 2: Run them to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/route-coverage.test.ts src/auth-jwt-mode.test.ts src/openapi.test.ts`
Expected: FAIL because the route is absent from the inventory/spec.

- [ ] **Step 3: Update the three registries**

Add `GET /api/documents/:id/comments/events` to `route-coverage.ts`, the auth map, and `docs/openapi.json` with the SSE response shape and a `comments` event schema. Fix the stale `blocking` fields in the `CommentThread` schema only if the OpenAPI test requires it.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w @lexical-collab/server -- src/tree/route-coverage.test.ts src/auth-jwt-mode.test.ts src/openapi.test.ts`
Expected: PASS.

```bash
git add packages/server/src/tree/route-coverage.ts packages/server/src/auth-jwt-mode.test.ts packages/server/src/openapi.test.ts docs/openapi.json
git commit -m "test(comments): cover the SSE route in auth and OpenAPI"
```

---

### Task 5: Add `subscribe` to the comments adapter

**Files:**
- Modify: `packages/react/src/comments/types.ts`
- Modify: `packages/react/src/comments/httpAdapter.ts`
- Modify: `packages/react/src/comments/httpAdapter.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type CommentEventKind = 'created' | 'updated' | 'deleted';
  export type CommentEvent = {
    documentId: string;
    threadId: string;
    kind: CommentEventKind;
    at: string;
    annotationId?: string;
  };
  export type CommentsAdapter = {
    // existing list/create/reply/setResolved/remove
    subscribe?: (
      documentId: string,
      listener: (event: CommentEvent) => void,
      signal?: AbortSignal,
    ) => () => void;
  };
  ```

- [ ] **Step 1: Write the failing stream test**

```ts
test('parses comments events and stops on abort', async () => {
  const body = new ReadableStream({start(c) {
    c.enqueue(new TextEncoder().encode('event: comments\ndata: {"documentId":"d","threadId":"t","kind":"created","at":"now"}\n\n'));
    c.close();
  }});
  const events: CommentEvent[] = [];
  const off = adapter.subscribe('d', (e) => events.push(e));
  await tick();
  expect(events[0].kind).toBe('created');
  off();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/comments/httpAdapter.test.ts`
Expected: FAIL because `subscribe` does not exist.

- [ ] **Step 3: Implement `subscribe`**

Use `fetch(`${baseUrl}/api/documents/${id}/comments/events`, {headers, signal})` so the bearer token stays in the `Authorization` header. Read `response.body` with a `TextDecoder`, split on `\n\n`, ignore `:` comments, parse `event: comments` + `data:`. Return an unsubscribe that aborts. Keep `headers` function support.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/comments/httpAdapter.test.ts`
Expected: PASS.

```bash
git add packages/react/src/comments/types.ts packages/react/src/comments/httpAdapter.ts packages/react/src/comments/httpAdapter.test.ts
git commit -m "feat(comments): add SSE subscribe to the HTTP adapter"
```

---

### Task 6: Refresh threads on events, with polling fallback

**Files:**
- Modify: `packages/react/src/comments/useComments.ts`
- Modify: `packages/react/src/comments/useComments.test.ts`

**Interfaces:**
- Consumes: `CommentsAdapter.subscribe`.
- Produces: `useComments` subscribes on mount when available, refreshes after a 100 ms debounce, and keeps the existing poll when `subscribe` is absent or the stream errors.

- [ ] **Step 1: Write the failing event-refresh test**

```ts
test('refreshes once per burst of events', async () => {
  const adapter = makeAdapter();
  const {result} = renderHook(() => useComments(adapter, 'doc'));
  act(() => { adapter.emit({threadId: 'a'}); adapter.emit({threadId: 'b'}); });
  await waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2)); // initial + one refresh
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/comments/useComments.test.ts`
Expected: FAIL because no subscription is made.

- [ ] **Step 3: Implement subscription with cleanup**

Subscribe in an effect; debounce refreshes by 100 ms; clear the timer and call the unsubscribe on unmount or adapter change. Keep `pollIntervalMs` behavior untouched. If `subscribe` throws, fall back to polling and do not crash the editor.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/comments/useComments.test.ts`
Expected: PASS.

```bash
git add packages/react/src/comments/useComments.ts packages/react/src/comments/useComments.test.ts
git commit -m "feat(comments): refresh threads from live events"
```

---

### Task 7: Allow the BFF to mint a token for the comments stream

**Files:**
- Modify: `apps/flowdoc-app/internal/httpserver/token_source.go`
- Modify: `apps/flowdoc-app/internal/httpserver/token_source_test.go`
- Modify: `apps/flowdoc-app/internal/proxy/api_test.go` only if the path needs different flushing.

**Interfaces:**
- Produces: `/api/documents/:id/comments/events` is recognized as a document read path and receives a token that the server accepts for `read`, including for non-tree documents.

- [ ] **Step 1: Write the failing token test**

Add a case for the comments-events path asserting the minted claims include the document id and `read`, and that the request is not treated as a multi-document event token.

- [ ] **Step 2: Run it to verify it fails**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run Comments`
Expected: FAIL because the path falls through to the tree-verified document path.

- [ ] **Step 3: Special-case the path**

Recognize the suffix `/comments/events` in `token_source.go` near the existing `/api/events` and `/api/content-events` special cases, and mint a document-scoped read token without requiring a verified tree. Keep the existing behavior for other document paths.

- [ ] **Step 4: Run tests and commit**

Run: `cd apps/flowdoc-app && go test ./...`
Expected: PASS.

```bash
git add apps/flowdoc-app/internal/httpserver/token_source.go apps/flowdoc-app/internal/httpserver/token_source_test.go
git commit -m "feat(bff): authorize the comments SSE path"
```

---

### Task 8: End-to-end acceptance

**Files:**
- Create: `scripts/comments-sse-smoke.mjs`
- Modify: `package.json` (`smoke:comments-sse`)

**Interfaces:**
- Produces: a two-client smoke that creates, replies, resolves, and deletes a thread, asserting each event arrives within 2 seconds and no body appears in the stream.

- [ ] **Step 1: Write the failing smoke**

Use the existing API test helpers and a test comment source. Assert:
- viewer can open the stream and receives events, but `POST /comments` is `403`;
- commenter receives `created`, `updated`, `deleted` in order;
- the raw SSE bytes never contain the comment body.

- [ ] **Step 2: Run it to verify it fails**

Run: `node scripts/comments-sse-smoke.mjs`
Expected: FAIL because the route or adapter is incomplete.

- [ ] **Step 3: Make it pass and commit**

```bash
git add scripts/comments-sse-smoke.mjs package.json
git commit -m "test: add comments SSE end-to-end smoke"
```
