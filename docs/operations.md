# Operations

This page covers configuration, database migrations, deployment shape, storage,
encryption, backups, health, shutdown, and verification. The security design is
in [Security and encryption](SECURITY.md); the complete import/export procedure
is in the [operator runbook](runbooks/flowdoc-import-export.md).

## Environment variables

Every value is read at startup. Restart after changing configuration. The
canonical template is [`.env.example`](../.env.example); parsing and validation
live in [`packages/server/src/env.ts`](../packages/server/src/env.ts).

### Core

| Variable | Default | Notes |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` enables production guardrails. |
| `DATABASE_URL` | `postgres://lexical:lexical@localhost:5434/lexical` | Postgres connection string. |
| `REDIS_URL` | `redis://localhost:6379` | Redis transport and heartbeat; required for live collaboration. |
| `REDIS_PREFIX` | `hocuspocus` | Pub/sub key prefix; align every instance in a deployment. |
| `REDIS_SENTINELS` / `REDIS_NAME` | unset | Sentinel endpoints and master name for HA Redis. |
| `API_PORT` | `3000` | REST API port. |
| `COLLAB_PORT` | `1234` | Hocuspocus WebSocket port. |
| `WS_HEALTH_PORT` | `COLLAB_PORT + 1` | WebSocket readiness listener (`/ws/ready`). |
| `DRAIN_DELAY_MS` | `30000` | Time for the ingress to remove an instance after readiness fails. |
| `SHUTDOWN_TIMEOUT_MS` | `80000` | Hard stop bound; must exceed `DRAIN_DELAY_MS`. |
| `CORS_ORIGIN` | `http://localhost:5173` | Allowed browser origin. |
| `AUTO_MIGRATE` | `true` outside production, `false` in production | Apply pending SQL migrations before listening. |
| `ALLOW_PENDING_MIGRATIONS` | `false` | Non-production test override; refused when `NODE_ENV=production`. |
| `API_DOCS_ENABLED` | `true` | Serve `/openapi.json` and `/docs`. |
| `MIGRATIONS_DIR` | `migrations/` | Optional migration directory override. |
| `TEST_DATABASE_URL` | unset | Test-only database override. |

### Authentication

| Variable | Default | Notes |
| --- | --- | --- |
| `AUTH_MODE` | `jwt` | `dev` must be explicit and is refused in production. |
| `AUTH_ISSUER` | required in JWT mode | Expected `iss`. |
| `AUTH_AUDIENCE` | `lexical-collab` | Expected `aud`. |
| `AUTH_JWKS_URL` | unset | JWKS endpoint; one of this or `AUTH_PUBLIC_KEY_FILE` is required in JWT mode. |
| `AUTH_PUBLIC_KEY_FILE` | unset | PEM public key file. |
| `AUTH_SERVICE_TOKEN` | unset | Admin/service credential for buckets and cross-bucket moves; required in JWT mode unless collection routes are disabled. |
| `AUTH_DISABLE_COLLECTION_ROUTES` | `false` | Disable the deprecated flat `/api/documents` collection aliases. |

### Real app: Dex and the Go BFF

The real app reads [`.env.app.example`](../.env.app.example) over the normal
process environment. `app:dev` and `app:e2e` copy it to the gitignored `.env.app`
when that file is missing. In this workspace it points the Node services at the
showcase database and cache:

```dotenv
DATABASE_URL=postgres://lexical@127.0.0.1:55432/flowdoc_showcase
REDIS_URL=redis://127.0.0.1:6379
```

Do not start the Compose `db`/`redis` services for this setup; `app:dev` checks
these existing listeners and fails with a startup hint if either is unavailable.
The scripts derive their listeners and all API/BFF/collaboration/callback URLs
from `APP_API_PORT` (3000), `APP_COLLAB_PORT` (1234), `APP_WS_HEALTH_PORT`
(1235), `APP_BFF_PORT` (8088), and `APP_WEB_PORT` (5173). These values override
the fixed URLs inherited from `.env.app`; e2e-only settings such as its token
TTL and signing-key file are preserved. Put overrides in `.env.app` rather than
inline so the ordinary command stays `mise run app:dev`:

```dotenv
APP_API_PORT=3100
APP_COLLAB_PORT=1334
APP_WS_HEALTH_PORT=1335
APP_BFF_PORT=8188
APP_WEB_PORT=5273
```

`app:e2e` instead defaults to the same isolated set 3100, 1334, 1335, 8188, and
5273. Caller-provided `APP_*` values win, although a custom web callback must
also be registered in Dex.

It starts Dex with:

```bash
docker compose --profile app up -d dex   # alias: mise run app:dex-up
```

The managed app startup adds `--force-recreate` so Dex reloads its mounted OIDC
client configuration. The checked-in client accepts callbacks on 5173, 5273,
and 8088.

The Node API uses `AUTH_MODE=jwt`, `AUTH_ISSUER=http://localhost:8088`,
`AUTH_AUDIENCE=flowdoc`, and
`AUTH_JWKS_URL=http://localhost:8088/.well-known/jwks.json`. It lazily resolves
new signing keys from the BFF. `AUTH_SERVICE_TOKEN=dev-service-token` is a
**development-only placeholder** required to keep the flat `/api/documents`
list/create routes enabled; the BFF never sends it and instead mints scoped
user tokens. Set a real independent service credential outside this demo.

The BFF environment is:

| Variable | Real-app default | Purpose |
| --- | --- | --- |
| `BFF_ADDR` | `:8088` | Go HTTP listen address. |
| `BFF_PUBLIC_URL` | `http://localhost:8088` | Externally reachable BFF origin. |
| `BFF_ENV` | `development` | Local environment label in the example. |
| `BFF_COOKIE_NAME` | `flowdoc_sid` | HTTP-only session cookie name. |
| `BFF_SECURE_COOKIES` | `false` | Set true behind HTTPS outside local development. |
| `BFF_SESSION_TTL` | `8h` | Server-side session and cookie lifetime. |
| `BFF_SIGNING_KEY_FILE` | `../../.data/flowdoc-app-signing-key.pem` | Ed25519 private key, relative to `apps/flowdoc-app`. Keep it persistent to preserve token verification across restarts. |
| `BFF_ALLOW_EPHEMERAL_KEY` | `true` | Demo-only key creation: a missing key file is generated with mode 0600. Use provisioned key material and set false outside development. |
| `OIDC_ISSUER` | `http://localhost:5556/dex` | Dex discovery/issuer URL. Startup discovery is bounded to 30 seconds. |
| `OIDC_CLIENT_ID` | `flowdoc-web` | Public OIDC client registered in `docker/dex/config.yaml`. |
| `OIDC_CLIENT_SECRET` | empty | Empty for this public PKCE client. |
| `OIDC_REDIRECT_URL` | `http://localhost:5173/bff/callback` | Vite callback; `8088/bff/callback` is also registered for the embedded SPA. |
| `OIDC_SCOPES` | `openid,profile,email,offline_access` | Requested Dex scopes. |
| `FLOWDOC_ISSUER` / `FLOWDOC_AUDIENCE` | `http://localhost:8088` / `flowdoc` | Claims signed into downstream FlowDoc tokens; align with `AUTH_ISSUER`/`AUTH_AUDIENCE`. |
| `FLOWDOC_TOKEN_TTL` | `5m` | Short downstream-token lifetime. The managed e2e uses 90 seconds to exercise scheduled refresh. |
| `FLOWDOC_WEB_DIR` | `web/dist` | SPA directory served by non-embedded builds; ignored by `-tags embedspa`, which serves the embedded assets. |
| `API_UPSTREAM` | `http://localhost:3000` | Node REST API upstream for the authenticated BFF proxy. |
| `COLLAB_URL` | `ws://localhost:1234` | Browser-facing Hocuspocus URL. |
| `FLOWDOC_DEMO_BUCKET` / `FLOWDOC_DEMO_ROLE` | `default` / `owner` | Demo authorizer scope; not a production authorization model. |

The BFF has `/healthz` for liveness and `/.well-known/jwks.json` for the public
verification key. Browser REST and collaboration credentials are never supplied
by the caller: the session cookie authenticates the BFF, which exchanges it for
a scoped token. Sessions and in-flight OIDC logins are memory-only, so a BFF
restart requires a fresh Dex login. This is deliberate in the showcase, not
seamless recovery or a durable-session design.

Use `mise run app:dev` (fallback `npm run app:dev`) for Vite development, and
`mise run app:build` for `.data/flowdoc-app` with the SPA embedded via the
`embedspa` build tag. The temporary `internal/webassets/dist` copy is removed
after building and must not be committed.

The app stack publishes `templates/vendor-policy/1.0.0.yaml` at deployment
scope on start, immediately after `npm run db:migrate`. Publishing is
idempotent for an identical manifest (`ON CONFLICT DO NOTHING`), and
deployment-scoped templates are visible to every bucket's gallery. A publish
failure is non-fatal: the stack logs a `[stack] template publish failed`
warning and still starts, leaving the gallery empty with a hint to run
`npm run templates:publish` from the repository root.

### Encryption

| Variable | Default | Notes |
| --- | --- | --- |
| `ENCRYPTION_PROVIDER` | `local` in dev, `openbao` in production | `local` is refused in production. |
| `ENCRYPTION_DEV_KEY` | unset | Base64 32-byte AES-256 master key for local development. Generate with `openssl rand -base64 32`. |
| `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT` | `false` | Non-production migration window only; refused in production. |
| `OPENBAO_ADDR` | unset | OpenBao address; required for `openbao`. |
| `OPENBAO_TOKEN_FILE` | unset | Preferred token source. |
| `OPENBAO_TOKEN` | unset | Inline token; local development only. |
| `OPENBAO_ALLOW_HTTP` | `false` | Plaintext OpenBao is refused in production. |
| `OPENBAO_TRANSIT_MOUNT` | `transit` | Transit secrets engine mount. |
| `OPENBAO_DOCUMENT_KEY` | `lexical-documents` | Transit key name. |
| `OPENBAO_TIMEOUT_MS` | `5000` | OpenBao request timeout. |
| `OPENBAO_CA_FILE` | unset | Optional PEM CA bundle for a private certificate. |

### Asset storage

| Variable | Default | Notes |
| --- | --- | --- |
| `STORAGE_PROVIDER` | `local` in dev, `s3` in production | `local` is refused in production. |
| `ASSET_LOCAL_DIR` | `.data/assets` | Local ciphertext directory. |
| `ASSET_MAX_BYTES` | `10485760` (10 MiB) | Hard maximum 15 MiB. |
| `ASSET_MAX_PIXELS` | `40000000` | Decoded image pixel cap. |
| `S3_ENDPOINT` | unset | Absolute `http://` or `https://` URL. |
| `S3_REGION` | `us-east-1` | S3 region. |
| `S3_BUCKET` | required for `s3` | Private bucket. |
| `S3_ACCESS_KEY_ID` | required for `s3` | Access key. |
| `S3_SECRET_ACCESS_KEY` | required for `s3` | Secret key. |
| `S3_FORCE_PATH_STYLE` | `true` | SeaweedFS/MinIO usually need path-style addressing. |
| `S3_AUTO_CREATE_BUCKET` | `false` | Provision the bucket at startup. |

### Translation and export

| Variable | Default | Notes |
| --- | --- | --- |
| `TRANSLATION_PROVIDER` | empty | `mock`, `http`, or empty. Empty uses `http` when `TRANSLATION_API_URL` is set, otherwise `mock`. |
| `TRANSLATION_API_URL` | unset | HTTP provider endpoint. |
| `TRANSLATION_API_KEY` | unset | Optional bearer token for the provider. |
| `TRANSLATION_TIMEOUT_MS` | `15000` | Provider timeout. |
| `ANCHOR_EXPORT_REFS` | `false` | Export host-anchor refs as `[label](anchor:<type>:<ref>)` instead of label-only Markdown. |

`.flowdoc` import/export limits (`FLOWDOC_*`) are documented in
[API — Limits](API.md#limits-idempotency-and-quotas) and the
[import/export runbook](runbooks/flowdoc-import-export.md#configuration-and-capacity-d3).
They are positive integers read at startup; restart after changing them.

### Production guardrails

Startup fails closed when:

- `AUTH_MODE=dev` and `NODE_ENV=production`.
- `ALLOW_PENDING_MIGRATIONS=true` in production.
- `ENCRYPTION_PROVIDER=local` in production.
- `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=true` in production.
- `OPENBAO_ALLOW_HTTP=true` in production.
- `STORAGE_PROVIDER=local` in production.
- JWT mode lacks `AUTH_ISSUER`, a verification key, or a service token (unless
  collection routes are disabled).
- S3 mode lacks the bucket or credentials.
- The local encryption key does not decode to exactly 32 bytes.

## Migrations

Schema changes are versioned SQL files in [`migrations/`](../migrations).
There are no ORM-generated migrations.

```bash
npm run db:migrate             # apply pending migrations
npm run db:migrate:status      # applied, pending, checksum drift
npm run db:migrate:create -- add_widgets
npm run db:migrate:down -- 2   # development only
npm run db:migrate:ci          # CI wrapper
```

Rules:

- Migrations run in filename order (`0001_...`, `0002_...`).
- Each file has a checksum recorded in `schema_migrations`. Editing an applied
  file is checksum drift and stops startup; add a forward migration instead.
- A Postgres advisory lock prevents concurrent migration runners.
- Production policy is **forward-fix**. `db:migrate:down` is refused when
  `NODE_ENV=production`.
- `db:migrate:status` exits non-zero when migrations are pending or drifted, so
  it works as a readiness gate.
- Startup behaviour:
  - `AUTO_MIGRATE=true`: apply pending files, then listen.
  - `AUTO_MIGRATE=false`: check status; pending or drifted schema stops startup
    with an instruction to run `npm run db:migrate`.
  - `ALLOW_PENDING_MIGRATIONS=true` is a non-production test convenience.

The current migration set covers the baseline, bucket/key expansion and
constraints, FlowDoc transfer/concurrency tables, audit indexes, templates,
document workflow, comment blocking events, lifecycle sequences, and template
sections.

## Deployment shape

The shipped server is **one process** with:

- an Express HTTP listener on `API_PORT`,
- a Hocuspocus WebSocket listener on `COLLAB_PORT`,
- a WebSocket readiness listener on `WS_HEALTH_PORT`,
- Redis pub/sub clients plus the heartbeat fence,
- a Postgres health monitor and the readiness gate,
- an in-process `HistoryRecorder` with timers,
- an in-process per-document DEK cache,
- an in-process FlowDoc import janitor,
- one Postgres pool.

Startup order: validate encryption and storage configuration, prepare the
database (migrate or check), start Hocuspocus, start the HTTP API and WS health
listener, start the import janitor, then admit traffic once Postgres and Redis
are healthy. If encryption, storage, or the schema is invalid, the process
exits before accepting traffic.

### Multi-instance status

Single-region **multi-instance** is shipped. Any instance may host any
document: live rooms are shared through Redis pub/sub fan-out with no affinity
routing. Postgres advisory locks are the write authority for snapshots,
history, and agent writes. The Redis heartbeat and Postgres health monitor
drive readiness, and unhealthy instances fence collaboration sockets (1013)
until the dependency recovers.

See the [multi-instance operations runbook](runbooks/multi-instance-operations.md),
the [design](superpowers/specs/2026-12-06-multi-instance-deployment-design.md),
and the [proof report](superpowers/reviews/2026-12-06-multi-instance-proof.md).
[ADR 0020](adr/0020-single-region-document-affinity.md) is retained as the
fallback model. Multi-region active-active is out of scope, and the initial
three-VM phase is capacity-degraded for a full data-centre failure until each
DC is sized for the whole load.

### Health and readiness

| Endpoint | Behaviour |
| --- | --- |
| `GET /api/health` | Pure liveness: returns `{ok: true}` without touching dependencies. |
| `GET /api/ready` | Readiness for API traffic: Postgres, migrations, and drain state. |
| `GET /ws/ready` (WS health port) | Readiness for new WebSocket rooms: the API checks plus Redis heartbeat and fence recovery. |
| `GET /api/auth/config` | Public auth mode. |

`/api/health` is deliberately dependency-free so a restart is not masked by a
healthy process. `/api/ready` fails while Postgres, migrations, or drain state
are unhealthy; `/ws/ready` also fails without the Redis heartbeat. Use the
readiness endpoints for ingress admission and `/api/health` for liveness.

### Shutdown and drain

On `SIGINT` or `SIGTERM` the server:

1. Flips readiness to false and waits `DRAIN_DELAY_MS` for the ingress to
   remove the instance.
2. Closes the HTTP and WS-health listeners.
3. Flushes pending Hocuspocus stores, closes remaining collaboration sockets
   with 1012 (service restart), and destroys the Hocuspocus server.
4. Flushes coalesced history, ends the Postgres pool, and exits 0.
5. A `SHUTDOWN_TIMEOUT_MS` watchdog exits 1 if any step stalls; it must stay
   above `DRAIN_DELAY_MS`.

Point the ingress readiness probe at `/api/ready` (and `/ws/ready` for
WebSocket admission) so the drain window has an effect. The Hocuspocus store
debounce is at most 5 s; the drain delay is the orchestration window, not a
data-loss window.

## Storage and encryption

FlowDoc encrypts document state, history, and assets at rest with envelope
encryption:

- Each document has a random 32-byte DEK.
- The DEK is wrapped by the configured key provider (local AES-256-GCM in
  development, OpenBao Transit in production).
- Document state and history snapshots are encrypted with the DEK and
  authenticated with a context string.
- Each asset rendition has its own DEK; the object store holds only ciphertext.
- Reads go through the authenticated asset proxy, which returns decrypted bytes
  with `Cache-Control: private` and a SHA-256 `ETag`.

Local development:

```dotenv
ENCRYPTION_PROVIDER=local
ENCRYPTION_DEV_KEY=<openssl rand -base64 32>
STORAGE_PROVIDER=local
ASSET_LOCAL_DIR=.data/assets
```

Production:

```dotenv
ENCRYPTION_PROVIDER=openbao
OPENBAO_ADDR=https://bao.example.com
OPENBAO_TOKEN_FILE=/run/secrets/openbao-token
STORAGE_PROVIDER=s3
S3_ENDPOINT=https://s3.example.com
S3_BUCKET=flowdoc-assets
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

Operational rules:

- Back up OpenBao/key material and the S3 bucket. A Postgres backup without the
  key material cannot decrypt document state.
- Keep the S3 bucket private. The application is the only reader.
- Do not enable `OPENBAO_ALLOW_HTTP` in production.
- Do not enable `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT` in production. Run the
  encryption migration instead: `npm run migrate:encryption`.
- Rotate keys through the provider's supported procedure, not by deleting rows.
- A deleted asset is crypto-shredded: the row is removed first, then the
  ciphertext object.

See [Security and encryption](SECURITY.md) for the threat model and detailed
key handling.

## Backups and disaster recovery

There are two complementary layers.

### Platform backups

Back up:

1. **Postgres** — documents, history, templates, comments, sign-offs, audit
   rows, and addresses. Use your platform's PITR or `pg_dump`/`pg_restore`
   procedure.
2. **OpenBao / key material** — without the wrapping keys, encrypted rows are
   unreadable.
3. **Object storage** — asset ciphertext, even though it is encrypted. Losing
   the objects loses the images.

Test restoration into an isolated environment. A database restore without the
matching key material is not a restore.

### Document-level portability

`.flowdoc` archives are the document-level backup/interchange format:

- `profile=archive` requires document `owner`, includes comments and optionally
  history, and is the backup profile.
- `profile=content` requires `read`, strips comment mark ids, and is the
  template/interchange profile.
- Exported archives are **plaintext ZIPs**. Encryption at rest does not protect
  the downloaded file. Store them only in approved encrypted storage.
- Import always creates a new document with new document/asset/comment/reply
  ids. Block ids are preserved and references are remapped.
- Import is quota-limited and idempotent with `Idempotency-Key`; see the
  [runbook](runbooks/flowdoc-import-export.md).

`includeHistory=true` with a `content` export is `400 InvalidProfileOption`.
Archive exports are owner-only even when history is omitted because they include
bulk comment and asset egress.

Run the quarterly restore drill from the runbook:

```bash
COLLAB_API_URL=http://127.0.0.1:3000 AUTH_MODE=dev \
  node scripts/flowdoc-smoke.mjs --drill
```

Use a disposable database. The drill creates, exports, deletes, imports, and
verifies content, comments, and image bytes, then cleans up. It consumes the dev
actor's import/export quota.

## Verification

Useful gates, from lightest to heaviest:

```bash
npm run typecheck
npm test
npm run build
npm run docs:mcp:check
```

Executable smokes (expect the normal dev server and, for `smoke:mcp`, a mock
translation provider):

```bash
npm run smoke:collab
npm run smoke:history
npm run smoke:crypto
npm run smoke:flowdoc
npm run smoke:mcp
npm run smoke:translation
```

The real app has a separate managed proof:

```bash
mise run app:test   # Go BFF + @flowdoc/app-web tests
mise run app:e2e    # starts and always stops Node/BFF/Vite children
```

`app:e2e` defaults to isolated ports 3100, 1334, 1335, 8188, and 5273, and
fails instead of stopping an unrelated process if one is busy.
It uses a dedicated temporary signing key and a 90-second FlowDoc token TTL.
The Playwright proof covers Dex login,
document creation, two-tab live sync, a scheduled in-place token refresh, and a
second edit. It then stops the BFF, deletes only its e2e key, restarts with a
new key, performs a fresh login in the same browser context, reopens the same
document in two tabs, and requires a third edit to synchronize. Acceptance of
the newly signed REST/collaboration tokens proves the Node server's JWKS
refetch. The e2e deliberately does **not** claim old sessions survive a BFF
restart. Browser failures print both pages' observed text. Postgres, Redis, and
Dex are shared infrastructure; the script leaves them running and removes only
processes and the key file it owns.

The original self-contained browser suite starts an isolated stack:

```bash
npm run e2e
```

It uses a separate Docker Compose project (`lexical-e2e`) with Postgres on
5435, OpenBao on 8201, and SeaweedFS S3 on 8333, starts the API on 3100 and web
on 5273, runs the Playwright suite, and tears everything down. It proves
document encryption with OpenBao, per-asset DEKs, ciphertext-only S3 objects,
the authenticated asset proxy, and role enforcement.

Useful variants:

```bash
npm run e2e:infra:up
npm run e2e:infra:down
npm run e2e:playwright
E2E_EXTERNAL=1 WEB_URL=http://localhost:5173 npm run e2e
E2E_KEEP_STACK=1 npm run e2e
```

## Logging and monitoring

The server logs startup, migration, and shutdown messages to stdout/stderr. It
does not ship a metrics endpoint at this revision. Monitor:

- `GET /api/health` liveness and `GET /api/ready` / `/ws/ready` readiness,
- process restarts and startup errors,
- Postgres connection and migration status,
- Hocuspocus connection counts and reconnect rate (from your proxy or logs),
- import/export `429`/`503` rates and `Retry-After`,
- OpenBao and S3 errors,
- disk usage for `.data/assets` when using local storage.

Use structured log collection from the container/platform; do not log tokens,
authorization headers, archive contents, or decrypted asset bytes.
