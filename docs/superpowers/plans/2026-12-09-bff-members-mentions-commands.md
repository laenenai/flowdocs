# BFF Members, Mentions, and Commands Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a BFF-owned `flowdoc_app` Postgres database with sqlc queries and Goose migrations, expose people/document-members/commands endpoints, and ship isolated SPA components/hooks for the future tree page.

**Architecture:** New `internal/appdb` package owns the pool, embedded migrations, sqlc-generated queries, and a store. New `internal/httpserver` handlers authenticate the session, verify engine document read access with the existing `flowdoc.DocumentChecker` and session-minted API token, then call the store. The SPA gets a new `api/app.ts` client plus `useDocumentMembers`, `useMentionCandidates`, `useHostCommands`, a debug resolver, and a mountable `MembersDialog`; no `DocumentPage`/`AppShell`/requirements wiring in this slice.

**Tech Stack:** Go 1.27.4, `pgx/v5` + `pgxpool`, `github.com/pressly/goose/v3`, sqlc 1.30, PostgreSQL 16, React + Vitest.

**Spec:** `docs/superpowers/specs/2026-12-09-bff-members-mentions-commands-design.md`

## Global Constraints

- Branch from `main@e407416`; do not write to the `feat/tree-v1-reset` or `feat/jwt-only-auth` worktrees.
- No tree/template/requirements/review/locks/checks/`treeGrants`/`templateRoles`/legacy-migration code, no engine `migrations/`, no `apps/web`, no auth-mode/dev-token changes.
- Do not rewrite `DocumentPage.tsx`, `AppShell.tsx`, or `RequirementsPanel.tsx`; no browser e2e or component mounting in this slice.
- `flowdoc_app` is a separate database; no cross-database foreign keys.
- All document endpoints: validate UUID → session → engine read check → membership/owner checks → store.
- Membership controls mentions only, never engine access.
- Exact values: first opener becomes `owner`; one owner per document; added people are `member`; mention result cap 8; directory result cap 20; query cap 100 characters; `APP_DB_MAX_CONNS` default 4.
- Commands render `{{today}}` as `YYYY-MM-DD` (UTC) and `{{user}}` as the session display name; all other text passes through; insert as plain text.
- Generated sqlc code is committed; regenerate with `mise run app:sqlc` and keep it current.
- Migrations are forward-only for the app; Down files exist for disposable tests.
- No merge; open a draft PR and list every touched file in its body.

## Review Focus

1. **Non-member mention search must not leak the member list.** `GET .../mentions` for a reader who is not a member answers 403 `NotAMember` and returns no people.
2. **Owner-only mutations.** A non-owner member gets 403 on add/remove; the last owner cannot be removed (409); duplicates 409; unknown person 404.
3. **First-opener race.** Concurrent bootstrap calls leave exactly one owner and no duplicate member rows.
4. **Engine failures are not 500s.** 401 for no session, 403/404 for engine refusals, 502 for upstream faults.
5. **Startup fails fast.** Missing `APP_DATABASE_URL` fails config load; an unreachable app DB fails startup with a clear error; app stack creates the database before the BFF starts.
6. **Cross-worktree discipline.** No edits to tree/template/auth files, engine migrations, `apps/web`, or the page components named in Global Constraints.
7. **Command rendering is plain text.** `{{today}}`/`{{user}}` are the only substitutions; no HTML or user input is executed.

---

### Task 1: Tooling, schema, sqlc, pool, and migrations

**Files:**
- Modify: `mise.toml`
- Modify: `apps/flowdoc-app/go.mod`, `apps/flowdoc-app/go.sum`
- Create: `apps/flowdoc-app/sqlc.yaml`
- Create: `apps/flowdoc-app/internal/appdb/migrations/0001_people_commands.sql`
- Create: `apps/flowdoc-app/internal/appdb/migrations/0002_document_members.sql`
- Create: `apps/flowdoc-app/internal/appdb/migrations/0003_seed_demo.sql`
- Create: `apps/flowdoc-app/db/queries/people.sql`
- Create: `apps/flowdoc-app/db/queries/members.sql`
- Create: `apps/flowdoc-app/db/queries/commands.sql`
- Create: `apps/flowdoc-app/internal/appdb/sqlc/*` (generated)
- Create: `apps/flowdoc-app/internal/appdb/pool.go`
- Create: `apps/flowdoc-app/internal/appdb/migrate.go`
- Create: `apps/flowdoc-app/internal/appdb/migrate_test.go`
- Create: `scripts/app-db.mjs`
- Test: migration round-trip against `APP_TEST_DATABASE_URL`

**Interfaces:**
- Consumes: nothing on this branch.
- Produces: `appdb.Open(ctx context.Context, databaseURL string, maxConns int32) (*pgxpool.Pool, error)`, `appdb.Migrate(ctx context.Context, databaseURL string) error`, sqlc package `appdb/sqlc` with a `Queries` type, and `scripts/app-db.mjs ensure|drop <url>`.

- [ ] **Step 1: Pin sqlc and add the Go dependencies**

Add `sqlc = "1.30.0"` to `[tools]` in `mise.toml`, and an `[tasks."app:sqlc"]` task running `cd apps/flowdoc-app && sqlc generate`. Add `github.com/jackc/pgx/v5` and `github.com/pressly/goose/v3` with `go get` in `apps/flowdoc-app`.

- [ ] **Step 2: Write the failing migration round-trip test**

Create `internal/appdb/migrate_test.go`:

```go
func TestMigrateRoundTrip(t *testing.T) {
    url := os.Getenv("APP_TEST_DATABASE_URL")
    if url == "" { t.Skip("APP_TEST_DATABASE_URL not set") }
    ctx := context.Background()
    dropAppSchema(t, url) // helper: DROP SCHEMA public CASCADE; CREATE SCHEMA public
    if err := Migrate(ctx, url); err != nil { t.Fatal(err) }
    assertTables(t, url, "people", "document_members", "commands", "goose_db_version")
    assertSeededPeople(t, url, 6)
    if err := Migrate(ctx, url); err != nil { t.Fatal(err) } // idempotent
}
```

- [ ] **Step 3: Run it and confirm failure**

Run: `APP_TEST_DATABASE_URL=postgres://lexical@127.0.0.1:55432/flowdoc_app_test go test ./internal/appdb -run TestMigrateRoundTrip -v`
Expected: FAIL because `Migrate`, the migrations, and the schema do not exist.

- [ ] **Step 4: Write the migrations and seed**

`0001_people_commands.sql` with Goose `-- +goose Up` / `Down`: `people` and `commands` exactly as the design's data model. `0002_document_members.sql`: `document_members`, the person index, and the partial unique owner index. `0003_seed_demo.sql`: six people (`demo@flowdoc.local`, `ada@flowdoc.local`, `finance@flowdoc.local`, `legal@flowdoc.local`, `security@flowdoc.local`, `product@flowdoc.local`) and two commands (`insert-date` template `{{today}}`, `insert-user` template `{{user}}`) with `ON CONFLICT DO NOTHING`. Down sections delete seeded rows and drop tables in reverse order.

- [ ] **Step 5: Write the queries and sqlc config**

`sqlc.yaml` uses `schema: internal/appdb/migrations`, `queries: db/queries`, `sql_package: pgx/v5`, `out: internal/appdb/sqlc`, package `sqlc`, and an override mapping `uuid` to Go `string` so handlers and the store pass document IDs as strings. Queries:

- `people.sql`: `SearchPeople :many` (empty query returns all; `ILIKE` on label/detail; `ORDER BY sort_order, label LIMIT $2`), `GetPerson :one`, `UpsertPerson :one` (`ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label RETURNING id, label, detail`, so a seeded detail is never cleared by a session bootstrap).
- `members.sql`: `ListMembers :many` (join people; owner first, then label), `GetMemberRole :one`, `CountMembers :one`, `InsertMember :exec`, `DeleteMember :execrows`, `SearchMembers :many` (join members; same filter/limit).
- `commands.sql`: `ListEnabledCommands :many` (`WHERE enabled ORDER BY sort_order, label`).

Run `mise run app:sqlc` and commit the generated package.

- [ ] **Step 6: Implement pool and migrations**

`pool.go`: `pgxpool.ParseConfig`, set `MaxConns`, `pgxpool.NewWithConfig`, `Ping`. `migrate.go`: `//go:embed migrations/*.sql`; open `database/sql` with `_ "github.com/jackc/pgx/v5/stdlib"`; build a Goose provider with `goose.NewProvider(goose.DialectPostgres, db, migrationsFS, goose.WithSessionLocker(lock.NewPostgresSessionLocker()))`; call `Up(ctx)`; close.

- [ ] **Step 7: Implement the database ensure/drop script**

`scripts/app-db.mjs` with commands `ensure <url>` and `drop <url>`: parse the URL, connect to the same server's `postgres` database, validate the database name with `/^[A-Za-z0-9_]+$/`, query `pg_database`, and `CREATE DATABASE`/`DROP DATABASE` when needed; tolerate duplicate/does-not-exist.

- [ ] **Step 8: Run and commit**

Run:
```bash
node scripts/app-db.mjs ensure postgres://lexical@127.0.0.1:55432/flowdoc_app_test
APP_TEST_DATABASE_URL=postgres://lexical@127.0.0.1:55432/flowdoc_app_test go test ./internal/appdb -run TestMigrateRoundTrip -v
mise run app:sqlc
```
Expected: PASS; sqlc regenerates without error. Commit:
```bash
git add mise.toml apps/flowdoc-app/go.mod apps/flowdoc-app/go.sum apps/flowdoc-app/sqlc.yaml \
  apps/flowdoc-app/internal/appdb apps/flowdoc-app/db scripts/app-db.mjs
git commit -m "feat(appdb): add schema, sqlc, and migrations"
```

---

### Task 2: App DB store

**Files:**
- Create: `apps/flowdoc-app/internal/appdb/store.go`
- Create: `apps/flowdoc-app/internal/appdb/store_test.go`

**Interfaces:**
- Consumes: `sqlc.Queries`, `*pgxpool.Pool`, migrations from Task 1.
- Produces:
  ```go
  type Person struct { ID, Label, Detail string }
  type Member struct { PersonID, Label, Detail, Role string; AddedAt time.Time }
  type Command struct { ID, Label, Hint string; Keywords []string; Template string }
  var ErrNotOwner, ErrNotMember, ErrAlreadyMember, ErrPersonNotFound, ErrLastOwner, ErrMemberNotFound error
  type Store interface {
      SearchPeople(ctx context.Context, query string, limit int32) ([]Person, error)
      BootstrapMembership(ctx context.Context, documentID string, caller Person) ([]Member, bool, error)
      ListMembers(ctx context.Context, documentID string) ([]Member, error)
      GetMemberRole(ctx context.Context, documentID, personID string) (string, bool, error)
      SearchMembers(ctx context.Context, documentID, query string, limit int32) ([]Person, error)
      AddMember(ctx context.Context, documentID, callerID, personID string) (Member, error)
      RemoveMember(ctx context.Context, documentID, callerID, personID string) error
      ListCommands(ctx context.Context) ([]Command, error)
      UpsertPerson(ctx context.Context, person Person) (Person, error)
  }
  func NewStore(pool *pgxpool.Pool) Store
  ```

- [ ] **Step 1: Write failing store integration tests**

In `store_test.go` (skip when `APP_TEST_DATABASE_URL` is unset), cover: search matches label/detail and caps at the limit; bootstrap on an empty document creates the caller as owner exactly once and returns `canManage=true`; a second bootstrap with another person returns `canManage=false` and does not add them; `GetMemberRole` reports owner/member/absent; `SearchMembers` returns only members; `AddMember` adds a member, rejects a duplicate with `ErrAlreadyMember`, unknown person with `ErrPersonNotFound`, non-owner caller with `ErrNotOwner`; `RemoveMember` removes a member, rejects the owner with `ErrLastOwner`, non-owner with `ErrNotOwner`, absent with `ErrMemberNotFound`; `ListCommands` returns enabled rows in order; `UpsertPerson` updates the label of an existing seeded person without clearing its detail, and inserts a new person when absent.

- [ ] **Step 2: Run and confirm failure**

Run: `APP_TEST_DATABASE_URL=... go test ./internal/appdb -run TestStore -v`
Expected: FAIL because `Store` and its methods do not exist.

- [ ] **Step 3: Implement the store**

`PostgresStore` wraps `*pgxpool.Pool` and `*sqlc.Queries`. Mutations use `pool.Begin`, `queries.WithTx`, and `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` before reading/writing membership. `BootstrapMembership`: upsert caller, count members; if zero insert owner; list members; `canManage` is true only when the caller is the owner. `AddMember`: lock, require owner, require person, insert `member`, map unique violation to `ErrAlreadyMember`. `RemoveMember`: lock, require owner, load target; if owner → `ErrLastOwner`; delete; `ErrMemberNotFound` when zero rows. Map `pgx.ErrNoRows` to the relevant sentinel.

- [ ] **Step 4: Run the store tests and the migration test**

Run: `APP_TEST_DATABASE_URL=... go test ./internal/appdb -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/internal/appdb/store.go apps/flowdoc-app/internal/appdb/store_test.go
git commit -m "feat(appdb): add people, members, and commands store"
```

---

### Task 3: BFF access helper, people and commands handlers

**Files:**
- Create: `apps/flowdoc-app/internal/httpserver/access.go`
- Create: `apps/flowdoc-app/internal/httpserver/access_test.go`
- Create: `apps/flowdoc-app/internal/httpserver/people.go`
- Create: `apps/flowdoc-app/internal/httpserver/people_test.go`
- Create: `apps/flowdoc-app/internal/httpserver/commands.go`
- Create: `apps/flowdoc-app/internal/httpserver/commands_test.go`

**Interfaces:**
- Consumes: `session.Store`, `proxy.TokenSource`, `flowdoc.DocumentChecker`, `appdb.Store`, `appdb.Person`, `appdb.Command`.
- Produces:
  ```go
  func newSessionReader(sessions session.Store, cookieName string, now func() time.Time) sessionReader
  func (s sessionReader) read(r *http.Request) (session.Session, error)
  func newDocumentAccess(sessions session.Store, tokens proxy.TokenSource, checker flowdoc.DocumentChecker, cookieName string, now func() time.Time) documentAccess
  func (a documentAccess) requireRead(ctx context.Context, r *http.Request, documentID string) (session.Session, error)
  func NewPeopleHandler(sessions session.Store, cookieName string, store appdb.Store, now func() time.Time) http.HandlerFunc
  func NewCommandsHandler(sessions session.Store, cookieName string, store appdb.Store, now func() time.Time) http.HandlerFunc
  func renderCommandTemplate(template, userName string, now time.Time) string
  ```
  Sentinel access errors: `errAccessUnauthenticated`, `errDocumentNotFound`, `errDocumentForbidden`, `errAccessUnavailable`.

- [ ] **Step 1: Write failing access-helper tests**

Cover: missing cookie → unauthenticated; unknown session → unauthenticated; token source error `proxy.ErrUnauthenticated` → unauthenticated; checker `flowdoc.ErrNotFound` → not found; `flowdoc.ErrForbidden` → forbidden; any other checker/token error → unavailable; success returns the session. Also cover `sessionReader.read` on its own: missing cookie, unknown session, expired session, success.

- [ ] **Step 2: Write failing people/commands handler tests**

People: missing session → 401; `GET /bff/people?q=ada` calls the store with the trimmed query and limit 20; returns `{"people":[...]}`; over-long query → 400; store error → 502; nil store → 503. Commands: missing session → 401; `GET /bff/commands` returns enabled rows with `{{today}}` rendered as `2026-12-09` (fixed clock) and `{{user}}` as the session name; keywords as JSON arrays; store error → 502; nil store → 503. Non-GET → 405.

- [ ] **Step 3: Run and confirm failure**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run 'TestDocumentAccess|TestPeople|TestCommands' -v`
Expected: FAIL because the helpers/handlers do not exist.

- [ ] **Step 4: Implement `access.go`**

`sessionReader.read` reads the session cookie, loads the session, and checks `now() < ExpiresAt`, mapping missing/unknown/expired to `errAccessUnauthenticated`. `documentAccess.requireRead` calls `sessionReader.read`, mints/reuses the API token with `proxy.TokenSource`, calls `checker.Check`, and maps errors exactly as the tests require. Resolve the caller's person from the session: `strings.ToLower(strings.TrimSpace(sess.Identity.Email))`, falling back to `sess.Identity.ID`; label `sess.Identity.Name` (fallback to the ID).

- [ ] **Step 5: Implement `people.go` and `commands.go`**

Use `writeJSON` for success bodies; use a local `writeError(w, status, message)` for `{"error":...}`. Both handlers first call `sessionReader.read` (401 on error). People parses `q` (trim, length ≤ 100), calls `store.SearchPeople(ctx, q, 20)`. Commands calls `store.ListCommands`, maps rows, and calls `renderCommandTemplate` with the session name and `now()`. `renderCommandTemplate` replaces exactly `{{today}}` (`now.UTC().Format("2006-01-02")`) and `{{user}}`, leaving all else unchanged.

- [ ] **Step 6: Run and commit**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run 'TestDocumentAccess|TestPeople|TestCommands' -v`
Expected: PASS.
```bash
git add apps/flowdoc-app/internal/httpserver/access.go apps/flowdoc-app/internal/httpserver/access_test.go \
  apps/flowdoc-app/internal/httpserver/people.go apps/flowdoc-app/internal/httpserver/people_test.go \
  apps/flowdoc-app/internal/httpserver/commands.go apps/flowdoc-app/internal/httpserver/commands_test.go
git commit -m "feat(bff): add people and command handlers"
```

---

### Task 4: Members and mentions handlers

**Files:**
- Create: `apps/flowdoc-app/internal/httpserver/members.go`
- Create: `apps/flowdoc-app/internal/httpserver/members_test.go`

**Interfaces:**
- Consumes: `documentAccess`, `appdb.Store`, `appdb.Person`, `appdb.Member`.
- Produces:
  ```go
  func NewMembersHandler(access documentAccess, store appdb.Store) *membersHandler
  func (h *membersHandler) Bootstrap(w http.ResponseWriter, r *http.Request)
  func (h *membersHandler) List(w http.ResponseWriter, r *http.Request)
  func (h *membersHandler) Add(w http.ResponseWriter, r *http.Request)
  func (h *membersHandler) Remove(w http.ResponseWriter, r *http.Request)
  func (h *membersHandler) Mentions(w http.ResponseWriter, r *http.Request)
  ```

- [ ] **Step 1: Write failing handler tests**

Cover:
- `POST .../members/bootstrap` calls `BootstrapMembership` with the caller person and returns `{"members":[...],"canManage":...}`; engine failure maps to 401/403/404/502; nil store 503.
- `GET .../members` returns `ListMembers` and `canManage` based on the caller's role.
- `GET .../mentions?q=` requires membership: `GetMemberRole` absent → 403 `{"error":"NotAMember"}` and no store search; present → `SearchMembers` with limit 8 and returns `{"people":[...]}`.
- `POST .../members` parses `{"personId"}`; 201 `{"member":{...}}`; `ErrNotOwner` → 403; `ErrAlreadyMember` → 409; `ErrPersonNotFound` → 404; malformed/empty personId → 400.
- `DELETE .../members/{personId}` → 204; `ErrNotOwner` → 403; `ErrLastOwner` → 409; `ErrMemberNotFound` → 404.
- Malformed document UUID → 400 before any session/store call.

- [ ] **Step 2: Run and confirm failure**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run TestMembers -v`
Expected: FAIL because the handler does not exist.

- [ ] **Step 3: Implement the handler**

For each route: method check, `flowdoc.ValidDocumentID`, `access.requireRead`, caller person, then the store call. Use `r.PathValue("id")`/`"personId"`. Parse the add body with `json.Decoder` and a small struct; reject unknown/empty IDs. Map all store sentinels to the statuses in Step 1. Mention no-membership 403 must use the body `{"error":"NotAMember"}`.

- [ ] **Step 4: Run and commit**

Run: `cd apps/flowdoc-app && go test ./internal/httpserver -run TestMembers -v`
Expected: PASS.
```bash
git add apps/flowdoc-app/internal/httpserver/members.go apps/flowdoc-app/internal/httpserver/members_test.go
git commit -m "feat(bff): add document members and mentions handlers"
```

---

### Task 5: Config, wiring, and app-stack database lifecycle

**Files:**
- Modify: `apps/flowdoc-app/internal/config/config.go`
- Modify: `apps/flowdoc-app/internal/config/config_test.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server_test.go`
- Modify: `apps/flowdoc-app/cmd/flowdoc/main.go`
- Modify: `scripts/app-stack.mjs`
- Modify: `scripts/app-e2e.mjs`
- Modify: `.env.app.example`
- Modify: `README.md` or the app README/operations doc if present

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces: `Config.AppDatabaseURL`, `Config.AppAutoMigrate`, `Config.AppDBMaxConns`; `Deps.AppStore`, `Deps.APITokens`; mounted `/bff` routes.

- [ ] **Step 1: Write failing config tests**

Add `APP_DATABASE_URL`, `APP_AUTO_MIGRATE`, `APP_DB_MAX_CONNS` to `allKeys` and `minimalEnv`. Tests: missing `APP_DATABASE_URL` fails naming it; auto-migrate defaults false; `APP_DB_MAX_CONNS` defaults 4 and rejects `0`/non-integer.

- [ ] **Step 2: Run and confirm failure**

Run: `cd apps/flowdoc-app && go test ./internal/config -v`
Expected: FAIL for the new fields.

- [ ] **Step 3: Implement config fields**

Add `AppDatabaseURL string`, `AppAutoMigrate bool`, `AppDBMaxConns int` to `Config`; require `APP_DATABASE_URL` in the required list; `APP_AUTO_MIGRATE` boolean default false; `APP_DB_MAX_CONNS` integer default 4 with a positive check.

- [ ] **Step 4: Write a failing route-mount test**

In `server_test.go`, build `Deps` with a fake `AppStore` and fake `APITokens`/`Checker`/`Sessions`, then assert: `GET /bff/people` returns 200 JSON; `GET /bff/commands` returns 200; `POST /bff/documents/<uuid>/members/bootstrap` reaches the members handler; a nil `AppStore` answers 503 on `/bff/people`.

- [ ] **Step 5: Wire `server.go` and `main.go`**

Add `AppStore appdb.Store` and `APITokens proxy.TokenSource` to `Deps`. In `New`, construct `reader := newSessionReader(deps.Sessions, cfg.CookieName, time.Now)` and `access := newDocumentAccess(deps.Sessions, deps.APITokens, deps.Checker, cfg.CookieName, time.Now)`, then mount `GET /bff/people`, `GET /bff/commands`, and the five member routes, wrapping nil collaborators as 503. In `main.go`, after config and the signal context: if `cfg.AppAutoMigrate` call `appdb.Migrate`; open the pool with `cfg.AppDBMaxConns`; build `appdb.NewStore(pool)`; defer `pool.Close()`; pass `AppStore` and the existing `tokens` source into `Deps`. Fail startup with a named error if the DB cannot open/migrate.

- [ ] **Step 6: Wire the app stack**

In `scripts/app-stack.mjs`, derive `APP_DATABASE_URL` from `configured.APP_DATABASE_URL` or `DATABASE_URL` with the database name replaced by `flowdoc_app`; set `APP_AUTO_MIGRATE=true` and `APP_DB_MAX_CONNS=4`; add the app DB to `checkDependencies`; run `node scripts/app-db.mjs ensure <url>` before starting the BFF. In `scripts/app-e2e.mjs`, override `APP_DATABASE_URL` with `flowdoc_app_e2e` and drop it in the `finally` block. Add the new variables to `.env.app.example` and the README/operations doc.

- [ ] **Step 7: Run the Go suites and typecheck**

Run:
```bash
cd apps/flowdoc-app && go test ./...
npm run typecheck -w @flowdoc/app-web
```
Expected: PASS. If the existing app e2e needs the new env, run `mise run app:e2e` only if it does not require the tree changes; otherwise record it as deferred to the mount slice.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/internal/config apps/flowdoc-app/internal/httpserver/server.go \
  apps/flowdoc-app/internal/httpserver/server_test.go apps/flowdoc-app/cmd/flowdoc/main.go \
  scripts/app-stack.mjs scripts/app-e2e.mjs .env.app.example README.md
git commit -m "feat(bff): wire app database and routes"
```

---

### Task 6: SPA app-data client and hooks

**Files:**
- Create: `apps/flowdoc-app/web/src/api/app.ts`
- Create: `apps/flowdoc-app/web/src/api/app.test.ts`
- Create: `apps/flowdoc-app/web/src/members/useDocumentMembers.ts`
- Create: `apps/flowdoc-app/web/src/members/useDocumentMembers.test.tsx`
- Create: `apps/flowdoc-app/web/src/mentions/useMentionCandidates.ts`
- Create: `apps/flowdoc-app/web/src/mentions/useMentionCandidates.test.tsx`
- Create: `apps/flowdoc-app/web/src/commands/useHostCommands.ts`
- Create: `apps/flowdoc-app/web/src/commands/useHostCommands.test.tsx`
- Create: `apps/flowdoc-app/web/src/debug/debug.ts`
- Create: `apps/flowdoc-app/web/src/debug/debug.test.ts`

**Interfaces:**
- Consumes: `apiRequest`/`ApiError` from `../api/client`; `MentionsConfig`/`CommandsConfig` from `flowdoc`.
- Produces:
  ```ts
  export type Person = {id: string; label: string; detail: string};
  export type Member = Person & {role: 'owner' | 'member'; addedAt: string};
  export type AppCommand = {id: string; label: string; hint: string; keywords: string[]; text: string};
  searchPeople(query: string, signal?: AbortSignal): Promise<Person[]>
  bootstrapMembers(documentId: string): Promise<{members: Member[]; canManage: boolean}>
  listMembers(documentId: string): Promise<{members: Member[]; canManage: boolean}>
  addMember(documentId: string, personId: string): Promise<Member>
  removeMember(documentId: string, personId: string): Promise<void>
  searchMentionCandidates(documentId: string, query: string, signal?: AbortSignal): Promise<Person[]>
  listCommands(signal?: AbortSignal): Promise<AppCommand[]>
  useDocumentMembers(documentId: string, currentPersonId: string): {members; canManage; isMember; loading; error; refresh; add; remove}
  useMentionCandidates(documentId: string, isMember: boolean): {config?: MentionsConfig; notAMember: boolean; error: string | null}
  useHostCommands(): {config?: CommandsConfig; error: string | null}
  resolveDebug(search?: string, storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): boolean
  ```

- [ ] **Step 1: Write failing `api/app.ts` tests**

Mock `fetch` as in `client.test.ts`. Cover: `searchPeople` encodes `q` and unwraps `people`; `bootstrapMembers`/`listMembers` unwrap members/canManage; `addMember` POSTs `{personId}`; `removeMember` accepts 204; `searchMentionCandidates` encodes document and query; `listCommands` unwraps commands; non-2xx becomes `ApiError`; document IDs are URL-encoded.

- [ ] **Step 2: Run and confirm failure**

Run: `npm test -w @flowdoc/app-web -- src/api/app`
Expected: FAIL because `app.ts` does not exist.

- [ ] **Step 3: Implement `api/app.ts`**

Use `apiRequest` with `credentials` handled by the client; pass `signal` through. Types exactly as above. Remove returns `apiRequest<void>`.

- [ ] **Step 4: Write failing hook tests**

- `useDocumentMembers`: bootstrap on mount; `isMember` false when the caller is absent; add/remove update members; errors surface; refresh re-bootstraps.
- `useMentionCandidates`: `isMember=false` yields no config; `isMember=true` config search calls `searchMentionCandidates(documentId, query)`; a 403 `ApiError` sets `notAMember` and returns `[]`; other errors surface.
- `useHostCommands`: fetches once, maps `text` into `run({insertText})`, failure yields no config and an error.
- `resolveDebug`: `?debug=1` enables and stores; `?debug=0` clears; stored `flowdoc:debug=1` enables; default false.

- [ ] **Step 5: Run and confirm failure**

Run: `npm test -w @flowdoc/app-web -- src/members src/mentions src/commands src/debug`
Expected: FAIL for missing modules.

- [ ] **Step 6: Implement the hooks and debug resolver**

Copy the sandbox debug semantics into a pure `resolveDebug`. Hooks use `useCallback`/`useMemo` for stable identities; `useMentionCandidates` returns `undefined` when `notAMember`. No `DocumentPage` imports.

- [ ] **Step 7: Run and commit**

Run: `npm test -w @flowdoc/app-web -- src/api/app src/members src/mentions src/commands src/debug`
Expected: PASS.
```bash
git add apps/flowdoc-app/web/src/api/app.ts apps/flowdoc-app/web/src/api/app.test.ts \
  apps/flowdoc-app/web/src/members apps/flowdoc-app/web/src/mentions \
  apps/flowdoc-app/web/src/commands apps/flowdoc-app/web/src/debug
git commit -m "feat(app-web): add members, mentions, and commands hooks"
```

---

### Task 7: Members dialog and scoped styles

**Files:**
- Create: `apps/flowdoc-app/web/src/members/MembersDialog.tsx`
- Create: `apps/flowdoc-app/web/src/members/MembersDialog.test.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`

**Interfaces:**
- Consumes: `useDocumentMembers`, `searchPeople`, `Member`, `Person`.
- Produces: `MembersDialog({open, onClose, documentId, currentPersonId}: {open: boolean; onClose: () => void; documentId: string; currentPersonId: string})`.

- [ ] **Step 1: Write failing dialog tests**

Cover: closed renders nothing; open with members lists labels/details/roles and marks “You”; non-owner sees no remove buttons and no add picker; owner sees both; add searches `searchPeople`, filters existing members, and calls `add`; remove calls `remove`; duplicate/last-owner/not-a-member errors show the server copy; loading/empty states render.

- [ ] **Step 2: Run and confirm failure**

Run: `npm test -w @flowdoc/app-web -- src/members/MembersDialog`
Expected: FAIL because the component does not exist.

- [ ] **Step 3: Implement the dialog**

Use `role="dialog"`, `aria-modal="true"`, `aria-label="Document members"`, a close button, and the existing app button/input classes where possible. Keep all new CSS under `app-members-*` so it cannot collide with the tree page. Search input calls `searchPeople` with the current query; filter out member IDs; ignore stale responses with an `AbortController`.

- [ ] **Step 4: Run and commit**

Run: `npm test -w @flowdoc/app-web -- src/members/MembersDialog`
Expected: PASS.
```bash
git add apps/flowdoc-app/web/src/members/MembersDialog.tsx \
  apps/flowdoc-app/web/src/members/MembersDialog.test.tsx apps/flowdoc-app/web/src/styles.css
git commit -m "feat(app-web): add mountable members dialog"
```

---

### Task 8: Draft PR and final verification

**Files:**
- Modify: none expected; docs/PR body only.

**Interfaces:**
- Consumes: all prior tasks.
- Produces: a draft PR based on `main@e407416` with the touched-file list.

- [ ] **Step 1: Run the full relevant gates**

```bash
cd apps/flowdoc-app && go test ./...
npm run typecheck -w @flowdoc/app-web
npm test -w @flowdoc/app-web
mise run app:sqlc
git diff --exit-code -- apps/flowdoc-app/internal/appdb/sqlc
```
Expected: all pass; sqlc produces no diff.

- [ ] **Step 2: Confirm cross-worktree discipline**

```bash
git diff --name-only main...HEAD
```
Expected: no `apps/web`, engine `migrations/`, tree/template/auth-mode/dev-token files, `DocumentPage.tsx`, `AppShell.tsx`, or `RequirementsPanel.tsx`.

- [ ] **Step 3: Push and open a draft PR**

```bash
git push -u github feat/bff-members-mentions
gh pr create --repo laenenai/flowdocs --base main --head feat/bff-members-mentions \
  --draft --title "feat(bff): app database, members, mentions, and commands" \
  --body-file <body>
```
The body lists every touched file, states that the components are not mounted, the browser e2e is deferred, and the branch will be rebased after `feat/tree-v1-reset` and `feat/jwt-only-auth` land. Do not merge.

- [ ] **Step 4: Comment the mount contract request**

Add a PR comment: “Ready for the tree-page mount contract. Ping when `feat/tree-v1-reset` is approved; we will rebase and mount `MembersDialog`/hooks without touching `DocumentPage` until then.”

---

## Self-Review

- **Spec coverage:** DB/pool/migrations/sqlc (Task 1–2), people/commands (Task 3), members/mentions (Task 4), config/wiring/app-stack (Task 5), SPA client/hooks (Task 6), dialog (Task 7), draft PR (Task 8).
- **Step scan:** each step has one command/test or one code unit with a checkable result.
- **Type consistency:** `Person`/`Member`/`Command` names and JSON fields match across store, handlers, client, and hooks; route paths match the design.
- **Review Focus:** non-member leak (Task 4), owner-only/last-owner/duplicate (Task 2, 4), first-opener race (Task 2), engine error mapping (Task 3), startup fail-fast/app-stack (Task 5), cross-worktree discipline (Task 8), command rendering (Task 3, 6).
- **Proportion:** the plan lists signatures and test names; bodies stay with the implementer.
