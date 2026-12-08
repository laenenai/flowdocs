# FlowDoc Showcase App — Domain Data, Templates, and Parity

## Intent

`apps/flowdoc-app` proved the production auth chain end to end: Dex → Go BFF
→ Node API/Hocuspocus, with short-lived Ed25519 FlowDoc tokens and a real
session. It currently opens a flat document and little else.

The goal is for this app to become the showcase in its own right, so that the
`apps/web` sandbox can eventually be deleted:

- It shows the whole FlowDoc surface the sandbox shows today — templates,
  sectioned documents, trees, requirements, comment/review state — in the
  app's own React pages and components.
- It owns a domain of its own (tasks and events) in its own Postgres
  database, proving the host-data half of the architecture: documents store
  references, the host owns the objects, authorization, and rendering.
- Documents reference those objects through host anchors, inline and as
  blocks, with a working status toggle and backlinks.

The sandbox remains the kitchen sink during the transition, and it keeps
running on `AUTH_MODE=dev`. Nothing in this design rewrites the Node API,
Hocuspocus, Lexical, or Yjs, and Dex stays a sidecar.

## What exists today

- **BFF** (`apps/flowdoc-app`): config, Ed25519 issuer/JWKS, in-memory
  sessions, OIDC login/callback, `GET /bff/collab-token?documentId=`, an
  authenticated `/api` proxy, embedded SPA, `/bff/config`, `/bff/session`,
  `/bff/logout`. It owns no database and no domain data.
- **SPA** (`apps/flowdoc-app/web`): login, document list, create document,
  one flat `CollaborativeEditor` with proactive token refresh. No templates,
  no tree probe, no requirements, no anchors, no nav beyond the brand.
- **Engine**: trees (`/api/documents/:id/tree`), requirements
  (`/api/documents/:id/requirements`), templates (`/api/templates`,
  `/api/templates/:id/versions/:version`,
  `POST /api/buckets/:bucket/documents` with `templateId`/`templateVersion`),
  tree history/move/restore, comments, assets, translations, import/export —
  all already implemented and verified in the sandbox.
- **A schema-2 template with sections creates one document whose content is
  wrapped in root-level `SectionNode`s**
  (`packages/server/src/templates/instantiate.ts`, `buildTemplateState`),
  plus `document_sections`/`document_blocks` rows. The app currently posts
  `{title}` only, which is why no multi-section document can appear. That
  sectioned document is the "multi-section document" the sandbox shows on
  `/doc/:id` — sections are editor content, not separate documents.
- **Trees are a separate, seed-only feature.** `createTree`
  (`packages/server/src/tree/tree-db.ts`) is called only by tests and
  `scripts/tree-local-seed.mjs`; there is no route that creates a tree
  container. Their section content documents are untemplated, and
  `GET /api/documents/:id/requirements` returns an empty projection for
  them. The sandbox's `TreePage` shows an outline, one editor per section,
  and history; it has no requirements panel.
- **Host anchors** (`packages/react/src/anchors`): the document stores
  `{anchorType, ref, label, display}` and nothing else. `display: 'block'`
  renders a host component as a top-level block; `inline` renders inside
  text. The host owns resolution, loading, authorization, and fallbacks.
- **Sandbox glue worth porting (not importing)**: tree probe
  (`DocumentRoute`), requirements polling (`useRequirements`), section/block
  policy mapping, `RequirementsPanel`, tree outline and per-section editors,
  template gallery/create form, anchor picker, demo anchor renderer.

## Goals

1. The app lists, creates, and opens documents from published templates,
   including sectioned schema-2 templates.
2. A sectioned document renders its section chrome, block instructions, and
   the requirements projection (status/completeness/actions), with the
   section policy map applied to editing.
3. The app owns a Postgres database `flowdoc_app` with `tasks`, `events`,
   and an anchor-reference index. The BFF is the only writer.
4. Tasks and events have real pages (list, create, edit, complete) and are
   referenceable from any document through inline and block anchors.
5. An anchor card resolves live host data, can toggle a task's status in
   place, links to its task/event, and degrades safely when the object is
   gone.
6. A task/event shows which documents reference it (“seen in”), from the
   index, labelled as best-effort.
7. `mise run app:dev` and `mise run app:e2e` keep working with no manual
   steps beyond the existing prerequisites, and the e2e proves the new
   surfaces.

## Non-goals

- True custom Lexical nodes or new template block types. Deferred until a
  concrete need appears (see Approaches).
- Tree-container creation and tree requirements. No creation route exists;
  trees are seed-only today. The app gets tree *viewing/editing* parity only
  as a phase-3 item, demoed with the existing seed script. Sectioned
  documents (the template path) are the phase-1 target.
- Per-user authorization/ACLs for app data. Both demo Dex users share the
  demo bucket; this stays a demo authorizer.
- A production multi-tenant identity/role system, SSO, or user management.
- Rewriting or forking Lexical/Yjs/Hocuspocus.
- Proxying the collaboration WebSocket through the BFF.
- Making the sandbox use `flowdoc_app` or the new app's pages.
- Reworking the Node API's schema or migrations.

## Anti-goals

- A second, divergent editor implementation in the app.
- App pages that bypass the BFF and call `/api` or Postgres directly.
- Documents that store task/event fields (title, status, dates) rather than
  an opaque ref.
- Unlabelled data that looks authoritative when it is a best-effort index.
- Hidden coupling: deleting `apps/web` must not remove anything the app
  imports.

## Constraints

- Node API, Hocuspocus, Lexical, Yjs stay as they are; the app talks to them
  through the BFF proxy and the existing `flowdoc` React package.
- `AUTH_MODE=jwt` for the app stack, `AUTH_MODE=dev` for the sandbox.
- The BFF owns browser sessions and mints all FlowDoc tokens; the SPA never
  holds a long-lived token and never sets `Authorization`.
- App data is scoped to the demo bucket from configuration; document access
  remains the engine's decision.
- Go 1.27, Node 22, Postgres 16 already running at `127.0.0.1:55432` for this
  worktree (`.env.app`), Redis at 6379.
- The app's UI is its own CSS, extending `apps/flowdoc-app/web/src/styles.css`.
  No new component library.
- Every app request is same-origin; CORS stays irrelevant.

## Approaches

### A. Host anchors only (chosen)

Documents store an opaque ref; the app resolves it through the BFF and
renders its own chip/card. Insertion uses the editor's existing
`INSERT_ANCHOR_COMMAND` and host `create` flow.

- **Gets**: live host data in documents, inline and block rendering,
  in-place mutations that never rewrite the Yjs document, no changes to the
  editor or server.
- **Misses**: anchors are not template blocks (a template cannot require
  one), no bespoke keyboard/export behavior, and block cards are not part of
  the outline/requirements model.
- **Why chosen**: it demonstrates the actual architectural claim — host owns
  data and auth, document holds a pointer — with the smallest, safest change,
  and `display: 'block'` already renders a host component as a block.

### B. Anchors now, a generic host-block node later

Add one versioned, serializable “host block” node to `flowdoc`, registered
by the host with a slash command, renderer, and outline participation. Tasks
and events become instances of it.

- **Gets**: real block semantics, future custom blocks for any host object.
- **Costs**: node schema/versioning, clipboard and export handling, changes
  in the shared package inherited by the sandbox.
- **Trigger to revisit**: a template must require a task/event reference, an
  exported document must carry structured task data, or the card needs
  editor-native selection/keyboard behavior.

### C. Template block types and requirements checks

Extend `TemplateBlockType` with `task`/`event`, plus validation, checks,
projection, and export.

- **Gets**: “this section must reference a task” as a real requirement.
- **Costs**: touches template authoring, server validation, requirements
  projections, the editor, and import/export; freezes the schema early.
- **Not chosen now.** Revisit only when the requirement itself is the point.

### D. React surface ownership

Considered: (a) own pages/components in the app, copying sandbox behavior;
(b) extract shared pages into a package; (c) mount the sandbox's pages
directly.

**Chosen: (a).** The app must be readable as a standalone integration
example, and the sandbox must be deletable. Shared code stays limited to the
`flowdoc` editor package and protocol types; small pure helpers may be
copied with tests, not imported across apps.

### E. Where the app database lives

Considered: (a) a separate `flowdoc_app` database owned by the BFF;
(b) a separate schema inside the engine database; (c) the Node API owning
the domain tables.

**Chosen: (a).** It draws the boundary the showcase is about: the BFF and
its data are independent of the document engine. No foreign keys cross
databases; refs are opaque text UUIDs.

## Architecture

```text
Browser (React SPA)
  │  HttpOnly session cookie, same-origin
  ▼
Go BFF ──────────────► Dex (OIDC sidecar)
  │  sessions (Postgres or memory)
  │  FlowDoc tokens + JWKS
  │
  ├──► flowdoc_app (Postgres)  tasks, events, anchor refs, sessions
  │
  ├──► Node API (REST proxy, bearer token injected)
  └──► Node Hocuspocus (direct WS, document-scoped token)

Node API ─────────────► engine Postgres (documents, trees, templates, …)
```

| Component | Responsibility |
| --- | --- |
| `flowdoc-app/web` | Own pages: documents, templates, sectioned document, tasks, events, anchors; tree page in phase 3. Shares only `flowdoc`. |
| Go BFF | Session, tokens, proxy, **app data API**, app migrations, anchor resolution/index. |
| `flowdoc_app` DB | Tasks, events, anchor references, sessions. No document content. |
| Node API/Hocuspocus | Documents, trees, templates, requirements, comments, history. Unchanged. |
| `flowdoc` package | Editor engine; anchors and section policies as they exist today. |

## Phases

The work is one project in three phases. Each phase ends with its own plan,
verification, and a usable app; `apps/web` is only deleted after Phase 3.

### Phase 1 — Templates and sectioned documents

Fix the visible gap first; it needs no new database and reuses verified
backend routes. The template path produces one sectioned document, so this
phase does not touch trees.

Scope:

1. **API client additions**: `listTemplates`, `getTemplate`,
   `createDocumentFromTemplate` (`POST /api/buckets/:bucket/documents`),
   `getDocumentAccess`, `getRequirements`; shared localized-text and
   template-summary helpers.
2. **Documents page**: a “New from template” path with a gallery/picker
   (label, required/optional counts, section count when schema 2, instructions
   preview) and a title/locale form, alongside the blank-document form.
   Creating from a template navigates to `/doc/<id>`. Failures degrade to the
   blank-document path; an empty gallery explains how to publish a template.
3. **Document page**: fetch the requirements projection once the page can
   mint API access, map `sections` and `blocks` into the editor's
   `SectionPolicyMap`/`BlockPolicyMap`, render a requirements panel (status,
   completeness, per-block state, actions, lock/readonly summaries), and poll
   while visible. Untemplated documents behave exactly as today.
4. **Role gating**: read `getDocumentAccess` and pass the resulting edit
   permission as the editor's read-only flag; the server stays the enforcer.
5. **Stack bootstrap**: publish the bundled vendor-policy template
   (`templates/vendor-policy/1.0.0.yaml`) into the dev database if absent, so
   the gallery is not empty out of the box. Idempotent; a publish failure is
   reported but does not block the stack.
6. **E2E**: extend the existing browser proof with: sign in → new from
   template → the document page shows the section chrome and requirements
   panel → edit two sections in two tabs → reload → both persist and the
   requirements summary reflects content. The existing four token/session
   proofs stay.

Acceptance:

- A sectioned document created from the template is visible in the app,
  shows its sections and requirements, and is editable within its policies.
- A flat document still opens and edits as before.
- An empty template gallery is explained, not broken.
- `mise run app:dev` needs no new manual step; `mise run app:e2e` proves it.

### Phase 2 — App-owned domain data and anchors

Scope:

1. **BFF database layer**: `pgxpool`, `APP_DATABASE_URL`, embedded SQL
   migrations with checksums and an advisory lock, `APP_AUTO_MIGRATE`,
   a small `Store` per aggregate.
2. **Schema**: `tasks`, `events`, `document_anchor_refs`, `sessions`
   (sessions task is isolatable; see below).
3. **App API**: task/event CRUD, anchor search, ref-index sync, backlinks.
   Handlers authorize from the session and the demo bucket.
4. **SPA**: nav (Documents, Templates, Tasks, Events), tasks page, events
   page, create/edit forms, optimistic status toggle, error/empty states.
5. **Anchors**: host config with `allowedTypes: ['task','event']`; picker
   dialog with search across both; `AnchorCard` shared by inline and block;
   live resolution; fallback for deleted objects; “Open in Tasks/Events”;
   in-place status toggle (hidden when read-only).
6. **Reference index**: the document page provides a ref observer around the
   editor; each rendered anchor card registers its `{type, ref}` and posts
   the complete observed set for the page's document after quiet changes.
   Task/event detail shows a “seen in” list.
7. **Sessions in Postgres** (last task, isolatable): a `sessions` table and
   store implementation behind the existing interface, selected by
   `APP_SESSION_STORE`. The dev stack uses `postgres`; `app:e2e` pins
   `memory` so the existing restart/re-login proof keeps its meaning. The
   Postgres store is covered by Go integration tests against a real database.
8. **E2E**: create a task → insert a block anchor in a document → card shows
   live title → toggle done in the document → tasks page and a second tab
   agree → task detail lists the document.
9. **Docs**: README/operations/env example, anchor semantics, the index's
   best-effort nature, session persistence, `flowdoc_app` bootstrap.

Acceptance:

- `flowdoc_app` is created and migrated automatically by the app stack.
- Tasks/events are usable without documents, and a document shows live task
  data that updates from either side.
- A deleted task renders a safe fallback, and its ref can be removed from the
  document.
- Backlinks are labelled as an index; nothing claims completeness.

### Phase 3 — Sunset parity

Bring the remaining sandbox surfaces into the app, one adapter at a time,
until `apps/web` can be deleted:

- Comments (threads, replies, blocking), assets (upload/render), mentions
  (people directory from the demo users), history drawer, translations,
  import/export (FlowDoc/markdown), debug panel (`?debug=1`).
- Tree page parity: the `/doc/:id` tree probe, `/tree/:id`, the outline, one
  editor per section sharing a single socket, and the seed-script demo path.
  Tree creation remains out of scope because no route exists; the app matches
  what the sandbox can do.
- Tree history and restore, if the showcase needs them before deletion.
- Delete `apps/web`, remove dev-token setup paths from docs, and update the
  README to a single app story.

Each surface gets its own plan task and acceptance test; no phase-3 work
starts before phases 1–2 pass.

## Data model (`flowdoc_app`)

```sql
CREATE TABLE tasks (
  id          uuid PRIMARY KEY,
  bucket      text NOT NULL,
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  notes       text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  assignee    text,
  due_on      date,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX tasks_bucket_updated_idx ON tasks (bucket, updated_at DESC);

CREATE TABLE events (
  id          uuid PRIMARY KEY,
  bucket      text NOT NULL,
  title       text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  notes       text NOT NULL DEFAULT '',
  location    text,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at >= starts_at)
);

CREATE INDEX events_bucket_starts_idx ON events (bucket, starts_at);

-- Best-effort index of host anchors observed in open documents.
CREATE TABLE document_anchor_refs (
  document_id   text NOT NULL,
  bucket        text NOT NULL,
  anchor_type   text NOT NULL,
  ref           text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, anchor_type, ref)
);

CREATE INDEX document_anchor_refs_target_idx
  ON document_anchor_refs (bucket, anchor_type, ref);
```

Notes:

- `document_id` and `ref` are opaque text, not foreign keys; the engine's
  documents live in another database and the app must tolerate their
  deletion.
- The index stores one row per `(document, type, ref)`: the same task may
  appear inline and as a block, and backlinks count the document once.
  Display style is not part of the index.
- Ref sync is replace-set per document: upsert observed rows, delete that
  document's rows not observed, update `last_seen_at`.
- The index's document scope is the page's document: the document id for a
  flat or sectioned document, and — when tree parity lands — the tree
  container id, aggregated by the tree page across its section editors.
- Sessions (if implemented):

```sql
CREATE TABLE sessions (
  id         text PRIMARY KEY,
  identity   jsonb NOT NULL,
  dex        jsonb NOT NULL,
  api_token  text,
  api_expiry timestamptz,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE INDEX sessions_expires_idx ON sessions (expires_at);
```

Session rows are deleted lazily on read or by a periodic sweep; no token
values are logged.

## BFF API

All routes require a live session cookie and are same-origin. Errors are
JSON `{error: string, code?: string}` with the status that names the
failure; no token, SQL, or upstream body appears.

```text
GET    /bff/app/tasks?status=open|done|all&q=&limit=&cursor=
POST   /bff/app/tasks                    {title, notes?, status?, assignee?, dueOn?}
GET    /bff/app/tasks/{id}
PATCH  /bff/app/tasks/{id}               partial; status toggle uses this
DELETE /bff/app/tasks/{id}

GET    /bff/app/events?scope=upcoming|past|all&q=&limit=&cursor=
POST   /bff/app/events                   {title, startsAt, endsAt?, location?, notes?}
GET    /bff/app/events/{id}
PATCH  /bff/app/events/{id}
DELETE /bff/app/events/{id}

GET    /bff/app/anchors/search?type=task|event&q=&limit=   picker results
GET    /bff/app/anchors/resolve?type=task|event&ref={uuid}
POST   /bff/app/anchors/refs             {documentId, anchors:[{type, ref}]}
GET    /bff/app/anchors/backlinks?type=task|event&ref={uuid}
```

Contract details:

- List responses return `{items, nextCursor}`; cursor is opaque
  (`updated_at,id` or `starts_at,id`).
- `resolve` is the renderer's single read: returns the same summary shape
  the card renders, 404 when absent, 403 when the ref is outside the bucket.
- `refs` validates `documentId` as a UUID-shaped string, caps the array (for
  example 200), accepts only `task`/`event`, validates refs as UUIDs, and
  verifies the referenced objects exist before indexing. Unknown refs are
  skipped, not stored.
- `backlinks` returns `{documents:[{id, title, lastSeenAt}]}`; document
  titles are fetched from the engine API with the session token, and
  unavailable ones are omitted or shown as “document unavailable”.
- Deletes are hard deletes; anchors become “no longer available”.
- Concurrency: last-write-wins in the demo; `updated_at` is returned so the
  UI can show staleness. No ETag requirement in v1.

Authorization: the demo authorizer's bucket (`FLOWDOC_DEMO_BUCKET`) scopes
all rows; `created_by` is the session identity ID. Any authenticated demo
user may read/write app data in that bucket (both Dex users share it, as
they already share the document role).

## Anchor integration

Payload (stored in Yjs; unchanged from today):

```json
{"anchorType":"task","ref":"<task uuid>","label":"Review vendor budget","display":"block"}
```

- `label` is a snapshot of the title at insertion, used only as a fallback
  and as the editor's plain-text rendering.
- `allowedTypes` is `['task','event']`; refs are UUIDs; display is
  `inline` or `block`.
- The picker is host UI: a portal dialog with a search box, a Tasks/Events
  toggle, recent items, and a “Create task…” shortcut. It returns the
  payload; the editor stores it.
- The renderer is one component used for both displays:

| State | Inline | Block |
| --- | --- | --- |
| Loading | stored label, muted | skeleton card |
| Found | status glyph + live title + short date | title, status, due/start, assignee, toggle, “Open in …” |
| Missing | stored label + “no longer available” | fallback card with the label and a remove action |
| Error | stored label + retry | fallback card + retry |

- Status toggle posts `PATCH /bff/app/tasks/{id}` optimistically, reverts on
  failure, and announces the result. It is hidden when `readOnly`.
- Reading a card is not a document edit; a card in a locked section stays
  interactive because the mutation is app data, not document content. The
  app's own authorization is the gate.
- Cards never link to `/api`; all reads go through `/bff/app/...`.

## Reference index and backlinks

- The rendered anchor card reports itself, not the editor: the document page
  provides a ref observer around the editor, each `AnchorCard` registers its
  `{type, ref}` on mount and unregisters on unmount, and the page
  posts the complete observed set after ~800 ms of quiet changes. This keeps
  the shared `flowdoc` package unchanged, indexes exactly the anchors the app
  can resolve, and covers inline and block anchors alike.
- The BFF replaces the document's rows in one transaction (upsert observed,
  delete unobserved).
- Tasks/events details show “Seen in” with document titles and last-seen
  times, plus the caveat that it reflects documents opened by this app.
- Deleting the document or the object may leave stale rows; resolving drops
  unknown refs, and the next sync corrects the set. A periodic cleanup is a
  follow-up, not phase-2 scope.

## Configuration and operations

New BFF configuration (introduced in Phase 2; Phase 1 needs none of it):

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_DATABASE_URL` | none (required from Phase 2) | `flowdoc_app` connection string. |
| `APP_AUTO_MIGRATE` | `true` in dev | Run embedded migrations at startup. |
| `APP_DB_MAX_CONNS` | `4` | Pool size for the single-instance showcase. |
| `APP_SESSION_STORE` | `memory` | The dev stack sets `postgres`; e2e pins `memory`. |

- `app-stack` ensures the database exists (Phase 2 onward): try
  `APP_DATABASE_URL`; on “database does not exist”, connect to the
  maintenance database on the same server and `CREATE DATABASE`. Then the
  BFF migrates.
- `app:e2e` uses a disposable `flowdoc_app_e2e` database, created at start
  and dropped at teardown, so runs never inherit dev rows, and pins
  `APP_SESSION_STORE=memory` for the restart/re-login proof.
- `.env.app.example` documents all of the above;
  `.env.app` stays local and gitignored.
- Migrations are forward-only SQL embedded in the binary. A checksum
  mismatch fails startup with the offending version; an advisory lock
  serializes concurrent starts.
- From Phase 2, an unset `APP_DATABASE_URL` makes the BFF fail fast with a
  message naming the variable. There is no document-only fallback.

## Testing

- **Go**: table-driven handler tests with fakes for store/session/clock,
  migration tests for checksum/lock behavior (skip without a test database),
  store tests against the local Postgres when `APP_TEST_DATABASE_URL` is set.
  Real signed tokens in the session tests, as today.
- **SPA**: Vitest + Testing Library for the tasks/events pages, picker,
  anchor card states (loading/found/missing/error), ref-sync payload, and
  requirements mapping. Tree section planning is a phase-3 test.
- **E2E**: extend `mise run app:e2e` with phase-1 and phase-2 proofs. The
  existing login, two-tab sync, in-place refresh, and key-rotation proofs
  remain, with memory sessions as today.
- No test asserts on log text; no secrets in fixtures.

## Rollout and backwards compatibility

- The app stack starts using `flowdoc_app` at Phase 2; the sandbox is
  untouched and still runs on its own stack/DB.
- Phase 1 adds only SPA routes, client calls, and a template publish step; a
  failure to reach templates degrades to the blank-document path, and Phase 1
  needs no database.
- Phase 2's BFF database is additive; `AUTH_MODE=dev` paths never touch it.
- Deleting `apps/web` is a phase-3, end-of-project action.

## Risks

- **Index trust**: backlinks are incomplete by construction. Mitigation:
  label them “seen in”, show last-seen times, and resolve refs live.
- **Spoofed refs**: a document can carry any `anchorType`/`ref`. Mitigation:
  allowed types, UUID validation, existence checks, bucket scoping, and
  renderer fallbacks.
- **Deleted objects**: anchors must never crash the editor; the error
  boundary already falls back to the stored label.
- **Two sources of truth for titles**: stored label vs live title. The
  renderer always shows live data; the label is a fallback only.
- **Section/block policy drift**: the app maps the projection itself; a
  server shape change must update both apps until the sandbox is gone.
  Mitigation: shared protocol types in the app, contract tests.
- **Tree expectations**: trees have no creation route and no requirements
  projection. The design matches the sandbox rather than inventing product
  behavior; tree parity is phase 3 and explicitly seed-demoed.
- **DB bootstrap**: creating a database needs privileges; the showcase
  Postgres user has them. Production deployments would provision it
  out-of-band.
- **Plan size**: phases are sequenced; each plan is independently shippable,
  and phase 3 starts only after the first two are proven.

## What's left to the builder

- Exact component boundaries and file names within `apps/flowdoc-app/web`.
- The tasks/events form layout and calendar-vs-list choice (list grouped by
  date is acceptable; a month grid is optional).
- Cursor encoding and page sizes.
- Whether the sessions task ships inside the Phase 2 plan or is split into
  its own small plan.
- Whether phase 3 includes tree move/restore before deleting the sandbox.
- The precise e2e selectors and fixtures.
- Copy for empty/error states.

## Calls made in this design

- Phase order: templates and sectioned documents first (the visible gap),
  then domain data and anchors, then parity. Rationale: phase 1 needs no new
  database and makes the app look like the product; phase 2's anchors land
  inside real sectioned documents.
- Trees are not part of the multi-section fix: the template flow creates one
  sectioned document, and trees are seed-only with no creation route. Tree
  parity is deferred to phase 3.
- The app copies sandbox behavior into its own components rather than
  importing or extracting shared pages.
- Anchors-first, with the host-block node (approach B) explicitly deferred
  until a trigger appears.
- Separate `flowdoc_app` database; documents stay in the engine database.
- A best-effort reference index with honest labelling, not a server-side
  document scan.
- `APP_DATABASE_URL` is required for the app stack; no document-only fallback.
