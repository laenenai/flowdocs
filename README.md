# Lexical Collaboration MVP

A standalone collaboration server, a reusable React editor, and an MCP server
that lets agents read and edit documents alongside people.

The platform now includes signed document access, role enforcement,
OpenBao-backed encryption at rest, encrypted image assets, host-rendered
anchors, image annotations, and read-only translation. The architecture and
the reasons behind it are in [`docs/DECISION_LOG.md`](docs/DECISION_LOG.md).

**Integrating it into your own app?** Start with the
[`embedding guide`](docs/embedding-guide.html): React props, backend
configuration, OpenBao and S3 setup, host anchor APIs, and the security
checklist.

**API reference:** the server serves an OpenAPI 3.1 document at
`/openapi.json` and interactive Swagger UI at `/docs` (for example
<http://localhost:3000/docs>). The source spec is
[`docs/openapi.json`](docs/openapi.json). Hocuspocus WebSocket
synchronization is a separate protocol and is not part of the OpenAPI
surface. The stdio MCP tools are documented separately at `/docs/mcp`, with
the generated manifest at `/mcp-tools.json`; both are produced from the
server's `tools/list` response and checked in CI.

![Editor after the two-client Playwright test](docs/screenshots/editor-e2e.png)

## What is in the box

| Package | Purpose |
| --- | --- |
| `packages/server` | Express REST API + Hocuspocus WebSocket server + Postgres persistence |
| `packages/react` | Reusable `<CollaborativeEditor>` (Lexical + Yjs + Hocuspocus) |
| `packages/mcp` | stdio MCP server for agents, backed by the HTTP API |
| `apps/web` | Vite sandbox app that consumes the React package |

Core choices:

- Lexical `0.54.0` extension API, `CollaborationPluginV2__EXPERIMENTAL`
- `BlockIdExtension` for stable block addressing (used by MCP)
- `MarkStateExtension` comments with a pluggable `CommentsAdapter`, plus a
  working Postgres-backed HTTP adapter
- Notion-style block gutter: block-type insert menu, drag to reorder,
  open-comment counts
- Floating selection toolbar and inline comment composer, modeled on the
  Lexical playground
- Table action bar for adding/removing rows and columns
- Arabic/RTL-friendly text direction (`dir="auto"` + plaintext bidi)
- Side-by-side translation with cached block projections, Arabic RTL, and a
  host-injected `TranslationAdapter`
- Append-only history with actor attribution, Markdown preview, and restore
- Hocuspocus `4.9.0` + Yjs 13 for the real-time transport
- `@lexical/mdast` CommonMark + GFM for document/block import and export
- Postgres 16 in Docker; `documents` for Yjs snapshots, `document_versions` for
  history

## Quick start

```bash
npm install
cp .env.example .env
npm run db:up
npm run db:migrate
npm run dev
```

Schema changes are versioned SQL files in [`migrations/`](migrations). The
server auto-applies them in dev/test (`AUTO_MIGRATE` defaults true outside
production); production deploys run `npm run db:migrate` before rollout, or
set `AUTO_MIGRATE=true` deliberately. Startup fails with a clear instruction
when the schema is stale.

Open <http://localhost:5173>. The API is on `http://localhost:3000` and the
Hocuspocus WebSocket is on `ws://localhost:1234`.

Open the same document URL in two browser windows to see live text, presence,
and remote cursors.

### Ports

| Service | Port |
| --- | --- |
| Web (Vite) | `5173` |
| REST API | `3000` |
| Hocuspocus | `1234` |
| Postgres host port | `5434` |

Postgres uses `5434` on the host because `5433` is commonly occupied by another
local container. The container still listens on `5432`.

## Scripts

```bash
npm run dev          # server + Vite
npm run dev:server   # server only
npm run dev:web      # Vite only
npm run db:up        # Postgres, waits for healthy
npm run db:down
npm run db:reset     # destroys the volume
npm run db:migrate   # apply pending SQL migrations
npm run db:migrate:status
npm run db:migrate:create -- add_widgets
npm run db:migrate:down -- 2   # development only; production is forward-fix

npm run typecheck    # all packages
npm run build        # all packages
npm test             # package unit tests

npm run smoke:collab  # two Hocuspocus clients, persistence, room auth
npm run smoke:history # actor attribution, preview, restore, append-only log
npm run smoke:crypto  # ciphertext at rest + authenticated reads
npm run smoke:mcp     # all 14 MCP tools over stdio
npm run e2e           # Playwright + real OpenBao + real SeaweedFS S3
```

`npm run e2e` is self-contained. It starts an isolated Docker Compose project
(`lexical-e2e`) with Postgres on `5435`, OpenBao on `8201`, and SeaweedFS S3 on
`8333`, starts the API on `3100` and web on `5273`, runs the browser suite, and
tears everything down. The suite proves document encryption with OpenBao, image
encryption with a per-asset DEK, ciphertext-only S3 objects, the authenticated
asset proxy, and role enforcement.

Useful variants:

```bash
npm run e2e:infra:up      # start the isolated infrastructure and init OpenBao
npm run e2e:infra:down    # remove the e2e containers and volumes
npm run e2e:playwright    # run only the browser suite against an existing stack
E2E_EXTERNAL=1 WEB_URL=http://localhost:5173 npm run e2e
E2E_KEEP_STACK=1 npm run e2e   # keep services/processes for debugging
```

The individual smoke scripts expect the normal dev server and web app to be
running. `smoke:mcp` also expects `TRANSLATION_PROVIDER=mock` (the default when
no HTTP provider URL is configured) for its `[ar]` translation-prefix check.

## Using the React component

```tsx
import {CollaborativeEditor} from '@lexical-collab/react';

export function DocumentScreen() {
  return (
    <CollaborativeEditor
      documentId="2e9fd023-7bee-4270-a2b2-18d630b7b041"
      collabUrl="ws://localhost:1234"
      user={{name: 'Alice', color: '#2563eb'}}
      placeholder="Start writing…"
      onStatusChange={(status) => console.log(status)}
      onError={(error) => console.error(error)}
    />
  );
}
```

The package emits its styles and imports them automatically. If your bundler
needs an explicit CSS entry, import `@lexical-collab/react/styles.css`.

The component owns only the editor session: Y.Doc, Hocuspocus provider,
awareness, toolbar, presence, cursors, and optional comments. It does not fetch
the document list or own routing.

### Comments from your own server

Comments are injected as an adapter. The editor stores only the thread id as a
Lexical mark; the adapter owns bodies, authors, replies, and resolved state, so
it can talk to any backend.

```tsx
import {
  CollaborativeEditor,
  createHttpCommentsAdapter,
} from '@lexical-collab/react';

const comments = {
  adapter: createHttpCommentsAdapter({
    baseUrl: 'https://comments.example.com',
    headers: () => ({Authorization: `Bearer ${token}`}),
  }),
  author: {id: 'alice', name: 'Alice', color: '#2563eb'},
  pollIntervalMs: 15000,
};

<CollaborativeEditor
  documentId={documentId}
  collabUrl="wss://collab.example.com"
  user={{name: 'Alice', color: '#2563eb'}}
  comments={comments}
/>;
```

To use a different comment service, implement the `CommentsAdapter` interface:

```ts
type CommentsAdapter = {
  list(documentId: string, signal?: AbortSignal): Promise<CommentThread[]>;
  create(documentId: string, input: CreateCommentInput): Promise<CommentThread>;
  reply(documentId: string, threadId: string, input: CreateReplyInput): Promise<CommentThread>;
  setResolved(documentId: string, threadId: string, resolved: boolean): Promise<CommentThread>;
  remove(documentId: string, threadId: string): Promise<void>;
};
```

Open comment ranges are highlighted in amber; hovering a thread card or its
gutter badge strengthens only that thread's highlight. Selecting text and
choosing **Add comment** opens a composer next to the selection; the sidebar
remains the thread list. Resolved threads stay hidden until reopened.

`useComments(adapter, documentId, pollIntervalMs)` is exported too, for a host
that wants to render its own panel. Omit the `comments` prop and all comment UI
disappears. Set `comments.canComment` to `false` for viewers: threads and marks
stay visible, while text comment creation, replies, resolve, and delete actions
are hidden. The sandbox uses `createHttpCommentsAdapter` against
`/api/documents/:id/comments`; see [`docs/API.md`](docs/API.md).

Set the top-level `readOnly` prop when the host knows the document is
view-only. It hides anchor and image insertion actions and passes `readOnly` to
host anchor renderers; the server remains the enforcement point.

### Side-by-side translation

`SideBySideTranslation` wraps the same collaborative editor with a language
toolbar and a read-only translated pane. The source stays editable; the target
is a block projection served by the translation API, never Yjs state for a
second language. Hoist the adapter with `useMemo` or at module scope so its
identity is stable across renders.

```tsx
import {useMemo} from 'react';
import {
  SideBySideTranslation,
  createHttpTranslationAdapter,
} from '@lexical-collab/react';

const translation = useMemo(
  () => ({
    adapter: createHttpTranslationAdapter({baseUrl: 'https://api.example.com'}),
    sourceLanguage: 'en',
    targetLanguage: 'ar',
    languages: [
      {code: 'en', label: 'English'},
      {code: 'ar', label: 'Arabic'},
      {code: 'es', label: 'Spanish'},
      {code: 'fr', label: 'French'},
      {code: 'de', label: 'German'},
    ],
  }),
  [],
);

<SideBySideTranslation
  documentId={documentId}
  collabUrl="wss://collab.example.com"
  user={{name: 'Alice', color: '#2563eb'}}
  comments={comments}
  translation={translation}
/>;
```

The **Translate** button forces a refresh. While **Live** is on, a later source
edit re-translates after 800 ms of quiet; the first collaborative sync only
loads the cached snapshot. Arabic and other RTL targets get `dir="rtl"` and a
script-appropriate font stack automatically. To use another backend, implement
`TranslationAdapter` (`get`, `translate`, `remove`) or point
`createHttpTranslationAdapter` at a service with the same routes. The sandbox's
**Side by side** button toggles this view on the document page.

Translation is cached in Postgres by source hash and block id, so unchanged
blocks are reused between refreshes and viewers. Editable target documents wait
for the Phase 3 conflict-policy gate; see
[`docs/TRANSLATION.md`](docs/TRANSLATION.md),
[`docs/PLATFORM.md`](docs/PLATFORM.md), and D19 in
[`docs/DECISION_LOG.md`](docs/DECISION_LOG.md).

![Side-by-side English source and Arabic target](docs/screenshots/side-by-side-translation.png)

### Block gutter

Hover or focus a block to get its gutter controls: `+` opens a block-type
insert menu (paragraph, headings, quote, lists, table), `⠿` drags the block to
reorder, and the numbered badge opens the open-comment threads that touch that
block. The main toolbar has the same block-type menu for the current selection.
The gutter is a DOM overlay; controls are not stored in the Yjs document.
Disable it with `showBlockGutter={false}`.

![Block gutter with an open comment](docs/screenshots/block-gutter-comments.png)

### Selection toolbar and tables

Select text to get a floating toolbar with bold, italic, underline,
strikethrough, inline code, link, and comment actions. The toolbar flips below
the selection when there is no room above, so it never covers the main toolbar.

Click inside a table to reveal a floating action bar for adding a row below,
adding a column to the right, and deleting the active row or column.

### History and who changed what

Every change is attributed to the actor sent by the browser or MCP client and
coalesced into a version after a short quiet period. The sandbox's **History**
button lists versions, shows a block-level summary (`added 1 block, edited 2
blocks`), previews the version as Markdown, and restores it. Restoring appends a
new history entry, so the previous content is never lost.

History uses the same actor identity as editing:

- The browser sends the local user's name/id/colour to Hocuspocus and to
  mutating REST calls.
- MCP sends `COLLAB_ACTOR_ID`, `COLLAB_ACTOR_NAME`, and `COLLAB_ACTOR_COLOR`.
- Anything else can send `X-Actor-Id`, `X-Actor-Name`, and `X-Actor-Color`.

These values are **not verified** in the MVP. The switch point for real auth is
`packages/server/src/auth.ts`.

![History drawer with actor attribution and Markdown preview](docs/screenshots/history.png)

The history endpoints are documented in [`docs/API.md`](docs/API.md).

## Using the MCP server

Build it first, then point any MCP host at the built entry point:

```bash
npm run build -w @lexical-collab/mcp
```

Example MCP host configuration:

```json
{
  "mcpServers": {
    "lexical-collab": {
      "command": "node",
      "args": ["/absolute/path/to/lexical/packages/mcp/dist/index.js"],
      "env": {
        "COLLAB_API_URL": "http://localhost:3000",
        "COLLAB_API_TOKEN": ""
      }
    }
  }
}
```

Tools:

- `list_documents`, `create_document`, `get_document`, `rename_document`
- `read_document`, `replace_document`
- `list_blocks`, `read_block`, `insert_blocks`, `replace_block`, `delete_block`
- `list_translations`, `get_translation`, `translate_document`

Agents should prefer block-level edits. Block ids are stable through edits and
moves; array positions are not. Translations are cached read-only projections;
`translate_document` refreshes only changed blocks. `get_translation` reports a
missing snapshot without raising an error. The MCP server talks only to the HTTP
API, never to Postgres or the Yjs room directly.

## API

The full contract is in [`docs/API.md`](docs/API.md). The short version:

- Document CRUD under `/api/documents`
- Whole-document Markdown at `/api/documents/:id/markdown`
- Block list/read/insert/replace/delete under `/api/documents/:id/blocks`
- Cached translation list/read/refresh/delete under
  `/api/documents/:id/translations`
- `GET /api/health`

There is no authentication in this MVP. `Authorization` headers are accepted
but ignored. Do not expose the server publicly.

## Persistence model

```sql
CREATE TABLE documents (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  state       bytea,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
```

- New documents are seeded server-side with one empty paragraph.
- Hocuspocus stores the encoded Yjs state on a 1s debounce (5s max).
- The store path only runs `UPDATE`, so a late save cannot resurrect a deleted
  document.
- Graceful shutdown flushes pending stores.

## Docker

Default dev uses Postgres only. To run the built server in Compose as well:

```bash
docker compose --profile full up --build
```

This starts Postgres and the server. The web app still runs with
`npm run dev:web` so it keeps hot reload. The runtime image includes
`migrations/`; run `docker compose exec server node packages/server/dist/migrate-cli.js up`
before a production rollout, or set `AUTO_MIGRATE=true` on the server service.

## Verification performed

- `npm run typecheck` — all four workspaces pass
- `npm run build` — server, React package, MCP package, Vite app pass
- `npm test` — server seed + Markdown round-trip tests pass
- `npm run smoke:collab` — real-time sync, persistence, unknown-room rejection
- `npm run smoke:mcp` — 14 tools, create/insert/read/replace/delete by block ID,
  translate/list/get translations
- `npm run e2e` — two users, bidirectional sync, presence, Markdown export and
  import, reload persistence, table insertion, table action bar, block-id
  exposure, comment create/reply/resolve, comment highlights and active-thread
  linking, inline comment composer and cancel/re-entry, floating selection
  toolbar, block type and gutter insert menus, gutter comment count, gutter
  insert + drag handle, history list/preview, comments reloaded from the
  server, side-by-side translation, and the Arabic RTL translation pane
- History API smoke test — Alice creates, Bob edits, the version list attributes
  the change to Bob, preview returns Markdown, and restore appends a new version
  and reverts the document

## Current limitations

- No auth, roles, or per-document permissions. The seam is `server/src/auth.ts`.
- Single server process; no Redis or shared locking for horizontal scale.
- Comments are not live-synced through Yjs; the panel refreshes on mount, after
  mutations, and on an optional poll interval. Thread bodies live in the
  injected adapter/store.
- History stores a full Yjs snapshot per coalesced version. It is simple and
  restorable, but needs retention/compaction before very long-lived documents.
- The gutter reorders top-level blocks only. The table action bar supports
  add/delete row and column, not sorting, merging, or column drag.
- The inline comment composer is anchored at selection time; it does not follow
  the text if the page scrolls while it is open.
- RTL support covers text direction and logical text alignment. The gutter and
  some editor chrome still use a visually LTR layout.
- Translation targets are read-only projections. Live mode refreshes on source
  edits, but editing the target language requires the Phase 3 conflict policy.
- Actor identity is self-asserted; history says who *claimed* to make a change.
- Markdown is lossy for underline, colors, merged cells, and column widths.
- Yjs 14 `@lexical/y` is not used because it is incompatible with Hocuspocus's
  Yjs 13 transport.
- One deterministic initial block id is shared across new documents; block ids
  are unique within a document, not globally.
