# FlowDoc

A standalone collaboration server, a reusable React editor, and an MCP server
that lets agents read and edit documents alongside people.

FlowDoc now includes signed bucket/prefix access with per-document roles,
schema-2 templates with sections and named section roles, a requirements and
review workflow with audited soft-locked blocks, OpenBao-backed encryption at
rest, encrypted image assets, host-rendered anchors, image annotations,
read-only translation, versioned SQL migrations, S3-style document addresses,
and single-region multi-instance deployment (any instance hosts any room;
Redis fans out, Postgres owns locking, readiness/drain/fencing gate ingress).
The decisions behind the platform are recorded
as [ADRs](docs/adr/README.md); the original MVP narrative remains in
[`docs/DECISION_LOG.md`](docs/DECISION_LOG.md).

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

## Documentation

**New to FlowDoc? Start at the [documentation home](docs/README.md).** It maps
the guides from a clean checkout through templates, embedding, the API/MCP,
operations, and troubleshooting. Prefer one page? Open the generated
[single-file guide](docs/guide.html) (also ready to publish with GitHub Pages
from `/docs`).

| Guide | What it covers |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, configure, migrate, run, first document, first template publish, first embed |
| [Concepts and architecture](docs/concepts.md) | Packages, documents vs templates, schema 1/2, Yjs/Hocuspocus + Postgres, digests, roles, locks |
| [Editor guide](docs/editor.md) | Every React prop and every shipped writing feature |
| [Template reference](docs/templates.md) | Every manifest field, checks, workflow, locks, publishing, instantiation, annotated examples |
| [HTTP API and authentication](docs/http-api.md) | Endpoint map, dev/JWT auth, buckets, documents, comments, history, export/import, translation, assets |
| [MCP guide](docs/mcp.md) | Build/configure the stdio server and its tool categories |
| [Operations](docs/operations.md) | Environment variables, migrations, deployment, storage/encryption, backups, shutdown |
| [Troubleshooting](docs/troubleshooting.md) · [Glossary](docs/glossary.md) | Common failures and vocabulary |

Deep references: [API contract](docs/API.md) · [OpenAPI spec](docs/openapi.json) ·
Swagger at `/docs` · discovery at `/api` · generated
[MCP tool manifest](docs/mcp-tools.json) · [architecture decisions](docs/adr/README.md) ·
[security and encryption](docs/SECURITY.md) ·
[FlowDoc import/export runbook](docs/runbooks/flowdoc-import-export.md) ·
[platform roadmap](docs/PLATFORM.md) · [translation details](docs/TRANSLATION.md) ·
[template research](docs/research/2026-12-01-flowdoc-template-samples.yaml) ·
[embedding guide (HTML)](docs/embedding-guide.html).

The single-page guide is generated from the Markdown in `docs/`:
`npm run docs:html` rebuilds `docs/guide.html`, and `npm run docs:html:check`
verifies it is current in CI. The MCP manifest/docs are generated with
`npm run docs:mcp` (checked by `npm run docs:mcp:check`).

## What is in the box

| Package | Purpose |
| --- | --- |
| `packages/server` | Express REST API + Hocuspocus WebSocket server + Postgres persistence |
| `packages/react` | Reusable `<CollaborativeEditor>` (Lexical + Yjs + Hocuspocus) |
| `packages/template-authoring` | Reusable `<TemplateAuthoring>` React toolkit for authoring, validating, and publishing templates |
| `packages/mcp` | stdio MCP server for agents, backed by the HTTP API |
| `apps/web` | Vite sandbox app that consumes the React package |
| `apps/flowdoc-app` | Go OIDC/session/token BFF plus the real Vite/React app in `web/` |

Core choices:

- Lexical `0.54.0` extension API, `CollaborationPluginV2__EXPERIMENTAL`
- `BlockIdExtension` for stable block addressing (used by MCP)
- `MarkStateExtension` comments with a pluggable `CommentsAdapter`, plus a
  working Postgres-backed HTTP adapter
- Writer-first block gutter: `+` and drag on hover, one status chip for
  template instructions and open notes, inline guidance while writing
- Markdown shortcuts (`# `, `- `, `1. `, `> `), typed auto-linking, and an
  inline link editor instead of a browser prompt
- Table size picker with a bounded custom size, hover row/column insert,
  column resizing, header toggles, merge/unmerge, freeze panes, row striping,
  cell fill/alignment, and delete table
- Opt-in developer debug panel: tree JSON, selection, Yjs/provider health,
  and key-to-update latency (`debug` prop; sandbox `?debug=1`)
- `/` block commands and `@` body mentions, with a host-supplied people
  directory and host-defined commands
- Floating selection toolbar and inline comment composer, modeled on the
  Lexical playground
- Find and replace (`Cmd/Ctrl+F`, plus a topbar **Find** button) with
  case-insensitive search, CSS Custom Highlight matches, wrap-around
  navigation, and policy-aware replacement that never writes a locked block
  or read-only section
- Table action bar for adding/removing rows and columns
- Arabic/RTL-friendly text direction (`dir="auto"` + plaintext bidi)
- Side-by-side translation with cached block projections, Arabic RTL, and a
  host-injected `TranslationAdapter`
- Append-only history with actor attribution, Markdown preview, and restore
- Hocuspocus `4.9.0` + Yjs `13.6` for the real-time transport
- Single-region multi-instance: any instance hosts any room, Redis pub/sub
  fans out, Postgres advisory locks authorize writes, and `/api/ready` +
  `/ws/ready` gate new rooms while an instance is fenced or draining
- `@lexical/mdast` CommonMark + GFM for document/block import and export
- Buckets and keys: S3-style `bucket/key` addresses, prefix listing, and
  path-scoped JWTs enforced in REST and Hocuspocus
- Schema-2 templates authored as YAML: ordered sections, named-role section
  ACLs, per-block instructions and read-only blocks, a pinned workflow, and
  `table.initialRows` seeding
- Requirements projection with per-section status, audited block locks, and
  an acceptance snapshot that records workflow, digest, policy, and lock state
- Versioned SQL migrations with checksums, an advisory lock, and an optional
  `AUTO_MIGRATE` startup gate
- Postgres 16 in Docker; `documents` for Yjs snapshots and addresses,
  `document_versions` for history, `schema_migrations` for schema state

## Run the real app

The real app adds a Vite/React application and a Go BFF in front of the same
FlowDoc API and collaboration server. Dex provides OIDC identity; the BFF owns
the browser session and mints short-lived bucket-scoped tokens for `/api` and
document-scoped tokens for Hocuspocus.

Prerequisites are Node.js 22/npm 10, Go 1.27, Docker with Compose, the showcase
Postgres at `127.0.0.1:55432` (database `flowdoc_showcase`), and Redis at
`127.0.0.1:6379`. The app command checks Postgres and Redis but deliberately
does **not** start the Compose `db` or `redis` services. It starts the shared
Dex sidecar itself. Prepare the normal `.env` for settings such as the local
encryption key, then create the app overrides:

```bash
mise install                 # or install Node 22 yourself
cp .env.example .env         # set ENCRYPTION_DEV_KEY for local encryption
cp .env.app.example .env.app # local only; scripts auto-copy it if omitted
mise run app:dev
```

Without `mise`, use `npm run app:dev`. Startup checks dependencies, waits for
Dex discovery on `localhost:5556`, runs migrations, and starts the Node API,
Go BFF, and app Vite server. Development defaults to ports `3000`, `1234`,
`1235`, `8088`, and `5173`; the `APP_API_PORT`, `APP_COLLAB_PORT`,
`APP_WS_HEALTH_PORT`, `APP_BFF_PORT`, and `APP_WEB_PORT` environment variables
derive a different set when needed. Put those overrides in `.env.app` so
`mise run app:dev` picks them up without an inline environment:

```dotenv
# .env.app — optional, when the defaults are already in use
APP_API_PORT=3100
APP_COLLAB_PORT=1334
APP_WS_HEALTH_PORT=1335
APP_BFF_PORT=8188
APP_WEB_PORT=5273
```

The scripts refuse to take over another process. `app:e2e` defaults to the
isolated ports `3100`, `1334`, `1335`, `8188`, and `5273`, so an ordinary
development stack can remain running. A non-default web port must also be
registered as a Dex redirect URI (`http://localhost:<port>/bff/callback`);
the isolated `5273` callback is already in `docker/dex/config.yaml`.

Open the app URL (`http://localhost:5173` by default, or the `APP_WEB_PORT`
you configured), choose **Sign in with Dex**, and use either dev-only account:

- `demo@flowdoc.local` / `flowdoc-demo`
- `ada@flowdoc.local` / `flowdoc-ada`

Startup publishes the bundled Vendor policy template
(`templates/vendor-policy/1.0.0.yaml`) at deployment scope, so the Documents
page offers it under **New from template** — a sectioned vendor-policy document
ready to open and edit.

Both accounts get the same demo bucket and role. To hold two sessions at once,
use a separate browser profile or an incognito window for the second account;
two tabs in the same profile share the session cookie. The BFF listens on
`8088` by default and publishes its public signing key at
`http://localhost:8088/.well-known/jwks.json`. Ctrl+C stops the Node, BFF, and
Vite children; the shared Dex container remains running.

BFF sessions and in-flight logins are in memory. A BFF restart therefore
requires a fresh login; it is not a seamless session recovery. Keep
`BFF_SIGNING_KEY_FILE` persistent in normal development if outstanding tokens
should survive a restart.

The original unauthenticated-development sandbox is still available with
`npm run dev` (or the Compose-backed `mise run dev`) as described below. Run only
one of the two Vite apps at a time because both use port 5173.

## Quick start

```bash
npm install
cp .env.example .env
npm run up        # Postgres + Redis
npm run db:migrate
npm run dev
```

With `mise`, the same path is:

```bash
mise install
cp .env.example .env
mise run dev      # starts Postgres + Redis, then the API and sandbox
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
| WebSocket health | `1235` |
| Redis | `6379` |
| Postgres host port | `5434` |

Postgres uses `5434` on the host because `5433` is commonly occupied by another
local container. The container still listens on `5432`. Redis is required for
live collaboration and readiness; `npm run up` starts both dependency
containers.

## Scripts

```bash
npm run dev          # sandbox: server + Vite
npm run dev:server   # server only
npm run dev:web      # sandbox Vite only
npm run app:dev      # real app: Dex + server + Go BFF + Vite
npm run app:build    # build the embedded-SPA Go binary in .data/
npm run app:go:test  # test the Go BFF
npm run app:e2e     # managed Dex/login/refresh/restart/two-tab proof
npm run up           # Postgres + Redis, waits for healthy
npm run down         # stop dependency containers
npm run db:up        # alias for npm run up
npm run db:down      # alias for npm run down
npm run db:reset     # destroys the Postgres volume, then starts fresh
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
npm run smoke:flowdoc # two profiles, round-trip restore, tamper rejection
npm run smoke:mcp     # all 28 MCP tools over stdio
npm run smoke:translation # translation adapter round-trip
npm run e2e           # Playwright + real OpenBao + real SeaweedFS S3

npm run docs:html        # rebuild docs/guide.html from docs/
npm run docs:html:check  # verify the single-page guide is current
npm run docs:mcp         # regenerate the MCP manifest/docs
npm run docs:mcp:check   # verify the MCP docs are current
npm run mcp              # start the stdio MCP server

npm run templates:validate -- <manifest>
npm run templates:publish -- <manifest> --scope bucket --bucket <name>
npm run migrate:encryption # backfill document encryption
npm run db:migrate:ci      # migration check against a disposable DB

npm run test:multi         # 3-instance Compose e2e (cross-instance sync)
npm run test:chaos -- <mode> # kill-instance, drain, redis-blackhole,
                             # partition, redis-failover, postgres-failover
npm run test:load          # 500-client load/soak (LOAD_* env)
npm run test:tree-multi    # 3-instance tree SSE/replay/recovery proof
npm run test:ingress       # ingress rate-limit harness
npm run restore:s3         # S3 restore drill
npm run pack:react         # dry-run the React package tarball
npm run pack:template-authoring # dry-run the template-authoring tarball
node scripts/tree-security-release-checks.mjs # manifests, audit, and license gate
RELEASE_BASE_REF=origin/main node scripts/tree-security-release-checks.mjs # explicit release base
node --test scripts/tree-security-release-checks.test.mjs # offline gate self-checks
```

`test:multi`, `test:chaos`, and `test:load` manage their own Compose stacks.
The load harness accepts `LOAD_CLIENTS`, `LOAD_RAMP_SECONDS`,
`LOAD_STEADY_SECONDS`, `LOAD_SKIP_INSTANCES` (N-1), and `LOAD_BASE_URLS`
(staging); see the
[multi-instance operations runbook](docs/runbooks/multi-instance-operations.md).

The multi-instance proof stack sets `API_BIND_HOST=0.0.0.0`,
`COLLAB_BIND_HOST=0.0.0.0`, and the isolated-stack-only
`ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true`. Without those, dev auth makes each server
listen only on loopback *inside* its container, so Docker's published-port
proxy accepts a host connection and resets it even though `/api/ready` works
in-container. The two tree proofs
(`scripts/tree-collaboration-security-e2e.mjs` and
`scripts/tree-multi-instance-e2e.mjs`) publish their ports on `127.0.0.1` only,
and the base `docker-compose.multi.yml` also binds its host port mappings to
loopback. A remote/multi-host run must supply its own explicit port override
instead of loosening the checked-in stack. The containment override never
applies to production, which uses `AUTH_MODE=jwt` and binds `0.0.0.0` by
default.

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

The package is not on npm yet (`0.1.0` is prepared). See
[`packages/react/README.md`](packages/react/README.md) for the package contract
and [`docs/runbooks/release-packages.md`](docs/runbooks/release-packages.md) for
the publish and clean-app verification procedure.

```tsx
import {CollaborativeEditor} from 'flowdoc';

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
needs an explicit CSS entry, import `flowdoc/styles.css`.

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
} from 'flowdoc';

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
} from 'flowdoc';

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

The gutter is writer-first. Hover or focus a block to reveal two verbs: `+`
opens the block-type insert menu (paragraph, headings, quote, lists, table) and
`⠿` drags the block. One status chip sits in the right lane: `i` when the block
has template instructions, a count when it has open notes, and both when both.
Opening the chip shows the instructions, the open notes, and **Move up** /
**Move down** for keyboard reordering. While a block with instructions is
focused or empty, its guidance appears as a muted line under it.

Section label, approval progress, and lock state live in the section header,
not in the gutter. The gutter is a DOM overlay; controls are not stored in the
Yjs document. Disable it with `showBlockGutter={false}`.

![Block gutter with an open comment](docs/screenshots/block-gutter-comments.png)

### Section folding and outline

Template documents with sections show a chevron in each section header. It
folds the section body while keeping the header, required progress, and a
compact block count visible; folded content is inert and cannot be focused or
edited. When a section with the caret folds, the caret moves to the next
visible section, the previous one, or the root end. Fold state is view-only
React state for that editor instance: it is never written to the document,
Yjs, the server projection, or the acceptance digest, and a fresh load starts
unfolded.

When the `sections` policy is present, the top bar also offers **Outline**. It
lists sections in document order with their label, block count, and required
progress, highlights the section containing the selection, and toggles folds.
Selecting an entry scrolls the section into view and places the caret in its
first block; in read-only mode it focuses the section header instead. Escape
closes the panel, which stays usable at mobile widths by overlaying the editor
rather than rearranging the comments sidebar.

### Find and replace

`Cmd/Ctrl+F` opens a floating find bar while the editor has focus; the topbar
**Find** button opens it too. Search is case-insensitive by default with a
**Match case** toggle, shows `current of total`, and wraps with Enter,
Shift+Enter, or the arrow buttons. Every match is highlighted with the CSS
Custom Highlight API; hosts without it fall back to selecting the current
match. Highlights never insert nodes into the editor DOM.

Replace and **Replace all** stay in normal Lexical history, so `Cmd/Ctrl+Z`
undoes them. Replacements are plain text inside one text node: surrounding
text and formatting are preserved, and an empty search or replacement writes
nothing. Each match is re-validated before writing, so a collaborative change
between search and replace skips stale text rather than corrupting it.

The find plugin checks section policy itself. Matches in read-only sections
and locked blocks are still found and navigable, but are counted as skipped,
and **Replace** is disabled while the current match is ineligible. Read-only
editors keep find and navigation but hide the replacement controls.

### Debug panel

Hosts can pass `debug` to show a developer panel. The sandbox enables it with
`?debug=1`. The panel has four tabs: **overview** (status, sections, blocks,
locks, comments, awareness, Yjs state size, unsynced changes), **state** (the
editor JSON with copy), **selection** (anchor/focus keys, block id, section),
and **perf** (update count, dirty nodes, last key-to-update latency). It is
off by default, never contains access tokens or decrypted asset bytes, and is
not rendered for production readers.

### Commands and mentions

Typing `/` at the start of a line (or after a space) opens the command menu:
paragraph, headings, quote, lists, table, plus image and inline host anchor when
those adapters are configured. Hosts can append their own commands:

```tsx
<CollaborativeEditor
  commands={{
    items: [
      {
        id: 'date',
        label: 'Insert date',
        keywords: ['today'],
        run: ({insertText}) => insertText(new Date().toLocaleDateString()),
      },
    ],
  }}
  mentions={{
    search: (query) => people.filter((person) =>
      person.label.toLowerCase().includes(query.toLowerCase())),
  }}
  // …
/>
```

Typing `@` opens the people picker. The document stores only
`{id, label}`, an inline `mention` node; FlowDoc validates the id and label,
renders the stored label, and never calls a host backend. The host owns the
directory, the profile, click behavior (`onOpen` or a custom `render`), and any
notifications. Without a `mentions` prop, `@` stays plain text and existing
mentions still render their label.

Mentions live in the document body. Comment bodies stay plain text, so a host
that wants to notify reviewers from comments does so in its own comment UI.
Markdown export writes `@label`; importing Markdown yields ordinary text,
because an opaque identity must not be reconstructed from a label.

Both menus are keyboard-complete (arrows, Enter, Escape) and refuse to change
a block the caller cannot write. `/` commands share their block logic with the
toolbar, and both are DOM overlays that never enter the Yjs document.

### Selection toolbar and tables

Select text to get a floating toolbar with bold, italic, underline,
strikethrough, inline code, link, and comment actions. The toolbar flips below
the selection when there is no room above, so it never covers the main toolbar.
The link action opens an inline URL popover with Apply, Open, Remove, and
Escape-to-close; it never uses a browser prompt.

Typing a markdown prefix turns the block into a heading, quote, list, or
checklist, and a URL becomes a link once it is followed by a separator.
Auto-linking only touches the text being typed, so opening an existing
document never rewrites its links.

Click inside a table to reveal a floating action bar for adding a row below,
adding a column to the right, and deleting the active row or column. The
**Options** menu toggles header rows and columns, merges/unmerges cells,
freezes the first row or column, toggles row striping, sets cell alignment
and fill, and deletes the table. Hover a cell for a `+` beside the row and
above the column to insert there; drag a cell’s right edge to resize its
column (widths are stored in `colWidths` and survive collaboration/export).

The `/` menu and the block menu ask for the table size: a 1–6 × 1–6 quick
grid plus bounded custom inputs (up to 50 rows × 12 columns). The toolbar’s
table button inserts a 3×3 table in one click. Nested tables are not
supported.

### History and who changed what

Every change is attributed to the actor behind it and coalesced into a
version after a short quiet period. The sandbox's **History** button lists
versions, shows a block-level summary (`added 1 block, edited 2 blocks`),
previews the version as Markdown, and restores it. Restoring appends a new
history entry, so the previous content is never lost.

History uses the same actor identity as editing:

- In the default `AUTH_MODE=jwt`, the host backend mints a short-lived JWT
  scoped to a bucket, a folder prefix, a role, and optionally one document.
  The server verifies the signature, issuer, audience, expiry, and role, and
  takes the actor id, name, and colour from the verified claims — `X-Actor-*`
  headers are ignored, and a token for one document cannot open another.
- In `AUTH_MODE=dev` (local sandbox only; refused in production) identity is
  self-asserted: the sandbox mints a short-lived dev token from a self-chosen
  name and role via `POST /api/dev/token`, MCP sends `COLLAB_ACTOR_ID`,
  `COLLAB_ACTOR_NAME`, and `COLLAB_ACTOR_COLOR` as `X-Actor-*` headers, and
  requests without a token fall back to the built-in dev user.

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
        "COLLAB_API_TOKEN": "",
        "COLLAB_BUCKET": "default"
      }
    }
  }
}
```

All 28 tools:

- `list_buckets` — the buckets this token can see
- `list_documents` — bucket-aware listing with `prefix`, `delimiter`,
  `maxKeys`, and `continuationToken` paging, grouping deeper keys into
  `commonPrefixes` for S3-style browsing
- `create_document`, `get_document`, `rename_document`
- `read_document`, `replace_document`
- `list_blocks`, `read_block`, `insert_blocks`, `replace_block`, `delete_block`
- `list_translations`, `get_translation`, `translate_document`
- `list_templates`, `get_template`, `create_document_from_template`
- `get_requirements`, `approve_block`, `submit_document`, `accept_document`,
  `return_document`, `reopen_document`, `set_comment_blocking`,
  `set_block_lock`
- `export_flowdoc`, `import_flowdoc`

Bucket-scoped tools default to `COLLAB_BUCKET`; when it is unset they use the
only visible bucket, or require an explicit `bucket` argument if several are
visible.

Agents should prefer block-level edits. Block ids are stable through edits and
moves; array positions are not. Translations are cached read-only projections;
`translate_document` refreshes only changed blocks. `get_translation` reports a
missing snapshot without raising an error. Review tools mirror the HTTP routes
with their own capabilities: `get_requirements` returns sections, per-section
capabilities, lock state, and the digests that `approve_block`, `submit_document`,
`accept_document`, and `return_document` require, while `set_block_lock` unlocks
or re-locks a protected template block under the section edit/override policy.
The server rejects stale digests and author self-approval. The MCP server talks
only to the HTTP API, never to Postgres or the Yjs room directly.

## Finite lifecycle and privacy

Every tree lifecycle class has a finite retention window. Defaults (and maxima) are detached content 90 (365) days, activity 365 (3650), logs 30 (90), metrics 90 (365), backups 35 (90), and support bundles 7 (30). Configure the corresponding `TREE_*_RETENTION_DAYS` values in `.env`. A legal hold has a bounded scope, authority, reason, and `reviewAfter` within 90 days; releasing it resumes the original deadline rather than restarting the clock.

**Destructive retention is dry-run by default, including when invoked without `--dry-run`.** It writes only candidates/receipts unless both `TREE_RETENTION_PURGE_ENABLED=true` and `TREE_RETENTION_SIGNOFF` match the schedule ID `tree-v1:<content>:<activity>:<logs>:<metrics>:<backups>:<support>` (default `tree-v1:90:365:30:90:35:7`). Missing or mismatched approval records a dry-run readiness signal and performs no deletes. Legal holds always override both flags.

```sh
npm run db:migrate
./node_modules/.bin/tsx scripts/tree-retention-worker.ts --dry-run
# Only after written approval sets both flags:
./node_modules/.bin/tsx scripts/tree-retention-worker.ts --execute
```

Migration 0017 adds a hash-chained insert-only security ledger. Grants, migration, policy/ACL changes, retention, holds, and erasure append ID/hash-only records; ordinary authoring remains in the transactional activity store. Production configures `FLOWDOC_RUNTIME_DATABASE_URL` for the API and `FLOWDOC_RETENTION_DATABASE_URL` for controlled approval/worker operations; migration-table grants are provisioned by 0017 and LOGIN membership by `scripts/provision-tree-role-membership.sql`. Readiness rejects an administrator/shared-role API pool, and the worker verifies its retention-only role. Development fallback to `DATABASE_URL` logs an explicit warning. `/api/ready` includes the verified ledger head and `retentionControl` mode. Owner erasure requests (`POST /api/privacy/erasures`) require independent administrator approval (`POST /api/privacy/erasures/:erasureId/approve`). Holds are service-only (`POST /api/privacy/holds`, `DELETE /api/privacy/holds/:holdId`). Receipt responses include only receipt and ledger-head hashes, never target locators, text, host configuration, signatures, or tokens. The pinned template remains the only ACL source: there are no per-tree or per-site overrides.

Production requires a stable canonical base64url 32-byte `TREE_PRIVACY_HMAC_KEY`. Dev auth is loopback-only by bind and socket peer checks; production never exposes the dev-token route or fallback. Dev minting is limited to 16 KiB and 10 tokens/minute/peer. Shared write/comment/search/Replace-All limits use expiring Redis HMAC keys per principal/document.

`GET /api/documents/:id/search` enforces the declared budgets: a normalized 512-byte query, a 2 MiB scan, a 1 MiB projected JSON result, and a cooperative two-second deadline that yields between scan chunks. Over-budget query/scan and a lone oversized match return closed `SearchQueryTooLarge`/`SearchScanTooLarge`/`SearchResultTooLarge` errors (413); a deadline overrun returns `SearchTimeout` (503). The response keeps its `{matches}` shape and 100-match cap; a result that would exceed 1 MiB is truncated at the last whole match rather than returning a misleading partial block.

## API

The full contract is in [`docs/API.md`](docs/API.md); the OpenAPI document is
served at `/openapi.json`, Swagger UI at `/docs`, and `GET /api` returns a
discovery document. The short version:

- Auth is on by default. In `AUTH_MODE=jwt` the server verifies a host-minted
  token (JWKS URL or public key file) whose claims scope it to one `bucket`,
  one folder-boundary `prefix`, an optional single `doc`, and a role —
  `viewer`, `commenter`, `editor`, `reviewer`, or `owner`. `AUTH_MODE=dev` is the local
  sandbox: `POST /api/dev/token` mints the same shape of token, and tokenless
  requests fall back to the dev user.
- Errors are deliberate: `401` for missing or invalid credentials,
  `403 AccessDenied` for explicit out-of-scope or over-capability requests,
  `404 NoSuchKey` for out-of-scope document ids so scopes cannot be
  enumerated, and `409` for address conflicts (`KeyAlreadyExists`,
  `BucketNotEmpty`).
- Buckets: `GET/POST /api/buckets`, `GET/DELETE /api/buckets/:bucket`, and
  `GET/POST /api/buckets/:bucket/documents` (plus `lookup?key=…`) with
  S3-style `prefix`, `delimiter`, `max-keys`, `continuation-token`, and `sort`
  parameters.
- Documents: CRUD, whole-document Markdown, blocks, history, comments,
  assets, and translations under `/api/documents/:id/…`; the flat
  `/api/documents` collection routes remain as deprecated single-bucket
  aliases.
- Templates: `GET /api/templates` and `GET /api/templates/:id/:version`;
  create with `POST /api/documents` and a `templateId`/`templateVersion`.
- Review: `GET /api/documents/:id/requirements`,
  `POST /api/documents/:id/blocks/:blockId/approval`,
  `POST /api/documents/:id/blocks/:blockId/lock`, and
  `POST /api/documents/:id/{submit,accept,return,reopen}`.
- Host roles: a signed token may carry `templateRoles`, mapping a template id
  to named role keys. The base token role is a floor; named grants only add
  section capabilities. To scope an editor to one section, mint a lower base
  role plus the named role — never a high base role plus a section role.
- `POST /api/documents/:id/move` requires `owner` on the source and a token
  covering both source and destination; crossing buckets additionally
  requires `AUTH_SERVICE_TOKEN`, which also administers buckets but is never
  a document-content or Hocuspocus credential.
- Health and readiness: `GET /api/health` (liveness), `GET /api/ready`
  (Postgres, migrations, Redis heartbeat, and drain state), and the
  Hocuspocus `GET /ws/ready` probe. A fenced or draining instance reports
  not-ready and refuses new rooms; existing collaboration sockets are closed
  with `1013` when Postgres or the Redis transport is lost.

### Backups and templates

Use `GET /api/documents/:id/export?profile=archive` for a backup that preserves
Lexical state, block ids, images, and comments (`includeHistory=true` adds
history), or `profile=content` for a template with comment marks and threads
removed. Restore with multipart
`POST /api/buckets/:bucket/documents/import`; v1 creates a new document id and
preserves block ids. Archives are plaintext ZIPs, so store them with the same
care as the source document. See the [API details](docs/API.md#flowdoc-export-and-import)
and [operator runbook](docs/runbooks/flowdoc-import-export.md). The local
round-trip/tamper check is `AUTH_MODE=dev COLLAB_API_URL=http://127.0.0.1:3000
npm run smoke:flowdoc`.

## Persistence model

The schema is versioned SQL files in [`migrations/`](migrations), applied in
filename order under a Postgres advisory lock and recorded in
`schema_migrations` with SHA-256 checksums
([ADR 0019](docs/adr/0019-versioned-migrations.md)). `AUTO_MIGRATE` applies
pending migrations before the server listens (default on outside production);
production deploys run `npm run db:migrate` first, and startup fails fast on a
stale schema. Current tables:

- `buckets` — security namespaces behind `bucket/key` addresses
- `documents` — title, current `bucket`/`key` address, and the
  envelope-encrypted Yjs snapshot
- `document_keys` — one wrapped DEK per document, shared by its history rows
- `document_versions` — append-only history with actor attribution and a full
  encrypted Yjs snapshot per version
- `document_assets` / `document_asset_variants` — image metadata and encrypted
  renditions; the object store only holds ciphertext
- `comment_threads` / `comment_replies` — comment bodies, text and image
  anchors, authors, and replies
- `document_translations` — cached block-keyed translation snapshots
- `document_moves` — audit log for address changes
- `templates` — immutable published template versions with their canonical
  manifest, hash, schema version, and scope
- `document_sections` — the section order, labels, instructions, and lock
  override roles pinned per document
- `document_blocks` — per-block template key, section, ordinal, read-only seed,
  and the latest locked state
- `document_block_signoffs` — block approvals with the expected digest
- `document_block_lock_events` — append-only unlock/re-lock audit
- `document_status_events` — submit/accept/return/reopen events with workflow,
  transition, guard, and decision context
- `comment_blocking_events` — who marked a comment blocking or cleared it
- `flowdoc_imports` / `flowdoc_transfers` — import and cross-bucket move jobs
- `flowdoc_concurrency_leases` — per-document single-writer leases

The multi-instance migration adds `documents.state_vector`,
`state_revision`, and `history_seq`, plus `document_versions.version_seq`,
`state_sha256`, and `instance_id`. Versions are ordered by
`(document_id, version_seq)`, and `(document_id, state_sha256)` is unique so
a coalesced remote state is recorded at most once. Every snapshot, history,
and agent write serializes on a Postgres advisory lock; Redis only carries
fan-out and never authorizes a write.

A plain document is seeded server-side with one empty paragraph. A document
created from a template is seeded from its pinned manifest instead: sections,
blocks, initial text, and table rows. Hocuspocus stores the encoded Yjs state
on a 1s debounce (5s max). The store path only
runs `UPDATE`, so a late save cannot resurrect a deleted document. Graceful
shutdown flushes pending stores.

## Docker

Default dev uses Postgres and Redis. To run the built server in Compose as
well:

```bash
docker compose --profile full up --build
```

This starts Postgres, Redis, and the server. The web app still runs with
`npm run dev:web` so it keeps hot reload. The runtime image is a production
image (`NODE_ENV=production`), so the `server` service needs the production JWT,
OpenBao, and S3 settings; use `npm run dev` for the local-capability path. The
runtime image includes `migrations/`; run
`docker compose exec server node packages/server/dist/migrate-cli.js up`
before a production rollout, or set `AUTO_MIGRATE=true` on the server service.

Multi-instance and high-availability stacks live in
[`docker-compose.multi.yml`](docker-compose.multi.yml) (three API instances,
Redis, Postgres, and HAProxy) and [`docker-compose.ha.yml`](docker-compose.ha.yml)
(Patroni/etcd plus Redis Sentinel). `bash deploy/validate.sh` renders and
lints the VM/Nomad artifacts. See the
[multi-instance operations](docs/runbooks/multi-instance-operations.md) and
[disaster recovery](docs/runbooks/disaster-recovery.md) runbooks.

## Verification performed

- `npm run typecheck` — all four workspaces pass
- `npm run build` — server, React package, MCP package, Vite app pass
- `npm test` with `TEST_DATABASE_URL` — 2,262 server, 221 React, 37 MCP, and
  174 web tests (2,694 total across 187 files), all passing with no skips;
  template blueprint release evidence is recorded in
  [`docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`](docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md)
- `npm run smoke:collab` — real-time sync, persistence, unknown-room rejection
- `npm run smoke:flowdoc` — real PNG + host-anchor setup, archive/content
  exports, new-id archive and comment-free content imports, byte-identical image
  restore, preserved block ids, and checksum-tamper rejection without a created
  destination; finally cleanup passed against API 3199 and disposable Postgres
- `npm run smoke:mcp` — all 28 tools over stdio: list buckets and
  bucket-scoped documents, create/insert/read/replace/delete by block ID,
  translate/list/get translations
- `npm run e2e` — two users, bidirectional sync, presence, Markdown export and
  import, reload persistence, table insertion, table action bar, block-id
  exposure, comment create/reply/resolve, comment highlights and active-thread
  linking, inline comment composer and cancel/re-entry, floating selection
  toolbar, block type and gutter insert menus, gutter comment count, gutter
  insert + drag handle, history list/preview, comments reloaded from the
  server, side-by-side translation, the Arabic RTL translation pane, and
  find/replace with wrap-around navigation, replace one, replace all, undo,
  and locked-block skipping —
  plus two-bucket isolation, out-of-scope document ids and subresources
  returning `404`, duplicate keys returning `409`, cross-bucket moves
  rejected for scoped tokens and audited in `document_moves`, and Hocuspocus
  rejecting a wrong-bucket token
- History API smoke test — Alice creates, Bob edits, the version list attributes
  the change to Bob, preview returns Markdown, and restore appends a new version
  and reverts the document
- `npm run test:multi` — three-instance Compose e2e: cross-instance sync and
  awareness fan-out, reconnect + persistence, peer sync, lifecycle eviction,
  and history coalescing/ordering; all checks passed
- `npm run test:load` — 500/500 clients, 0 connection errors, 57,340 edits,
  propagation p95 4 ms / p99 6 ms (cross-instance p95 4 ms), API p95 13 ms /
  p99 19 ms, memory growth max 20 MiB
- `npm run test:chaos -- partition` — 12/12; the healed minority serves the
  complete majority state (markers 1–4) with no dual-primary divergence
- `npm run test:chaos -- postgres-failover` — 3/3 with Patroni
  `synchronous_mode: true`: synchronous standby, writes fail closed, `1013`
  fence, promotion, RPO 0 by primary key, and distinct history state
  fingerprints
- `bash deploy/validate.sh` — the production image, Nomad jobs, and Compose
  artifacts render and validate
- The 2-hour local soak completed with 500/500 clients but did **not** pass
  the SLO gate: a host-wide `1013` fence event closed 484 sockets (all
  clients reconnected). The Linux staging rerun is tracked in Open TODOs;
  cross-DC remains a staging proof. Full evidence:
  [`docs/superpowers/reviews/2026-12-06-multi-instance-proof.md`](docs/superpowers/reviews/2026-12-06-multi-instance-proof.md).

## Current limitations

- Deployment is now single-region **multi-instance**: any instance may host
  any document — live rooms are shared through Redis pub/sub fan-out with no
  affinity routing, and Postgres advisory locks are the write authority for
  snapshots, history, and agent writes, with readiness/drain and failure
  fencing shipped
  ([design](docs/superpowers/specs/2026-12-06-multi-instance-deployment-design.md),
  [operations runbook](docs/runbooks/multi-instance-operations.md);
  [ADR 0020](docs/adr/0020-single-region-document-affinity.md) is retained as
  the fallback model). Remaining limits: the first cutover was stop-the-world
  (mixed v1/v2 windows are refused), multi-region active-active is out of
  scope, and the initial three-VM phase is capacity-degraded for a full DC
  failure until each DC is sized for the whole load. The 2-hour soak and the
  cross-DC proof remain staging gates (see Open TODOs).
- Comments are not live-synced through Yjs; the panel refreshes on mount, after
  mutations, and on an optional poll interval. Thread bodies live in the
  injected adapter/store.
- History stores a full Yjs snapshot per coalesced version. It is simple and
  restorable, but needs retention/compaction before very long-lived documents.
- The gutter reorders blocks within their section and across sections the
  caller may write; it does not reorder sections themselves. Table editing
  supports add/delete, merge/unmerge, freeze, fill/alignment, and column
  resizing, but not sorting or dragging columns to reorder them.
- The inline comment composer is anchored at selection time; it does not follow
  the text if the page scrolls while it is open.
- RTL support covers text direction and logical text alignment. The gutter and
  some editor chrome still use a visually LTR layout.
- Translation targets are read-only projections. Live mode refreshes on source
  edits, but editing the target language requires the Phase 3 conflict policy.
- Self-asserted identity exists only in `AUTH_MODE=dev`; JWT mode takes the
  actor and role from verified claims.
- Access tokens are verified when a collaboration connection is established,
  not continuously. A live socket can outlast the JWT, while REST calls start
  returning `401` at `exp`. In-place refresh is implemented: pass a
  `refreshAccessToken` callback and the editor mints a fresh JWT and sends it
  over the live connection when the server rejects the token, keeping unsynced
  edits and avoiding a resync. A changed `accessToken` is also sent over the
  live connection rather than recreating the provider. The reported status is
  `connecting`, `connected`, `disconnected`, or `unauthorized`.
- Block locks are audited soft controls, not a confidentiality boundary. Yjs
  is client-authoritative and every reader receives the whole document; the
  server enforces lock state on content routes, and unlocks are append-only
  audit events.
- Mentions are body-only and identity is host-owned. The server stores the
  opaque id and label but has no people directory, profile service, or
  notification delivery. Mention search runs in the host app.
- Markdown is lossy for underline, colors, merged cells, and column widths.
- Yjs 14 is deliberately deferred until a supported backend and a stable
  document layout exist; the platform stays on Yjs 13.6, `@lexical/yjs`, and
  Hocuspocus 4.9.0
  ([ADR 0022](docs/adr/0022-defer-yjs-14-migration.md)).
- One deterministic initial block id is shared across new documents; block ids
  are unique within a document, not globally.

## Open TODOs

Release/distribution follow-ups that are tracked but not yet closed:

- [x] **Resolve the `@sesamecare-oss/redlock` license finding.** The installed
      package `@sesamecare-oss/redlock@1.4.0` declares `UNLICENSED` in
      `package.json`, but its published tarball ships `LICENSE.md` containing
      the MIT license (Copyright © 2015 Mike Marcacci). The checker now reads
      conventional shipped license files when the package.json field is missing
      or `UNLICENSED`, reports the metadata mismatch as a non-blocking warning,
      and requires the attribution in `THIRD_PARTY_NOTICES.md`. The blocked
      package rule was removed; no dependency replacement is needed. See
      `scripts/security-license-allowlist.json` `metadataCorrections`.
- [ ] Enforce the planned 2,000-match and 2 MiB search bounds before claiming
      that release gate. The saturation probes returned 1,048,576 matches for
      a 2 MiB repeated-character input and accepted a 2 MiB + 1 scan without
      rejection. The exact-size query stayed within two seconds, but neither
      hard cap held. See the template blueprint security evidence linked above.
- [ ] Obtain legal confirmation for the two installed optional `@img/sharp`
      packages covered by the scoped `LGPL-3.0-or-later` exception in
      `scripts/security-license-allowlist.json`. The gate now blocks
      `legal-pending`; the current entry is an explicit `accepted-risk` decision
      by the product owner on 2026-12-09, remains visible in every
      release-check run, and requires this legal follow-up.
- [ ] Keep `lockTimeout: 0`; there is no current need for Redis distributed
      locking, and enabling it should go through an architecture review.
- [ ] Re-run the 2-hour soak on Linux staging. The local Docker Desktop run
      completed with 500/500 clients but tripped 484 host-wide `1013` fence
      closes, so the SLO gate did not pass on that environment.
- [ ] Run the cross-DC proof on staging before any multi-DC production
      rollout.
