> **Superseded:** This document describes the earlier single-package, index-based sandbox plan. The shipped MVP uses the extension API, block IDs, a reusable React package, and an MCP server. See `docs/DECISION_LOG.md` for the final decisions.

# Lexical + Hocuspocus + Postgres Sandbox Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the multi-document collaborative editing sandbox described in the design, with a reusable Lexical React editor, Hocuspocus real-time sync, and Postgres persistence.

**Architecture:** One npm package. Vite serves the React app on `:5173`; one Node process runs Express on `:3000` and Hocuspocus on `:1234`; Postgres runs in Docker Compose on host port `5433`. Documents are rows in `documents`; each row's `state` is a Yjs update. The browser connects to a Hocuspocus room named by the document UUID.

**Tech Stack:** React 19, TypeScript, Vite 8, Lexical 0.54.0, Hocuspocus 4.9.0, Yjs 13, Express 5, pg, Postgres 16, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-12-04-lexical-hocuspocus-postgres-sandbox-design.md`

## Global Constraints

- Node.js `>=22`; local Node is 26.
- Keep every Lexical package on `0.54.0`; keep every Hocuspocus package on `4.9.0`.
- No authentication or authorization in this plan. `server/auth.ts` is the only seam.
- Postgres host port `5433`; API `3000`; Hocuspocus `1234`; Vite `5173`.
- The Yjs model is the source of truth. Postgres stores snapshots.
- Document ids are server-generated UUIDs and are also Hocuspocus room names.
- Hocuspocus store callbacks only run `UPDATE`; they must never insert a row.
- The editor component must not fetch the document list or own routing.
- Use the legacy `LexicalComposer` + `CollaborationPlugin` path. Do not migrate to the extension composer in this plan.

## Review Focus

- Two tabs opening a brand-new document at the same time must not create two initial paragraphs.
- A deleted document must not be recreated by a late autosave or a new WebSocket connection.
- A second document must not share text or presence with the first.
- The editor must survive a route change without leaking sockets or reusing the previous Yjs doc.
- Persistence must survive a server restart and a Postgres restart, not just a page refresh.

---

### Task 1: Scaffold the package and toolchain

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`, `index.html`, `.gitignore`, `.env.example`, `README.md`
- Create: `src/main.tsx`, `src/App.tsx`, `src/styles.css`, `server/index.ts`

**Interfaces:**
- Produces: `npm run dev`, `npm run dev:server`, `npm run dev:web`, `npm run typecheck`, `npm run build`, `npm run db:up`, `npm run db:down`, `npm run db:reset`.

- [ ] **Step 1: Initialize a git repo if the directory is not one**

Run: `git init`

- [ ] **Step 2: Create `package.json` with the full dependency set**

Use these ranges (all Lexical packages exact `0.54.0`, all Hocuspocus exact `4.9.0`):

```json
{
  "name": "lexical-hocuspocus-sandbox",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "concurrently -k -n server,web -c blue,green \"npm:dev:server\" \"npm:dev:web\"",
    "dev:server": "tsx watch server/index.ts",
    "dev:web": "vite",
    "db:up": "docker compose up -d --wait db",
    "db:down": "docker compose down",
    "db:reset": "docker compose down -v && npm run db:up",
    "typecheck": "tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.server.json",
    "build": "npm run typecheck && vite build",
    "start:server": "tsx server/index.ts",
    "test": "vitest run"
  }
}
```

Dependencies: `@hocuspocus/extension-database@4.9.0`, `@hocuspocus/provider@4.9.0`, `@hocuspocus/server@4.9.0`, `@lexical/headless@0.54.0`, `@lexical/history@0.54.0`, `@lexical/link@0.54.0`, `@lexical/list@0.54.0`, `@lexical/react@0.54.0`, `@lexical/rich-text@0.54.0`, `@lexical/selection@0.54.0`, `@lexical/table@0.54.0`, `@lexical/utils@0.54.0`, `@lexical/yjs@0.54.0`, `cors`, `dotenv`, `express@5`, `lexical@0.54.0`, `pg`, `react@19`, `react-dom@19`, `react-router-dom@7`, `y-protocols`, `yjs@13`.

Dev dependencies: `@types/cors`, `@types/express`, `@types/node`, `@types/pg`, `@types/react`, `@types/react-dom`, `@vitejs/plugin-react`, `concurrently`, `tsx`, `typescript`, `vite`, `vitest`.

- [ ] **Step 3: Create the TypeScript and Vite configuration**

`tsconfig.json` targets ES2022, uses `moduleResolution: "bundler"`, `jsx: "react-jsx"`, `strict: true`, and includes `src`, `vite.config.ts`, and `server` only for shared types where appropriate. `tsconfig.server.json` targets ES2022 with `module: "NodeNext"`, `moduleResolution: "NodeNext"`, includes `server/**/*.ts`, and sets `types: ["node"]`.

`vite.config.ts` uses `@vitejs/plugin-react` and proxies `/api` to `http://localhost:3000`.

- [ ] **Step 4: Create placeholder app and server entry points**

`src/main.tsx` mounts `<App />` into `#root`. `src/App.tsx` renders a placeholder heading. `server/index.ts` starts nothing yet but exports a `main()` guarded by `import.meta.url === pathToFileURL(process.argv[1]).href`.

- [ ] **Step 5: Install and verify**

Run: `npm install`
Run: `npm run typecheck`
Run: `npm run build`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json tsconfig.json tsconfig.server.json vite.config.ts index.html .gitignore .env.example README.md src server
git commit -m "chore: scaffold lexical hocuspocus sandbox"
```

---

### Task 2: Postgres Compose, database module, and health endpoint

**Files:**
- Create: `docker-compose.yml`, `server/env.ts`, `server/db.ts`, `server/api.ts`
- Modify: `server/index.ts`, `.env.example`, `README.md`

**Interfaces:**
- Produces: `env` object with `DATABASE_URL`, `API_PORT`, `COLLAB_PORT`; `pool: Pool`; `initSchema(): Promise<void>`; `documentExists(documentId: string): Promise<boolean>`; `createApi(hocuspocus: Hocuspocus): Express`.

- [ ] **Step 1: Create `docker-compose.yml`**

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

- [ ] **Step 2: Create `server/env.ts`**

Read `.env` with `dotenv/config`. Export `env` with defaults:

```ts
DATABASE_URL=postgres://lexical:lexical@localhost:5433/lexical
API_PORT=3000
COLLAB_PORT=1234
```

Throw a clear error if `DATABASE_URL` is missing.

- [ ] **Step 3: Create `server/db.ts` with the schema**

Create the `documents` table and index exactly as specified in the design. `initSchema()` runs both statements. `pool` uses `new Pool({connectionString: env.DATABASE_URL, max: 10})`.

- [ ] **Step 4: Create the health route and server bootstrap**

`server/api.ts` exports `createApi()` with `GET /api/health` returning `{ok: true}` after `SELECT 1`. `server/index.ts` awaits `initSchema()`, listens on `env.API_PORT`, and logs the URL.

- [ ] **Step 5: Verify**

Run: `docker compose config`
Run: `npm run db:up`
Run: `npm run dev:server`
Run: `curl -s localhost:3000/api/health`
Expected: `{"ok":true}`.

- [ ] **Step 6: Commit**

```bash
git add docker-compose.yml server .env.example README.md
git commit -m "feat: add postgres compose and health endpoint"
```

---

### Task 3: Server-side initial Yjs state

**Files:**
- Create: `server/seed.ts`, `server/seed.test.ts`

**Interfaces:**
- Produces: `createInitialState(): Uint8Array` — a Yjs update containing one empty paragraph.
- Produces: `readInitialStateAsJSON(state: Uint8Array): SerializedEditorState` for tests and later Markdown work.

- [ ] **Step 1: Write the failing seed test**

```ts
import {describe, expect, it} from 'vitest';
import {createInitialState, readInitialStateAsJSON} from './seed';

describe('createInitialState', () => {
  it('contains exactly one empty paragraph', () => {
    const json = readInitialStateAsJSON(createInitialState());
    expect(json.root.children).toHaveLength(1);
    expect(json.root.children[0].type).toBe('paragraph');
    expect(json.root.children[0].children).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run it and watch it fail**

Run: `npx vitest run server/seed.test.ts`
Expected: failure because `server/seed.ts` does not exist.

- [ ] **Step 3: Implement `server/seed.ts`**

Use `createHeadlessEditor` with `HeadingNode`, `QuoteNode`, `ListNode`, `ListItemNode`, `LinkNode`, `TableNode`, `TableRowNode`, `TableCellNode`. Create a `Y.Doc`, a no-op provider, and `createBinding`; register the update listener and Yjs observer from Lexical's collaboration FAQ. In `editor.update`, append `$createParagraphNode()` if the root is empty. Return `Y.encodeStateAsUpdate(binding.doc)`.

`readInitialStateAsJSON` applies the update to a fresh `Y.Doc`, creates the same headless editor/binding, and returns `editor.read('latest', () => editor.getEditorState().toJSON())`.

- [ ] **Step 4: Run the test**

Run: `npx vitest run server/seed.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/seed.ts server/seed.test.ts
git commit -m "feat: seed new documents with an empty paragraph"
```

---

### Task 4: Document CRUD API

**Files:**
- Modify: `server/db.ts`, `server/api.ts`
- Create: `server/types.ts`

**Interfaces:**
- Produces: `DocumentSummary = {id, title, createdAt, updatedAt}`.
- Produces: `listDocuments()`, `getDocument(id)`, `createDocumentRecord(id, title, state)`, `renameDocument(id, title)`, `deleteDocumentRecord(id)`, `getDocumentState(id)`, `updateDocumentState(id, state)`.

- [ ] **Step 1: Add the document queries**

`listDocuments` selects metadata ordered by `updated_at DESC`. `getDocument` selects one. `createDocumentRecord` inserts `id`, `title`, `state`, and returns the row metadata. `renameDocument` updates the title and returns metadata. `deleteDocumentRecord` deletes by id and returns a boolean. `getDocumentState` returns `Buffer | null`. `updateDocumentState` runs `UPDATE documents SET state = $2, updated_at = now() WHERE id = $1`.

- [ ] **Step 2: Add the routes**

Implement `GET /api/documents`, `POST /api/documents`, `GET /api/documents/:id`, `PATCH /api/documents/:id`, `DELETE /api/documents/:id` with the validation rules from the design. `POST` calls `createInitialState()` and inserts the row. `DELETE` calls `hocuspocus.closeConnections(id)` if a Hocuspocus instance was passed, then deletes the row.

Use `cors()` and `express.json({limit: '1mb'})`.

- [ ] **Step 3: Verify with curl**

```bash
curl -s -X POST localhost:3000/api/documents -H 'content-type: application/json' -d '{"title":"First"}'
curl -s localhost:3000/api/documents
curl -s -X PATCH localhost:3000/api/documents/<id> -H 'content-type: application/json' -d '{"title":"Renamed"}'
curl -s -X DELETE localhost:3000/api/documents/<id> -o /dev/null -w '%{http_code}\n'
```

Expected: `201`, a list containing the document, `200` with the new title, and `204`.

- [ ] **Step 4: Verify the stored state**

Run: `docker compose exec db psql -U lexical -d lexical -c "select id, title, octet_length(state) from documents;"`

Expected: `state` is non-null and non-zero.

- [ ] **Step 5: Commit**

```bash
git add server
git commit -m "feat: add document CRUD API"
```

---

### Task 5: Hocuspocus server, persistence extension, and auth seam

**Files:**
- Create: `server/auth.ts`, `server/collab.ts`, `scripts/check-collab.ts`
- Modify: `server/index.ts`

**Interfaces:**
- Produces: `getDevUser(): {id: 'dev-user'; name: 'Dev User'}`.
- Produces: `assertDocumentExists(documentId: string): Promise<void>`.
- Produces: `startCollaborationServer(): Promise<{server: Server; hocuspocus: Hocuspocus}>`.
- Consumes: `getDocumentState`, `updateDocumentState`, `documentExists` from Task 4.

- [ ] **Step 1: Write the auth seam**

`server/auth.ts` contains `getDevUser()` and `assertDocumentExists()`. The latter throws `new Error('Document not found')` when the query returns false. Add a comment pointing to this file as the future token/permission replacement point.

- [ ] **Step 2: Create the Hocuspocus server**

`server/collab.ts`:

```ts
const server = new Server({
  port: env.COLLAB_PORT,
  quiet: true,
  debounce: 1000,
  maxDebounce: 5000,
  async onAuthenticate({documentName}) {
    await assertDocumentExists(documentName);
    return {user: getDevUser()};
  },
  extensions: [
    new Database({
      fetch: ({documentName}) => getDocumentState(documentName),
      store: ({documentName, state}) => updateDocumentState(documentName, state),
    }),
  ],
});
```

`startCollaborationServer()` calls `server.listen(env.COLLAB_PORT)` and returns `{server, hocuspocus}`.

- [ ] **Step 3: Wire startup and shutdown**

`server/index.ts` starts the collaboration server first, then Express with the `hocuspocus` instance. On `SIGINT`/`SIGTERM`: close the HTTP server, `await collab.server.destroy()`, `await pool.end()`, then exit.

- [ ] **Step 4: Add a connection check script**

`scripts/check-collab.ts` accepts a document id argument, creates a `HocuspocusProvider` with `name: id` and `url: ws://localhost:1234`, waits for `synced` or `authenticationFailed`, prints the result, then destroys the provider. Use Node's global `WebSocket`.

- [ ] **Step 5: Verify**

Create a document via the API, run `npx tsx scripts/check-collab.ts <id>`; expected: `synced`.
Run it with a random UUID; expected: authentication failure.

- [ ] **Step 6: Commit**

```bash
git add server scripts
git commit -m "feat: add hocuspocus server and postgres persistence"
```

---

### Task 6: Frontend shell, API client, and document list

**Files:**
- Create: `src/api.ts`, `src/pages/DocumentsPage.tsx`, `src/pages/DocumentPage.tsx`
- Modify: `src/App.tsx`, `src/styles.css`

**Interfaces:**
- Produces: `DocumentSummary`, `listDocuments()`, `createDocument(title?)`, `getDocument(id)`, `renameDocument(id, title)`, `deleteDocument(id)`.
- Produces routes `/` and `/doc/:id`.

- [ ] **Step 1: Implement the typed API client**

Use `fetch('/api/...')`. Throw an `ApiError` with `status` and message on non-2xx responses. Dates are returned as strings.

- [ ] **Step 2: Implement the document list**

Render a title, a “New document” button, an empty state, and rows with title, relative updated time, rename, and delete. Create navigates to `/doc/:id`. Delete asks for confirmation and refreshes the list. Rename uses a small inline input.

- [ ] **Step 3: Add the routes**

`src/App.tsx` uses `BrowserRouter`, `Routes`, and `Route`. `/doc/:id` renders `DocumentPage`, which fetches metadata and shows “Document not found” on 404. Until the editor exists, render a placeholder with the title and a back link.

- [ ] **Step 4: Verify**

Run: `npm run dev`.
Open `http://localhost:5173`. Create, rename, and delete a document. Refresh and confirm the list persists.

- [ ] **Step 5: Commit**

```bash
git add src
git commit -m "feat: add document list and routing"
```

---

### Task 7: Collaborative provider and base Lexical editor

**Files:**
- Create: `src/editor/useCollaborativeProvider.ts`, `src/editor/CollaborativeEditor.tsx`, `src/editor/EditorTheme.ts`, `src/editor/editor.css`, `src/editor/index.ts`
- Modify: `src/pages/DocumentPage.tsx`, `src/styles.css`

**Interfaces:**
- Produces: `CollaborativeEditor({documentId, userName, userColor, collabUrl?})`.
- Produces: `useCollaborativeProvider(documentId, yjsDocMap, collabUrl)` returning `{provider, status}`.

- [ ] **Step 1: Implement the provider hook**

Create the `Y.Doc` from `yjsDocMap` if missing. Create `new Awareness(doc)` and `new HocuspocusProvider({url, name: documentId, document: doc, awareness})`. Track `status` from the provider's `status` event. Destroy the provider and awareness in the effect cleanup. Cast the provider to Lexical's `Provider` at the boundary and comment why (`awareness` is non-null here).

- [ ] **Step 2: Implement the editor component**

Render `LexicalCollaboration` around `LexicalComposer`. Use `editorState: null`, namespace `lexical-sandbox`, the rich-text theme, and these nodes: `HeadingNode`, `QuoteNode`, `ListNode`, `ListItemNode`, `LinkNode`, `TableNode`, `TableRowNode`, `TableCellNode`.

Inside the composer render:

```tsx
<RichTextPlugin
  contentEditable={<ContentEditable className="editor-input" />}
  placeholder={<div className="editor-placeholder">Start writing…</div>}
  ErrorBoundary={LexicalErrorBoundary}
/>
<HistoryPlugin />
<ListPlugin />
<LinkPlugin />
<CollaborationPlugin
  id={documentId}
  providerFactory={providerFactory}
  shouldBootstrap={false}
  username={userName}
  cursorColor={userColor}
  cursorsContainerRef={cursorsRef}
/>
```

`providerFactory` must be memoized and return the provider from Task 7.1. The plugin calls `connect()`, so let the provider's default auto-connect behavior stand.

- [ ] **Step 3: Add the editor styles**

Max-width editor, comfortable line height, heading/list/link/table styles, placeholder positioning, and an overlay for remote cursors. Keep the editor background white and the page neutral.

- [ ] **Step 4: Render it from `DocumentPage`**

Use `key={documentId}` on `<CollaborativeEditor />` so a route change remounts the binding. Generate a guest name/color once and store it in `localStorage` under `lexical-sandbox:user`.

- [ ] **Step 5: Verify**

Open the same document in two browser windows. Type in one; the text appears in the other. Refresh both; text remains. Check the server logs and browser console for provider or binding warnings.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "feat: add collaborative lexical editor"
```

---

### Task 8: Rich text toolbar

**Files:**
- Create: `src/editor/Toolbar.tsx`
- Modify: `src/editor/CollaborativeEditor.tsx`, `src/editor/editor.css`

**Interfaces:**
- Produces: `Toolbar()` — uses `useLexicalComposerContext`, no props.

- [ ] **Step 1: Implement toolbar state tracking**

Register an update listener. Read `$getSelection()` and compute active formats plus block type (paragraph, h1–h3, quote, bulleted/numbered list). Also track `CAN_UNDO_COMMAND` / `CAN_REDO_COMMAND` via command listeners.

- [ ] **Step 2: Implement the buttons**

Buttons dispatch `FORMAT_TEXT_COMMAND` for bold/italic/underline/strikethrough/code, `UNDO_COMMAND`, `REDO_COMMAND`, `TOGGLE_LINK_COMMAND` (prompt for URL; `null` removes), and block commands using `$setBlocksType` with `$createParagraphNode`, `$createHeadingNode`, `$createQuoteNode`, or `INSERT_UNORDERED_LIST_COMMAND` / `INSERT_ORDERED_LIST_COMMAND`.

- [ ] **Step 3: Style the toolbar**

Sticky or top-aligned, separated groups, active state, disabled undo/redo, keyboard-focusable buttons with `aria-pressed`.

- [ ] **Step 4: Verify**

Apply each format and block type; confirm the toolbar reflects the selection. Undo/redo works and is disabled at the ends of history. Create a link and remove it.

- [ ] **Step 5: Commit**

```bash
git add src/editor
git commit -m "feat: add rich text toolbar"
```

---

### Task 9: Presence bar, connection badge, and user identity

**Files:**
- Create: `src/editor/PresenceBar.tsx`, `src/editor/ConnectionBadge.tsx`, `src/editor/useLocalUser.ts`
- Modify: `src/editor/CollaborativeEditor.tsx`, `src/pages/DocumentPage.tsx`, `src/editor/editor.css`

**Interfaces:**
- Produces: `useLocalUser(): {name, color, setName}`.
- Produces: `PresenceBar({provider})` and `ConnectionBadge({status})`.

- [ ] **Step 1: Implement local user storage**

Read/write `{name, color}` from `localStorage`. Default name `Guest <4 digits>` and pick a color deterministically from a 6-color palette. `setName` trims and caps at 40 characters.

- [ ] **Step 2: Implement the presence bar**

Subscribe to `provider.awareness` `change` and `update`. Map `getStates()` to `{clientId, name, color, focusing}`, deduplicate by client ID, and render colored initials with names in `title` attributes. Include the local user.

- [ ] **Step 3: Implement the connection badge**

Map `connecting`, `connected`, `disconnected` to a dot and label. Use `aria-live="polite"`.

- [ ] **Step 4: Wire into the document header**

Show the document title, back link, connection badge, presence bar, and a small name editor. The editor receives `userName` and `userColor`.

- [ ] **Step 5: Verify**

Open two windows with different names. Both names appear; cursor colors differ. Stop the server and confirm the badge becomes disconnected, then restart and confirm it reconnects.

- [ ] **Step 6: Commit**

```bash
git add src
git commit -m "feat: add presence and connection status"
```

---

### Task 10: README, full verification, and handoff

**Files:**
- Modify: `README.md`, `.env.example`

- [ ] **Step 1: Write the README**

Cover prerequisites, install, `npm run db:up`, `npm run dev`, ports, how to open two windows, how to reset the database, how to inspect documents with `psql`, and the current limitations (no auth, single server, debounced saves).

- [ ] **Step 2: Run the full verification matrix**

```bash
docker compose config
npm run typecheck
npm run build
npm run db:up
npm run dev
```

Then verify: health endpoint, create/list/rename/delete, two tabs syncing text/cursors/presence, two documents isolated, server restart persistence, `docker compose down` + `db:up` persistence, delete closes connections, and `state` is non-null in Postgres.

- [ ] **Step 3: Commit**

```bash
git add README.md .env.example
git commit -m "docs: document sandbox setup and limitations"
```
