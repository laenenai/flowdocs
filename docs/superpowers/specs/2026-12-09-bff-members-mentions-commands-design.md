# BFF-Owned Members, Mentions, and Slash Commands

**Status:** design for approval
**Date:** 2026-12-09
**Related:** `docs/superpowers/specs/2026-12-08-showcase-app-expansion-design.md`
(the `flowdoc_app` database and Phase 2/3 split), `packages/react/src/mentions/types.ts`,
`packages/react/src/commands/types.ts`

## Intent

Make the Go BFF the backend for the showcase app's **document members**, **mention
candidates**, and **slash-command catalog**, using its own Postgres database
(`flowdoc_app`), sqlc-generated queries, and embedded migrations.

This does three things at once:

- Restores the sandbox's mention and slash-command editor features in the new app,
  but backed by real server data instead of a hardcoded list.
- Introduces the BFF database layer the expansion design reserved for Phase 2:
  a pool, migrations, generated queries, and a store, so later tasks/events/anchor
  work extends a proven pattern.
- Demonstrates the host-data boundary the showcase exists to show: documents store
  `{id, label}` mention nodes and command names; the BFF owns people, membership,
  command definitions, authorization, and rendering.

Document members are an **app concept**, not an engine one. The engine authorizes a
token by bucket/prefix/document/tree scope and exposes only the caller's role at
`GET /api/documents/:id/access`; it has no member list. Membership in this design
controls who can be mentioned, not who can open the document.

## Current state

- **Go BFF** (`apps/flowdoc-app`): config, Ed25519 issuer/JWKS, in-memory sessions,
  OIDC login/callback, `GET /bff/collab-token`, authenticated `/api` proxy,
  embedded SPA, `/bff/config`, `/bff/session`, `/bff/logout`. No database dependency,
  no `APP_DATABASE_URL`, no migration runner, no sqlc.
- **SPA** (`apps/flowdoc-app/web`): document list/create, sectioned/flat document
  page, assets, requirements panel. It passes no `mentions` or `commands` config.
- **Editor** (`flowdoc`): already supports host mentions
  (`search(query, signal)` returning `{id,label,detail}`) and host commands
  (`items: [{id,label,hint,keywords,run({insertText})}]`). Mention nodes store only
  `{id,label}`.
- **Sandbox**: hardcodes four fictional people and one “Insert date” command.
- **Existing expansion design**: chooses a separate `flowdoc_app` database owned by
  the BFF, with `APP_DATABASE_URL`, `APP_AUTO_MIGRATE`, and embedded migrations.
  Tasks/events/anchor refs/sessions remain Phase 2 work; mentions were listed as
  Phase 3. This design pulls only the people/members/commands slice forward and
  replaces the raw-SQL/custom-migration detail with sqlc + Goose.
- **Tooling**: `sqlc` is available through mise (needs a pinned version in
  `mise.toml`); no migration runner is installed. The local showcase Postgres is a
  host process on `127.0.0.1:55432`; the engine database is `flowdoc_showcase`.

## Goals

1. The BFF owns `flowdoc_app` with a `pgxpool`, embedded Goose migrations, sqlc
   queries, and a small store.
2. A global **people** directory exists for the add-member picker.
3. Each document has a **member list**: one owner, any number of members, managed by
   the owner from the document page.
4. Typing `@` searches **only that document's members**.
5. A **commands** catalog lives in the database; the app renders it as host slash
   commands and inserts the server-rendered text.
6. The app stack creates `flowdoc_app` and migrates it automatically; tests and e2e
   use disposable app databases.
7. Generated sqlc code is committed and checked for drift.

## Non-goals

- Tasks, events, anchor references, backlinks, or Postgres-backed sessions. Those
  remain the expansion design's Phase 2.
- Engine changes. Membership never grants document access; the engine still
  authorizes every read and write.
- Syncing people from Dex or an external directory. People are seeded demo rows; the
  signed-in user is auto-provisioned.
- Editing command definitions from the app. Commands are seeded/operator-managed in
  this slice.
- Per-document commands, per-bucket people, or roles beyond `owner`/`member`.
- Backend-backed debug. The debug panel stays a client-side `?debug=1` toggle.
- Tree member UI. Membership is document-scoped; tree parity comes later.

## Anti-goals

- A mention search that returns anyone who can read the bucket rather than the
  document's members.
- Membership authorizing engine access, or the BFF minting tokens from membership.
- A members panel that non-owners can mutate.
- Client-side fetch-all filtering for mention search.
- Hand-editing sqlc-generated code.
- Migrations that run down automatically in production, or a missing
  `APP_DATABASE_URL` silently falling back to no database.

## Constraints

- `flowdoc_app` is a separate database on the same Postgres server as the engine;
  no foreign keys cross databases. Document IDs are opaque UUIDs.
- The BFF remains the only token holder. Browser calls are cookie-only `/bff`
  paths; the BFF verifies document read access with its existing
  `flowdoc.DocumentChecker` and session-minted API token before touching membership.
- All member/mention endpoints require a live session and engine read access.
- sqlc generates queries; Goose runs migrations. Migrations are forward-only in the
  app; down migrations exist for tests/disposable databases.
- Go 1.27.4, `pgx/v5`, `pgxpool`, `github.com/pressly/goose/v3`,
  `sqlc` 1.30 pin in `mise.toml`.
- No new dependency for the SPA; it uses the existing API client and editor props.

## Approaches

### A. Where the data lives

1. **Separate `flowdoc_app` database owned by the BFF (chosen).** Matches the
   expansion design and the showcase's host-data boundary.
2. **A schema inside the engine database.** Rejected: couples the BFF to engine
   migrations and release cadence.
3. **The Node API owns people/members/commands.** Rejected: it is the document
   engine, not the host app, and the showcase is specifically about the BFF owning
   host data.

### B. Migration runner

1. **Goose as an embedded library (chosen).** Plain SQL embedded in the binary,
   version tracking, Postgres advisory locking, up-only in the app, down files for
   disposable tests. sqlc parses Goose-annotated migrations directly (verified with
   a throwaway sqlc 1.30 schema/migration/query set).
2. **Tern.** pgx-native and embeddable, but less common and a smaller ecosystem.
3. **A custom checksum/lock runner.** No dependency, but we own and test the runner;
   Goose already covers the operational need.

Goose tracks applied versions, not file checksums. Checksum-drift detection is not
part of this slice; it can be added later if the project needs it.

### C. How commands execute

1. **DB catalog, client execution (chosen).** `GET /bff/commands` returns
   `{id,label,hint,keywords,text}` with the server rendering `{{today}}` and
   `{{user}}`; the SPA maps each row to `run({insertText}) => insertText(text)`.
2. **DB catalog plus a server run endpoint.** More round trips for the same visible
   result.
3. **Static client commands.** Rejected: no BFF showcase.

### D. How members are populated

1. **Owner-managed members panel (chosen).** The creator bootstraps as owner on first
   open; the owner adds/removes people from the directory. Mentions are restricted
   to the resulting list.
2. **Automatic membership.** Creator plus a configured collaborator, no UI. Narrower
   but not a real management flow.
3. **Bucket-role-derived membership.** Every demo user is a member of everything;
   no per-document concept.

### E. Mention search

1. **Server-side search over members (chosen).** `GET /bff/documents/:id/mentions?q=`
   applies the membership join and query bound; the editor gets only candidates.
2. **Fetch members once and filter in the browser.** Simpler, but it leaks the whole
   member list to the editor and does not exercise the backend.

## Architecture

```text
Browser document page
  │ cookie
  ├─ POST /bff/documents/:id/members/bootstrap ─► BFF ── verify engine read
  │                                                    ensure caller person row
  │                                                    first opener → owner
  │                                                    ◄── members + canManage
  ├─ GET /bff/documents/:id/members ────────────► BFF ── verify read, list members
  ├─ POST/DELETE /bff/documents/:id/members ────► BFF ── owner only, app DB write
  ├─ GET /bff/documents/:id/mentions?q= ────────► BFF ── verify read + membership
  │                                                    member-filtered people
  ├─ GET /bff/people?q= ────────────────────────► BFF ── directory for add picker
  └─ GET /bff/commands ─────────────────────────► BFF ── render templates
                                                       │
                                          flowdoc_app (Postgres)
                                            people / document_members / commands
```

| Component | Responsibility |
| --- | --- |
| BFF `internal/appdb` | Pool, Goose migrations, sqlc queries, store; no HTTP concerns. |
| BFF `internal/httpserver` members/people/commands handlers | Session, engine read check, authorization, JSON contracts. |
| App SPA | Bootstrap, members dialog, mentions config, commands config, errors. |
| Engine API | Document existence and read authorization; unchanged. |
| `flowdoc_app` | People, document membership, command definitions. |

## Data model (`flowdoc_app`)

```sql
CREATE TABLE people (
  id          text PRIMARY KEY,                  -- lowercased email
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  detail      text NOT NULL DEFAULT '',
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE document_members (
  document_id uuid NOT NULL,
  person_id   text NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  role        text NOT NULL CHECK (role IN ('owner', 'member')),
  added_by    text REFERENCES people(id) ON DELETE SET NULL,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, person_id)
);

CREATE INDEX document_members_person_idx ON document_members (person_id);
CREATE UNIQUE INDEX document_members_one_owner_idx
  ON document_members (document_id) WHERE role = 'owner';

CREATE TABLE commands (
  id          text PRIMARY KEY,
  label       text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  hint        text NOT NULL DEFAULT '',
  keywords    text[] NOT NULL DEFAULT '{}',
  kind        text NOT NULL CHECK (kind IN ('insert_text')),
  template    text NOT NULL,
  sort_order  integer NOT NULL DEFAULT 0,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
```

- One owner per document is enforced by the partial unique index; the owner is the
  first opener. Added people are `member`.
- `people.id` is the lowercased email so the session identity maps directly. The
  signed-in user is upserted on bootstrap from `{Email, Name}`; `Email` falls back to
  `ID` when absent.
- Seed rows: `demo@flowdoc.local` (Demo User), `ada@flowdoc.local` (Ada Lovelace),
  plus directory-only personas `finance@flowdoc.local`, `legal@flowdoc.local`,
  `security@flowdoc.local`, `product@flowdoc.local` with team details.
- Seed commands: `insert-date` (`{{today}}`) and `insert-user` (`{{user}}`).
- `{{today}}` renders `YYYY-MM-DD` from the BFF clock (UTC); `{{user}}` renders the
  session display name. Other text passes through unchanged; templates are
  operator-managed, never user input.
- No cross-database foreign keys; `document_id` is validated as a UUID by the BFF.

## Migrations and sqlc

Layout under `apps/flowdoc-app`:

```text
internal/appdb/
  migrations/0001_people_commands.sql   -- goose Up/Down, embedded
  migrations/0002_document_members.sql
  migrations/0003_seed_demo.sql
  migrate.go                            -- //go:embed migrations/*.sql
  store.go                              -- Store interface + PostgresStore
  pool.go                               -- pgxpool open/close
  sqlc/                                 -- generated, committed
db/queries/
  people.sql
  members.sql
  commands.sql
sqlc.yaml
```

- `sqlc.yaml` uses `schema: internal/appdb/migrations`, `queries: db/queries`,
  `sql_package: pgx/v5`, output `internal/appdb/sqlc`.
- `Migrate(ctx, databaseURL)` opens `database/sql` with the pgx stdlib driver,
  installs the embedded FS, sets the Postgres dialect, and runs
  `goose.UpContext` under `lock.NewPostgresSessionLocker()`. The pool opens only
  after migrations when `APP_AUTO_MIGRATE=true`.
- `mise run app:sqlc` runs `cd apps/flowdoc-app && sqlc generate`. CI (or a Go test)
  verifies `sqlc generate` produces no diff.
- Migrations are forward-only for the app; each file has a Down section so
  disposable test databases and the migration test can reverse them.
- Seed data lives in a migration with `ON CONFLICT DO NOTHING` so restarts and
  repeated migrations are idempotent.

## BFF API

All endpoints are same-origin, cookie-authenticated, JSON, and return
`{"error":"..."}` on failure. Document IDs use `flowdoc.ValidDocumentID`.

| Method | Path | Auth | Behavior |
| --- | --- | --- | --- |
| GET | `/bff/people?q=` | session | Directory search for the add picker; max 20, ordered by `sort_order`, `label`. |
| POST | `/bff/documents/{id}/members/bootstrap` | session + engine read | Upsert caller's person row; if the document has no members, insert caller as owner; return members and `canManage`. Idempotent. |
| GET | `/bff/documents/{id}/members` | session + engine read | List members; `canManage` is true only for the owner. |
| POST | `/bff/documents/{id}/members` | session + engine read + owner | Body `{"personId"}`; add as `member`. 201; 409 duplicate; 404 unknown person. |
| DELETE | `/bff/documents/{id}/members/{personId}` | session + engine read + owner | Remove a member. 204; 409 when removing the last owner; 404 when absent. |
| GET | `/bff/documents/{id}/mentions?q=` | session + engine read + member | Member candidates only; max 8; 403 `NotAMember` when the caller is not on the list. |
| GET | `/bff/commands` | session | Enabled commands, ordered by `sort_order`, `label`; templates rendered. |

Contracts:

```json
// GET /bff/people?q=ada
{"people":[{"id":"ada@flowdoc.local","label":"Ada Lovelace","detail":"Legal"}]}

// POST /bff/documents/{id}/members/bootstrap
{"members":[{"personId":"demo@flowdoc.local","label":"Demo User","detail":"",
             "role":"owner","addedAt":"2026-12-09T09:00:00Z"}],
 "canManage":true}

// GET /bff/documents/{id}/mentions?q=ad
{"people":[{"id":"ada@flowdoc.local","label":"Ada Lovelace","detail":"Legal"}]}

// GET /bff/commands
{"commands":[{"id":"insert-date","label":"Insert date","hint":"Today",
              "keywords":["date","today"],"text":"2026-12-09"}]}
```

Status rules:

- 400 malformed document ID, person ID, or over-long query.
- 401 no/expired session.
- 403 engine refuses the read; caller is not a member (`NotAMember`); caller is not
  the owner on mutation.
- 404 document not found; person not in the directory; member not present.
- 409 duplicate member; removing the last owner.
- 502 engine/DB failure the browser cannot fix.
- Query `q` is trimmed, capped at 100 characters; empty `q` returns the first page.

Authorization order for every document endpoint: validate ID shape → session →
engine read with the session's minted/reused API token → membership checks → store
call. This prevents membership metadata from answering for a document the engine
would refuse.

Bootstrap concurrency: run it in a transaction holding
`pg_advisory_xact_lock(hashtext(document_id))`; the partial unique owner index is the
final guard. A second opener either sees the existing owner (becomes a reader, not
an owner) or, if the document still has no members, wins the owner insert.

## SPA behavior

- **Bootstrap on document load.** Before mounting the editor, call
  `POST /bff/documents/:id/members/bootstrap`; store `members` and `canManage`.
  Failure does not block editing: the document still opens with no mentions and a
  small panel notice.
- **Members dialog.** A “Members” button in the document header opens a dialog
  listing members (`label`, `detail`, role, “You”), with an add combobox that
  searches `GET /bff/people?q=` and filters out existing members. Remove buttons are
  owner-only. Empty/loading/error states are explicit; removing the last owner shows
  the server’s 409 copy.
- **Mentions.** Build `mentions` with `useMemo` on the document id:
  `search(query, signal) => listMentionCandidates(id, query, signal)`, capped at 8.
  When the caller is not a member, omit the config so `@` stays plain text, and show
  “Mentions are limited to document members” in the Members dialog.
- **Commands.** Fetch `GET /bff/commands` once per page; map rows to
  `{id,label,hint,keywords,run: ({insertText}) => insertText(text)}`. On failure,
  pass no host commands (built-in block commands still work) and show a non-blocking
  notice.
- **Debug.** Copy the sandbox’s `?debug=1` / localStorage `flowdoc:debug` resolver.
  No backend.
- **Read-only.** Viewers/commenters can see members and mentions but get no
  add/remove controls.

## Configuration and operations

New BFF configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `APP_DATABASE_URL` | required | `flowdoc_app` connection string. |
| `APP_AUTO_MIGRATE` | `false` | Run embedded migrations on startup. The app stack sets `true`. |
| `APP_DB_MAX_CONNS` | `4` | Pool size. |
| `APP_TEST_DATABASE_URL` | none | Disposable database for Go integration tests. |

- `config.Load` fails with a message naming `APP_DATABASE_URL` when it is unset.
- `scripts/app-stack.mjs` derives `APP_DATABASE_URL` from `DATABASE_URL` by replacing
  the database name with `flowdoc_app` (or uses an explicit override), ensures the
  database exists with a small Node/pg bootstrap (connect to the maintenance
  database; `CREATE DATABASE`; tolerate duplicate), and sets
  `APP_AUTO_MIGRATE=true`. Both `Postgres` and the app database are checked before
  startup; a missing server fails with the existing dependency message.
- `app:e2e` uses `flowdoc_app_e2e`, creates it at start, drops it at teardown, and
  keeps `APP_SESSION_STORE=memory`.
- `.env.example` and the app README document the new variables.
- A DB outage fails BFF startup with a clear error; `/healthz` remains the liveness
  probe, and the existing app-stack readiness checks cover the BFF.

## Testing

**Go**

- Config: `APP_DATABASE_URL` required; auto-migrate/pool defaults.
- Handler unit tests with fake session store, token source, document checker, and
  store: 401/403/404/409 paths; bootstrap ownership; non-member mention refusal;
  owner-only mutations; last-owner guard; duplicate member; malformed IDs.
- Store integration tests against `APP_TEST_DATABASE_URL`: migrate from empty, seed
  idempotency, member join, owner uniqueness, command rendering inputs.
- Migration test: apply all, status clean, down to zero, re-apply; advisory lock
  behavior is covered by concurrent-start test where practical.
- sqlc drift: regenerate and compare (CI or a Go test that shells out only when
  `sqlc` is available; the plan will choose the CI-friendly form).

**SPA**

- Client: people search, bootstrap, members, mutations, mentions, commands; error
  statuses and URL encoding.
- `MembersDialog`: owner/non-owner, add/remove, duplicate/last-owner errors, empty
  and loading states.
- `DocumentPage`: passes `mentions`/`commands` to the editor; omits mentions for
  non-members; command `run` inserts the server text.
- Debug resolver unchanged from the sandbox behavior.

**E2E**

- Demo signs in, creates/opens a document, bootstraps as owner, opens Members, adds
  Ada, types `@` and sees only Ada (not the directory personas outside the member
  list), types `/date` and gets the server date, `/me` and gets the session name.
- Ada signs in with the second profile, opens the document, sees the member list and
  can mention the owner; after the owner removes Ada, her next mention search is
  refused and the dialog explains why.
- Existing Phase 1, two-tab sync, and asset proofs still pass.

## Risks

- **Membership is not access control.** A member may lack engine access, or a reader
  may not be a member. Mitigation: label the concept in the UI (“members can be
  mentioned”), restrict mention search to members, and keep the engine as the sole
  read/write authority.
- **First-opener race.** Two tabs can bootstrap together. Mitigation: per-document
  advisory lock plus the partial unique owner index; a loser becomes a reader.
- **Directory privacy.** `/bff/people` exposes the demo directory to any signed-in
  user. Acceptable for the showcase; production would scope it by tenant or a
  directory service.
- **Bootstrap write on load.** Every first load may write; it is idempotent and
  bounded, but it is a write behind a read-looking action. The endpoint is POST and
  documented.
- **DB lifecycle.** App-stack creation is dev-only; production needs explicit
  database creation/migrations. The design keeps `APP_AUTO_MIGRATE` off by default.
- **sqlc/Goose drift.** Generated code is committed; a drift check and migration test
  catch schema/query divergence.
- **Template injection.** Command templates are seeded/operator-managed; only known
  placeholders are rendered and inserted as plain text, never HTML.
- **Scope.** People/members/commands are a narrow slice of the expansion design; the
  tasks/events/anchor/session work still follows its own plan.

## Phases and plans

One project, one plan, two halves:

1. **Backend:** config, pool, Goose migrations, sqlc setup, schema/seed, store,
   endpoints, app-stack DB bootstrap, Go tests.
2. **Frontend and proof:** API client, Members dialog, mentions/commands wiring,
   debug resolver, SPA tests, e2e, docs.

Later, the expansion design's tasks/events/anchors/sessions reuse the pool,
migration runner, sqlc layout, and app-stack bootstrap established here.

## What's left to the builder

- Exact Members dialog layout and copy; whether it is a modal or a side panel.
- Whether the directory personas are seeded in the first migration or a separate
  demo seed file.
- Whether sqlc drift is checked in `mise run ci` or a Go test gated on `sqlc`.
- The exact advisory-lock key expression and transaction boundaries.
- Whether the app uses one request for bootstrap and another for members, or
  bootstrap returns the list (it does) and the dialog reuses it until a mutation.
- Precise timeouts/retries for the BFF’s engine read check and DB pool.
- The e2e selectors and the second-profile fixture details.

## Calls made in this design

- The BFF owns a separate `flowdoc_app` database; engine documents and authorization
  stay untouched. Cost if wrong: a second database to operate, but the boundary is
  the showcase’s point.
- Pull only people/members/commands forward from the expansion design; tasks,
  events, anchors, and sessions keep their later plan. Cost if wrong: the DB layer
  grows in two waves instead of one.
- Goose embedded, sqlc generated, generated code committed. Cost if wrong: a
  migration tool dependency and a codegen step in CI.
- Commands execute on the client from server-rendered text. Cost if wrong: commands
  cannot perform server actions without a future endpoint.
- Owner-managed membership with first-opener bootstrap and one owner. Cost if wrong:
  a document opened by the wrong person first makes them owner; the app has no
  ownership transfer in this slice.
- Mentions are member-only; the directory endpoint remains global for the add
  picker. Cost if wrong: a signed-in non-member can see the demo directory names,
  but cannot mention them.
- Debug stays client-only. Cost if wrong: no server-side debug controls.
