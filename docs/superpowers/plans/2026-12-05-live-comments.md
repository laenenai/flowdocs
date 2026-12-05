# Live Comments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Deliver comment bodies live over authenticated SSE while keeping them out of Yjs, and add an opaque host ref to comment threads.

**Architecture:** Comment mutations stay in Postgres/REST and publish tiny `pg_notify` events. An authenticated SSE endpoint streams thread-change ids to the comment adapter, which refetches. Polling remains a fallback. Comment bodies never enter the Yjs document.

**Tech Stack:** TypeScript, Express 5, `pg` LISTEN/NOTIFY, React 19, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-05-live-comments-design.md`

## Global Constraints

- SSE events contain ids and kinds only; never bodies, authors, or host data.
- SSE requires the same `read` capability as comment listing.
- Comment bodies remain in Postgres; no Yjs comment body node.
- Host `ref` is opaque, max 512 chars, no control characters.
- Agents use the same REST mutations and therefore emit the same events.
- Polling remains a fallback when SSE is unavailable.

---

### Task 1: Server comment events + SSE + host ref

**Files:**
- Create: `packages/server/src/comments-events.ts`
- Modify: `packages/server/src/api.ts`, `comments-db.ts`, `comments-types.ts`, `db.ts`, `docs/openapi.json`
- Test: `packages/server/src/comments-events.test.ts`, `comments-image.test.ts`, `openapi.test.ts`

**Interfaces:**
- `CommentEvent = {documentId:string; threadId:string; kind:'created'|'updated'|'deleted'; at:string}`
- `publishCommentEvent(event): Promise<void>`
- `subscribeToCommentEvents(listener): Promise<() => void>`
- `GET /api/documents/:id/comments/events` → `text/event-stream`, event `comments`, payload `CommentEvent`.
- `CommentThread.ref?: string`; `CreateCommentInput.ref?: string`.

- [ ] **Step 1: Write failing tests** for event validation, `pg_notify` payload, host-ref validation, and OpenAPI coverage.
- [ ] **Step 2: Implement the event bus** with a dedicated `pg` client, `LISTEN flowdoc_comments`, reconnect, and cleanup.
- [ ] **Step 3: Publish after create/reply/resolve/delete** in `api.ts`; do not fail the mutation if NOTIFY fails, but log it.
- [ ] **Step 4: Add the SSE route** with read capability, heartbeat, document filtering, and close cleanup.
- [ ] **Step 5: Add `host_ref`** to `comment_threads`, API validation, and response mapping.
- [ ] **Step 6: Update OpenAPI** and run server tests/typecheck/build.
- [ ] **Step 7: Commit.**

### Task 2: React SSE adapter + live refresh

**Files:**
- Modify: `packages/react/src/comments/types.ts`, `httpAdapter.ts`, `useComments.ts`, `apps/web/src/api.ts` if needed
- Test: `packages/react/src/comments/httpAdapter.test.ts`, `useComments.test.ts`

**Interfaces:**
- `CommentsAdapter.subscribe?(documentId, listener, signal?) => () => void`
- `CommentEvent` duplicated in React types or imported from a shared type.
- `createHttpCommentsAdapter` parses `text/event-stream` over authenticated `fetch`.
- `useComments` refreshes on events with debounce; polling remains.

- [ ] **Step 1: Write failing tests** for SSE parsing, unsubscribe/abort, reconnect, and event-driven refresh.
- [ ] **Step 2: Implement the streaming subscription** with `Authorization` header.
- [ ] **Step 3: Wire `useComments`** to subscribe, debounce refreshes, and fall back to polling.
- [ ] **Step 4: Run React tests/typecheck/build.**
- [ ] **Step 5: Commit.**

### Task 3: E2E + docs

**Files:**
- Modify: `scripts/e2e.mjs`, `docs/API.md`, `docs/embedding-guide.html`, `docs/SECURITY.md`

- [ ] **Step 1: Add a two-browser live comment test** (Bob sees Alice's comment and resolve within 2 seconds).
- [ ] **Step 2: Document SSE, host ref, and the polling fallback.**
- [ ] **Step 3: Run full typecheck, tests, build, smokes, and `npm run e2e`.**
- [ ] **Step 4: Commit.**
