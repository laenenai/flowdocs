> **Superseded:** This document describes the earlier single-package, index-based sandbox plan. The shipped MVP uses the extension API, block IDs, a reusable React package, and an MCP server. See `docs/DECISION_LOG.md` for the final decisions.

# Lexical + Hocuspocus + Postgres collaboration sandbox

**Date:** 2026-12-04
**Status:** Proposed, awaiting approval
**Approach:** A — dev-first split (chosen by product owner)

## Intent

Build a local sandbox for evaluating Lexical's collaborative editing against a
self-hosted Hocuspocus server with Postgres persistence. The sandbox is a
multi-document workspace: anyone using it can list, create, open, rename, and
delete documents, and multiple browser tabs/windows can edit the same document
at the same time.

There is deliberately no authentication or per-document authorization in this
version. The server should still keep a single, obvious seam where
authentication and document-level access checks can be added later.

The React editor must be a self-contained component (`<CollaborativeEditor />`)
inside the sandbox so it can be lifted into another app or promoted to a
workspace package once its API settles.

## Goals

- `docker compose up -d` starts Postgres.
- `npm install` then `npm run dev` starts the Vite app and the Node server.
- A document list supports create, open, rename, and delete.
- Each document gets its own Hocuspocus room and its own persisted Yjs state.
- Two or more clients editing the same document see live text changes, remote
  cursors, and a presence list.
- Two clients editing different documents do not see each other's content or
  presence.
- Content survives a browser refresh, a server restart, and a full
  `docker compose down` / `up` cycle.
- The editor component is reusable and does not know how the document list is
  rendered.
- The code clearly marks where auth and authorization will go.

## Non-goals

- User accounts, login, tokens, roles, or per-document permissions.
- Production deployment, TLS, reverse proxies, or horizontal scaling.
- Redis or any multi-instance coordination.
- Offline editing with `y-indexeddb`, undo across reconnects, or version
  history.
- Comments, mentions, images, file uploads, tables, or embeds.
- A full test suite or CI pipeline. Basic type/build checks and a manual
  two-client verification are enough for this sandbox.

## Anti-goals

- Bootstrapping a document from multiple clients at once. That can duplicate
  the initial paragraph, so initial content is seeded by the server.
- Allowing arbitrary WebSocket document names. The server checks that the
  document exists before accepting the connection.
- Recreating a deleted document when a late autosave arrives.
- Treating the database as a replacement for the live Yjs state; the Yjs state
  is the source of truth, with Postgres as its durable snapshot.

## Constraints and versions

- Node.js 22 or newer. The local machine has Node 26.
- npm, no workspace or monorepo tooling.
- React 19, TypeScript, Vite 8.
- Lexical `0.54.0`, `@lexical/react` `0.54.0`, `@lexical/yjs` `0.54.0`,
  `@lexical/headless` `0.54.0`.
- Hocuspocus `4.9.0` server, provider, and database extension.
- Postgres 16 (Alpine image) in Docker Compose.
- Local ports: web `5173`, REST API `3000`, Hocuspocus `1234`, Postgres `5433`
  on the host (to avoid colliding with a local Postgres on 5432).

## Approaches considered

### A. Dev-first split — chosen

Vite + React on `:5173`, one Node process hosting Express on `:3000` and
Hocuspocus on `:1234`, and Postgres in Docker Compose. `npm run dev` runs the
web app and server together; Postgres is started separately with
`docker compose up -d`.

Why it wins: fastest iteration, straightforward debugging, small compose file,
and the editor component stays cleanly separated in `src/editor`. It leaves
production concerns for later.

### B. Everything in Docker Compose — rejected

Postgres, Hocuspocus, and a built frontend served by nginx all run as
containers. This is closer to production, but every frontend change requires a
rebuild, hot reload is lost, and the sandbox spends its effort on Docker
plumbing rather than the editor. Revisit this only when a deployment
walkthrough is needed.

### C. Workspace package monorepo — rejected

pnpm workspace with `packages/lexical-collab`, `apps/web`, and `apps/server`.
This is the right end state if several apps will import the editor
immediately, but it adds workspace linking and build configuration before the
component's API is known. The chosen approach keeps `src/editor` independently
exportable so it can be promoted later without a rewrite.

## Architecture

```
┌──────────────────────────── Browser ────────────────────────────┐
│  Vite + React                                                   │
│                                                                  │
│  /                     DocumentsPage  ── REST ──┐               │
│  /doc/:id              DocumentPage             │               │
│                          └─ CollaborativeEditor │               │
│                               ├─ Lexical        │               │
│                               ├─ @lexical/yjs   │               │
│                               └─ Hocuspocus      │               │
│                                    provider      │               │
└──────────────────────────────────────┬───────────┼───────────────┘
                                       │ WebSocket │ HTTP /api
                                       ▼           ▼
                             ┌──────────────────────────┐
                             │ Node process             │
                             │  Hocuspocus :1234        │
                             │   └─ Database extension  │
                             │  Express API :3000       │
                             │   └─ pg Pool             │
                             └────────────┬─────────────┘
                                          │ SQL
                                          ▼
                                   Postgres :5433
```

Vite proxies `/api` to `http://localhost:3000`, so the browser uses same-origin
REST requests. The WebSocket connection goes directly to
`ws://localhost:1234` unless `VITE_COLLAB_URL` overrides it.

## Repository layout

```
.
├── docker-compose.yml
├── package.json
├── tsconfig.json                 # web/editor
├── tsconfig.server.json          # server
├── vite.config.ts
├── index.html
├── .env.example
├── .gitignore
├── README.md
├── docs/superpowers/specs/2026-12-04-lexical-hocuspocus-postgres-sandbox-design.md
├── server/
│   ├── index.ts                  # boot: DB, Hocuspocus, Express, shutdown
│   ├── api.ts                    # Express routes and validation
│   ├── auth.ts                   # dev-only user + access seam
│   ├── collab.ts                 # Hocuspocus config and auth hook
│   ├── db.ts                     # pool, schema init, document queries
│   ├── seed.ts                   # server-side initial Yjs state
│   └── env.ts                    # typed environment configuration
└── src/
    ├── main.tsx
    ├── App.tsx                   # routes
    ├── api.ts                    # typed REST client
    ├── styles.css
    ├── pages/
    │   ├── DocumentsPage.tsx
    │   └── DocumentPage.tsx
    └── editor/
        ├── index.ts              # public exports
        ├── CollaborativeEditor.tsx
        ├── EditorTheme.ts
        ├── Toolbar.tsx
        ├── PresenceBar.tsx
        ├── ConnectionBadge.tsx
        ├── useCollaborativeProvider.ts
        └── editor.css
```

## Data model

One table is enough for the sandbox:

```sql
CREATE TABLE IF NOT EXISTS documents (
  id          text PRIMARY KEY,
  title       text NOT NULL,
  state       bytea,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS documents_updated_at_idx
  ON documents (updated_at DESC);
```

- `id` is a server-generated UUID (`crypto.randomUUID()`), used as the
  Hocuspocus document name.
- `title` is display-only and defaults to `Untitled document`.
- `state` is the encoded Yjs update (`Y.encodeStateAsUpdate`), or `null` only
  in the brief interval before the server seeds it.
- The server creates the table at startup. No migration framework in this
  version; the README notes that a real app needs one.

### Initial state

Every new document is created with a server-generated initial Yjs state
containing one empty paragraph. This removes the client-side bootstrap race
documented by Lexical.

`server/seed.ts` uses `createHeadlessEditor` from `@lexical/headless` plus
`createBinding` and `syncLexicalUpdateToYjs` from `@lexical/yjs` with a no-op
provider (the pattern in Lexical's collaboration FAQ), then returns
`Y.encodeStateAsUpdate(binding.doc)`.

The client passes `shouldBootstrap={false}` because the state already exists.

If headless seeding proves unworkable during implementation, the fallback is:
insert an empty Yjs update, have only the document-creation request seed it
through a server-side `onCreateDocument` hook, and keep client bootstrapping
off. Both variants preserve the important property: one seeder, server-side.

## REST API

All endpoints are JSON. Errors use `{ "error": "message" }`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Liveness plus a `SELECT 1` database check |
| `GET` | `/api/documents` | List documents, newest `updated_at` first |
| `POST` | `/api/documents` | Create a document (`{ title? }`) |
| `GET` | `/api/documents/:id` | Document metadata, no `state` |
| `PATCH` | `/api/documents/:id` | Rename (`{ title }`) |
| `DELETE` | `/api/documents/:id` | Close live connections and delete |
| `GET` | `/api/documents/:id/markdown` | Export the whole document as Markdown |
| `PUT` | `/api/documents/:id/markdown` | Replace the whole document from Markdown |
| `GET` | `/api/documents/:id/blocks/:index/markdown` | Export one top-level block |
| `PUT` | `/api/documents/:id/blocks/:index/markdown` | Replace one top-level block |
| `POST` | `/api/documents/:id/blocks` | Insert Markdown blocks at an index or append |

Document metadata shape:

```ts
type DocumentSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};
```

Validation rules:

- `title` is trimmed, must be 1–200 characters, defaults to
  `Untitled document`.
- `:id` must be a well-formed UUID; otherwise return `400`.
- Missing document returns `404`.

Create flow:

1. Generate the UUID.
2. Generate the initial Yjs state (cached after first call).
3. Insert the row with `title` and `state`.
4. Return `201` with the summary.

Delete flow:

1. Verify the document exists.
2. `hocuspocus.closeConnections(id)` to disconnect live editors.
3. `DELETE FROM documents WHERE id = $1`.
4. Return `204`.

The Hocuspocus persistence `store` callback only ever runs an `UPDATE`. If a
debounced store lands after the delete, it updates zero rows and cannot
resurrect the document.

## Hocuspocus server

`server/collab.ts` builds and starts the server:

```ts
const server = new Server({
  port: env.COLLAB_PORT,
  quiet: true,
  debounce: 1000,
  maxDebounce: 5000,
  async onAuthenticate({ documentName }) {
    // Auth seam. Today every caller is the same dev user.
    const user = getDevUser();
    await assertDocumentExists(documentName);
    return { user };
  },
  extensions: [
    new Database({
      fetch: async ({ documentName }) => getDocumentState(documentName),
      store: async ({ documentName, state }) =>
        updateDocumentState(documentName, state),
    }),
  ],
});
```

Behavior:

- `onAuthenticate` rejects connections to document names that do not exist in
  Postgres. This prevents clients from creating arbitrary rooms and makes a
  deleted document unreachable to new connections.
- The `Database` extension loads the stored update in `onLoadDocument` and
  saves a fresh `Y.encodeStateAsUpdate(document)` on the debounced store.
- `getDocumentState` returns `Buffer | null`; `updateDocumentState` runs
  `UPDATE documents SET state = $2, updated_at = now() WHERE id = $1`.
- `server/index.ts` starts Hocuspocus, starts Express, and handles
  `SIGINT`/`SIGTERM` by closing the API, calling `server.destroy()` (which
  flushes pending stores), and ending the pg pool.

Hocuspocus v4 hook payloads use web-standard `Request`/`Headers`; the design
does not rely on Node-specific request fields.

## Auth seam

`server/auth.ts` contains:

```ts
export type DevUser = { id: string; name: string };

export function getDevUser(): DevUser {
  return { id: "dev-user", name: "Dev User" };
}

export async function assertDocumentExists(documentId: string): Promise<void> {
  const exists = await documentExists(documentId);
  if (!exists) {
    throw new Error("Document not found");
  }
}
```

`getDevUser` is the only place to replace later with token/session lookup.
`assertDocumentExists` is the only place to add per-document permission checks.
The REST handlers call the same helper so REST and WebSocket behavior stay
consistent.

The editor's display name and cursor color are client-local and stored in
`localStorage`; they are not identity or authorization.

## Editor component

Public API:

```ts
export type CollaborativeEditorProps = {
  documentId: string;
  userName: string;
  userColor: string;
  collabUrl?: string;
};

export function CollaborativeEditor(props: CollaborativeEditorProps): JSX.Element;
```

Internals:

- `LexicalCollaboration` wraps the composer so Lexical shares one `yjsDocMap`.
- `LexicalComposer` uses `editorState: null`, namespace `lexical-sandbox`, the
  rich-text theme, and the nodes needed by the toolbar.
- `CollaborationPlugin` gets a stable `providerFactory`, `id={documentId}`,
  `username`, `cursorColor`, `shouldBootstrap={false}`, and a
  `cursorsContainerRef` pointing at the editor overlay.
- `useCollaborativeProvider` owns provider creation and cleanup:
  - Get or create the `Y.Doc` from the `yjsDocMap`.
  - Create one `HocuspocusProvider` per document with
    `name: documentId`, `document: doc`, and `awareness: new Awareness(doc)`.
  - Expose the provider and its connection status to the presence bar and
    badge.
  - Destroy providers on unmount so HMR and route changes do not leak sockets.
- The provider factory is memoized; an inline factory would recreate the
  provider on every render and break the connection.

Lexical compatibility note: `@lexical/yjs`'s `Provider` type expects a non-null
`awareness`, while `HocuspocusProvider.awareness` is typed
`Awareness | null`. The adapter creates the `Awareness` explicitly and casts at
the boundary, with a comment explaining why. This is a type-level mismatch, not
a runtime one.

### Editing features

- Paragraph, H1, H2, H3, quote, bulleted list, numbered list.
- Bold, italic, underline, strikethrough, inline code.
- Link add/remove via a small URL prompt.
- Clear formatting.
- Undo/redo, with buttons disabled based on `CAN_UNDO_COMMAND` /
  `CAN_REDO_COMMAND`.
- Placeholder text.
- Toolbar state reflects the current selection and block type.
- Remote cursors and selections rendered by `CollaborationPlugin`.

### Presence and connection UI

- `PresenceBar` subscribes to `provider.awareness` `change`/`update` events,
  maps states to `{ clientId, name, color, focusing }`, deduplicates by client
  ID, and renders colored initials plus a tooltip/name.
- `ConnectionBadge` listens to the provider `status` event and shows
  `connecting`, `connected`, or `disconnected`. Hocuspocus reconnects
  automatically; no retry button is needed in v1.
- The local user name/color live in `localStorage` (`lexical-sandbox:user`).
  A small header control lets the user change their display name; the color is
  picked deterministically from a fixed palette on first use.

## Extension phase: block gutter and tables

These are in scope after the core editor is working. They are additive and must
not change the collaboration or persistence model.

### Block gutter

Lexical ships `DraggableBlockPlugin_EXPERIMENTAL` from
`@lexical/react/LexicalDraggableBlockPlugin`. It renders a portal next to
top-level blocks with a draggable handle and a drop-target line. It supports
reordering only, and it is experimental, so the README must say so.

The sandbox wraps it in a custom gutter UI:

- A drag handle (`⠿`) and a “+” button appear to the left of the hovered
  top-level block.
- The “+” button opens a small menu: paragraph, heading 1/2/3, quote,
  bulleted list, numbered list, and table.
- Choosing an item inserts the new block after the hovered block, then focuses
  it.
- `isOnMenu` keeps the gutter visible while the menu is open.
- The plugin is anchored to the editor shell element, not `document.body`, so
  it positions correctly inside the page layout.

Known limits: top-level blocks only, no nested-block drag, and the plugin API
may change. A drag through a remote collaborator's cursor is not specially
handled; the Yjs update is still correct.

### Tables

The table feature uses `@lexical/table` plus `TablePlugin`:

- Nodes: `TableNode`, `TableRowNode`, `TableCellNode`.
- `TablePlugin` with cell merge, cell background color, tab navigation, and
  horizontal scrolling enabled.
- Toolbar “Table” button opens a small row/column picker (up to 8×8) and
  inserts a table with a header row through `INSERT_TABLE_COMMAND`.
- A floating table action menu appears when the selection is inside a table.
  It offers:
  - insert row above/below, insert column left/right
  - delete row, delete column
  - merge selected cells, unmerge
  - toggle header row, toggle header column
  - cell background color (small swatch palette plus “none”)
- All actions use the public `@lexical/table` utilities and run inside
  `editor.update()`; the menu reads selection state in `editor.read()`.
- The menu is positioned from the selected cell's DOM element and portaled
  into the editor shell.

Custom React components **inside** table cells are explicitly out of scope.
Lexical tables are element-node based (`TableNode`/`TableRowNode`/
`TableCellNode`), not decorator-based. Inserting a block `DecoratorNode` into a
cell works in simple cases but interferes with table selection, merging, and
copy/paste. If a future use case needs a fully custom table-like widget, model
it as its own top-level block `DecoratorNode` rather than bending the table
nodes. Column resizing is a follow-up; it is not part of this phase.

## Markdown import/export API

The sandbox exposes Markdown for whole documents and for individual top-level
blocks. This uses `@lexical/mdast` (experimental in Lexical 0.54) because it
supports CommonMark + GFM, including tables, and shares one grammar for import
and export. `@lexical/markdown` remains the stable fallback if the experimental
API becomes a problem.

### Conversion model

Server-side conversion uses a headless editor built with the extension API:

```ts
const markdownEditor = buildEditorFromExtensions(
  defineExtension({
    name: "lexical-sandbox-markdown",
    dependencies: [
      MdastCommonMarkExtension,
      MdastGfmExtension,
      MdastExtension,
      TableExtension,
    ],
  }),
);
```

The editor is created per request, bound to the live Hocuspocus `Y.Doc` with
`createBinding` from `@lexical/yjs` and a no-op provider, exactly like the
initial-state seed. A small listener pair keeps Lexical and Yjs in sync while
the conversion runs.

- **Export** reads the live document and calls
  `$convertToMarkdownString(node?)`, where `node` is the root for a whole
  document or one top-level block for a block export.
- **Import** calls `$convertFromMarkdownString(markdown)` for a whole document
  (it clears the root first) or replaces one top-level block with the result of
  `$generateNodesFromMarkdownString(markdown)`.
- Import runs through `hocuspocus.openDirectConnection(documentName)` and a
  `transact()` block, so connected clients receive the changes immediately and
  the normal store hook persists the new state.
- Whole-document import is serialized per document with an in-process promise
  lock (`server/locks.ts`) so two imports cannot interleave. Concurrent human
  edits during an import still merge through Yjs; the API does not promise that
  an import wins over every concurrent keystroke.
- Block indexes are zero-based positions among top-level root children at the
  moment of the request. They are intentionally simple for the sandbox. Stable
  block IDs need `BlockIdExtension`, which is extension-only and therefore a
  later migration; the README states the positional limitation.

Request/response shapes:

```ts
// GET /api/documents/:id/markdown
{ markdown: string }

// PUT /api/documents/:id/markdown
{ markdown: string } // request; response: { ok: true }

// GET /api/documents/:id/blocks/:index/markdown
{ index: number; markdown: string }

// PUT /api/documents/:id/blocks/:index/markdown
{ markdown: string } // response: { index: number }

// POST /api/documents/:id/blocks
{ markdown: string; index?: number } // response: { inserted: number }
```

Limits and lossiness:

- Request body limit: 1 MiB of Markdown.
- Raw HTML in Markdown stays literal text; `MdastHtmlExtension` is not enabled.
- Markdown is lossy for editor-only formatting (underline, text color, custom
  table cell backgrounds). Those properties remain in the Yjs state but do not
  appear in exported Markdown and are not restored by import.
- GFM tables round-trip, but merged cells and column widths are flattened or
  dropped, as GFM has no representation for them.
- The `@lexical/mdast` API is experimental and pinned to Lexical 0.54.0.

### UI

The document header gets two actions:

- **Export Markdown** fetches the Markdown endpoint and downloads
  `<title>.md`.
- **Import Markdown** opens a file picker for `.md` / `.markdown`, asks for
  confirmation that the current document will be replaced, and PUTs the file
  contents.

The block gutter menu also gets **Copy block as Markdown**, which uses the
block endpoint and writes the result to the clipboard. Block-level import is
API-only in this phase.

## Advanced collaboration assessment

These Lexical features were reviewed against the chosen Hocuspocus/Yjs 13 stack.
One of them cannot be used as-is; the others need an explicit decision.

### Yjs 14 server-side editing (`@lexical/y`)

`@lexical/y/headless` is a Yjs 14 API: its peer dependency is
`@y/y@14.0.0-rc.29`. Hocuspocus 4.9 peers on `yjs@^13.6.8`. They do not share
a document or transport, so **`seedYState` / `editYState` / `readYState` from
`@lexical/y/headless` cannot be used with this Hocuspocus server**.

The sandbox keeps using `@lexical/yjs` (Yjs 13) for server-side seed and
Markdown conversion. Markdown import is serialized per document, which is the
same "one write at a time per document" rule the Yjs 14 server docs require.
Migrating to `@lexical/y` would mean replacing Hocuspocus with a Yjs 14 relay
and is a separate project.

### Comments and annotations

Two implementations are possible:

- **Stable v1 path:** `MarkNode` from `@lexical/mark`, which works with the
  v1 `CollaborationPlugin`. It is a wrapper element; overlapping comments need
  the playground-style nested resolver, and structural edits sync as
  delete/re-insert, so concurrent edits can move text.
- **Extension path:** `MarkStateExtension` (or `defineMarkExtension` flavors)
  stores ids as NodeState on leaves. Lexical documents it as the better choice
  for overlapping comments and concurrent edits, but it is extension-only and
  is recommended with the v2 or Yjs 14 binding. Using it means migrating the
  editor to `LexicalExtensionComposer` and
  `CollaborationPluginV2__EXPERIMENTAL`.

Either way, the comment body, author, replies, and resolved state belong in an
app store (for this sandbox, a Postgres table or a `Y.Map`), not in the editor
text. The text carries only thread ids.

### Block IDs

`BlockIdExtension` is extension-only, experimental, and stores `blockId` as
NodeState. The current classic composer cannot register it. Until the editor
migrates to the extension API, the block Markdown API addresses top-level
blocks by position. Stable block ids are the reason to migrate; they are not
required for the core collaboration sandbox.

### Collaboration FAQ decisions already reflected

- Yjs is the source of truth; Postgres stores snapshots.
- Initial content is seeded by the server, not by racing clients.
- Server-side writes are serialized per document.
- A document is loaded once per room and stored through the debounced
  Hocuspocus snapshot, with a graceful-shutdown flush.
- Offline-first usage and `y-indexeddb` are out of scope.

## Pages and flow

`/` — document list:

- Fetch `/api/documents` on mount.
- “New document” creates one and navigates to `/doc/:id`.
- Each row shows title, last-updated time, and a delete action with
  confirmation.
- Inline rename uses `PATCH /api/documents/:id`.
- Empty state explains how to create the first document.

`/doc/:id` — editor:

- Fetch `/api/documents/:id`; on `404` show “Document not found” with a link
  back to the list.
- Header: back link, editable title, connection badge, presence bar.
- Body: the `<CollaborativeEditor />` with a stable `key={documentId}` so a
  route change remounts the editor and binding.
- A deleted document closes the socket server-side; the page shows the
  disconnected state and can redirect after the next metadata fetch fails.

## Configuration

`.env.example`:

```dotenv
DATABASE_URL=postgres://lexical:lexical@localhost:5433/lexical
API_PORT=3000
COLLAB_PORT=1234
VITE_COLLAB_URL=ws://localhost:1234
```

- The server loads `.env` with `dotenv`.
- Vite exposes only `VITE_*` variables.
- If `VITE_COLLAB_URL` is unset, the editor falls back to
  `ws://localhost:1234`.

## Docker Compose

A single `db` service:

```yaml
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: lexical
      POSTGRES_PASSWORD: lexical
      POSTGRES_DB: lexical
    ports:
      - "5433:5432"
    volumes:
      - lexical_pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U lexical -d lexical"]
      interval: 2s
      timeout: 3s
      retries: 20

volumes:
  lexical_pgdata:
```

`npm run db:up` uses `docker compose up -d --wait db`, so the dev server does
not race the database on a cold start. The Node server and Vite run on the
host, not in containers.

## Scripts

```json
{
  "dev": "concurrently -k -n server,web -c blue,green \"npm:dev:server\" \"npm:dev:web\"",
  "dev:server": "tsx watch server/index.ts",
  "dev:web": "vite",
  "db:up": "docker compose up -d --wait db",
  "db:down": "docker compose down",
  "db:reset": "docker compose down -v && npm run db:up",
  "typecheck": "tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.server.json",
  "build": "npm run typecheck && vite build",
  "start:server": "tsx server/index.ts"
}
```

`README.md` covers: prerequisites, `npm install`, `npm run db:up`, `npm run
dev`, URLs, how to open two tabs, and how to reset the database.

## Verification

1. `docker compose config` validates the compose file.
2. `npm run typecheck` and `npm run build` pass.
3. `npm run db:up` reaches a healthy Postgres.
4. `npm run dev` starts both processes without port conflicts.
5. `curl localhost:3000/api/health` returns `{ ok: true }`.
6. Create a document through the UI; confirm `GET /api/documents` returns it.
7. Open the document in two browser windows; text, cursors, and presence sync.
8. Create a second document; confirm the two documents do not share text or
   presence.
9. Restart the Node server; reload both windows; content is still present.
10. `docker compose down` then `npm run db:up`; content is still present.
11. Delete a document; it disappears from the list, open editors disconnect,
    and a direct WebSocket connection to its ID is rejected.
12. Inspect Postgres with `octet_length(state)` to confirm state is non-null
    after editing.

## Risks and limitations

- **No security.** Anyone who can reach the server and knows a document UUID
  can edit it. This is accepted for the sandbox; the auth seam is the upgrade
  path.
- **Single instance.** Documents live in the Node process; there is no Redis
  or multi-instance coordination.
- **Autosave window.** Hocuspocus debounces stores (1s, max 5s). A hard crash
  can lose the last few seconds of edits; graceful shutdown flushes pending
  stores.
- **Headless seed coupling.** Server-side seeding uses the same node set as the
  client. If a custom node is added later, it must be included in both places
  or server-generated state may fail to load.
- **Provider type mismatch.** The `@lexical/yjs` provider interface and
  `@hocuspocus/provider` types differ around nullable awareness; handle this
  with one documented adapter/cast, not scattered casts.
- **Client-local identity.** Names and colors are spoofable and are not used
  for access control.
- **Experimental Markdown API.** `@lexical/mdast` may change between Lexical
  releases; versions are pinned. `@lexical/markdown` is the fallback.
- **Positional block API.** Block import/export addresses top-level blocks by
  index, which can point at a different block if someone edits concurrently.
  Stable block IDs are a later migration.
- **Markdown is not a full backup.** Underline, colors, cell backgrounds, merged
  cells, and column widths do not survive a Markdown round trip; the Yjs state
  remains the source of truth.
- **Import is a replace, not a merge.** A whole-document import replaces current
  content. Concurrent edits during the import merge through Yjs and may be
  surprising; the API serializes imports but does not lock out editors.

## Decisions left to the builder

- Exact visual styling, spacing, and color palette.
- Guest-name generator wording and whether the name editor is inline or a
  small popover.
- Whether to add a “copy link” button in the document header.
- Whether to show a toast after create/rename/delete.
- Exact error copy for rejected WebSocket connections.
- Whether the list page shows a relative timestamp or an absolute one.
