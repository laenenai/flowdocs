# Getting started

This guide takes a clean machine to a running FlowDoc stack, a first document,
a published template, and an embedded editor. Every command runs from the
repository root.

## Prerequisites

| Requirement | Why |
| --- | --- |
| Node.js **22 or newer** | The workspace declares `"engines": {"node": ">=22"}`. |
| npm 10+ | Workspaces, `npm run <script> -- <args>`, and lockfile installs. |
| Docker with Compose | The local Postgres 16 container and the real app's Dex sidecar. You can use your own Postgres instead. |
| Go **1.27** | Building and running the real app's Go BFF. Not needed for the sandbox alone. |
| `openssl` | Generating a local 32-byte encryption key. |
| A modern browser | The sandbox and editor are browser-only. |

Node 22 is also available through [mise](https://mise.jdx.dev/) using the
checked-in `mise.toml`.

## 1. Install

```bash
npm install
```

The repository is an npm workspace with five packages:

| Path | Package | Role |
| --- | --- | --- |
| `packages/server` | `@lexical-collab/server` | REST API, Hocuspocus WebSocket server, Postgres persistence |
| `packages/react` | `flowdoc` | Reusable `<CollaborativeEditor>` and related components |
| `packages/mcp` | `@lexical-collab/mcp` | stdio MCP server backed by the HTTP API |
| `apps/web` | `@lexical-collab/web` | Vite sandbox that consumes the React package |
| `apps/flowdoc-app/web` | `@flowdoc/app-web` | Real Vite/React application; its Go BFF lives in the parent directory |

## 2. Create the local environment

```bash
cp .env.example .env
```

For local development, edit `.env` and set **at minimum**:

```dotenv
AUTH_MODE=dev
ENCRYPTION_PROVIDER=local
ENCRYPTION_DEV_KEY=<base64 32-byte key>
TRANSLATION_PROVIDER=mock
```

Generate the key with:

```bash
openssl rand -base64 32
```

Why these values:

- `AUTH_MODE=dev` lets the sandbox and local API run without a host JWT issuer.
  Dev mode is refused when `NODE_ENV=production`; production must use
  `AUTH_MODE=jwt`.
- `ENCRYPTION_PROVIDER=local` uses a development-only AES-256-GCM master key.
  It is refused in production; production must use OpenBao.
- `ENCRYPTION_DEV_KEY` must decode to exactly 32 bytes. A missing or malformed
  key fails at startup.
- `TRANSLATION_PROVIDER=mock` makes translation work without an external
  provider. It prefixes each block with `[<language>]`.

The default `DATABASE_URL` is:

```dotenv
DATABASE_URL=postgres://lexical:lexical@localhost:5434/lexical
REDIS_URL=redis://localhost:6379
```

Postgres is exposed on host port **5434** because 5433 is often already taken
by another local container. The container itself still listens on 5432. Redis
is exposed on **6379** and is required for live collaboration and readiness;
`npm run up` starts both containers.

The local asset store uses `.data/assets` and needs no S3 bucket.

> **Production:** do not copy these local values. See
> [Operations](operations.md#environment-variables) and
> [Security](SECURITY.md) for the JWT, OpenBao, and S3 settings.

## 3. Start Postgres and Redis, then run migrations

```bash
npm run up
npm run db:migrate
```

With `mise`, `mise run up` does the first line. `npm run up` starts the `db`
and `redis` services from `docker-compose.yml` and waits for their health
checks. `db:migrate` applies the versioned SQL files in `migrations/`. In
development the server also auto-applies pending migrations at startup, so the
explicit migration command is mainly a preflight check.

Useful dependency commands:

```bash
npm run db:migrate:status   # applied, pending, and checksum-drift state
npm run down                # stop Postgres and Redis
npm run db:reset            # destroy the Postgres volume, then start fresh
```

`db:reset` is destructive. Use it only for local development.

Migration behaviour:

- Dev and test default `AUTO_MIGRATE=true`, so the server applies pending files
  at startup.
- Production defaults `AUTO_MIGRATE=false`. Run `npm run db:migrate` before
  rollout, or set `AUTO_MIGRATE=true` deliberately.
- A stale schema or checksum drift stops startup with an instruction. Never
  edit an applied migration; add a forward migration.

Full details: [Operations — migrations](operations.md#migrations).

## 4. Run the stack

```bash
npm run dev
```

This starts the API and the Vite sandbox together. With `mise`, `mise run dev`
starts the dependencies first and then does the same thing. You can also run
the processes separately:

```bash
npm run dev:server   # API + Hocuspocus
npm run dev:web      # Vite only
```

| Service | URL / port |
| --- | --- |
| Sandbox | <http://localhost:5173> |
| REST API | <http://localhost:3000> |
| Swagger UI | <http://localhost:3000/docs> |
| OpenAPI document | <http://localhost:3000/openapi.json> |
| API discovery | <http://localhost:3000/api> |
| Hocuspocus WebSocket | `ws://localhost:1234` |
| WebSocket health | <http://localhost:1235/ws/ready> |
| Redis | `localhost:6379` |
| Postgres (host) | `localhost:5434` |

Check the API is alive:

```bash
curl -s http://localhost:3000/api/health
# {"ok":true}
```

`/api/health` is a pure liveness check; it does not touch dependencies, so a
restart is never masked by a healthy process. Readiness is separate:

- `/api/ready` covers Postgres, migrations, and drain state.
- `/ws/ready` (on `WS_HEALTH_PORT`) additionally requires the Redis heartbeat,
  because live rooms cannot be hosted without fan-out.

```bash
curl -s http://localhost:3000/api/ready
curl -s http://localhost:1235/ws/ready
```

### Real app alternative: Dex + Go BFF

The real app uses the same API, Hocuspocus, Postgres, and Redis services but
puts a Go backend-for-frontend between the browser and FlowDoc. The browser
uses same-origin `/bff/*` and `/api/*` requests. The BFF performs the OIDC code
flow with Dex, stores the session server-side, proxies REST requests with a
server-minted token, and issues per-document collaboration tokens. The Node
server verifies those tokens against the BFF's
`/.well-known/jwks.json` endpoint.

For this workspace, start the showcase Postgres at `127.0.0.1:55432` (database
`flowdoc_showcase`) and Redis at `127.0.0.1:6379` first. Unlike `mise run dev`,
the real-app command does not start the Compose `db`/`redis` services. Go 1.27
and Docker are required; Node 22/npm 10 remain required for the API and SPA.

```bash
cp .env.example .env         # if not already created above
cp .env.app.example .env.app # scripts also auto-copy this when missing
mise run app:dev             # fallback: npm run app:dev
```

The command checks Postgres/Redis, starts Dex with the Compose `app` profile,
waits up to 30 seconds for discovery, migrates the database, and starts the API,
BFF, and Vite. Open <http://localhost:5173> and sign in with either dev-only
account: `demo@flowdoc.local` / `flowdoc-demo` or `ada@flowdoc.local` /
`flowdoc-ada`. Both get the same demo bucket and role. Use a separate browser
profile or incognito window to hold two sessions at once. Dex is at
<http://localhost:5556/dex> and the BFF at <http://localhost:8088>. Ctrl+C stops
the three app process trees but leaves the shared Dex container running.

The app start also publishes the bundled Vendor policy template
(`templates/vendor-policy/1.0.0.yaml`) at deployment scope once migrations
finish. The app's Documents page therefore has **New from template**, which
offers the sectioned vendor-policy document in the gallery.

The BFF intentionally uses an in-memory session store. Restarting it invalidates
existing sessions and requires signing in again. The sandbox path (`npm run
dev`) remains available, but stop its Vite server before using the real app (or
vice versa), since both default to port 5173.

## 5. Create your first document

### In the sandbox

1. Open <http://localhost:5173>.
2. Create a new document from the document list.
3. Open the same document URL in a second browser window to see live text,
   presence, and remote cursors.

The sandbox mints a short-lived dev token through `POST /api/dev/token`. In
`AUTH_MODE=dev`, requests without a token fall back to the built-in dev user.

### Through the API

In dev mode with the wildcard fallback:

```bash
curl -s http://localhost:3000/api/buckets/default/documents \
  -H 'Content-Type: application/json' \
  -d '{"title":"My first document"}' | jq .
```

The response is a `DocumentSummary` with an `id`, `bucket`, `key`, `address`,
`title`, and timestamps. The `id` is also the Hocuspocus room name you pass to
the editor as `documentId`.

With a scoped token, send `Authorization: Bearer <token>`. See
[HTTP API and authentication](http-api.md).

## 6. Publish your first template

Templates are authored as YAML (or JSON), validated, and published as immutable
versions. Publishing is available through the operations CLI or the authorized
HTTP authoring route (`POST /api/templates`).

Validate without touching the database:

```bash
npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
```

Publish the example as a deployment-wide template:

```bash
npm run templates:publish -- templates/vendor-policy/1.0.0.yaml --scope deployment
```

Or publish it only into a bucket:

```bash
npm run templates:publish -- templates/vendor-policy/1.0.0.yaml --scope bucket --bucket default
```

Expected output is the template identity and scope, for example:

```text
vendor-policy 1.0.0 deployment
```

Publishing is idempotent for an identical manifest and rejected if the same
`id@version` is republished with different content. To change a template,
publish a new version.

Now create a document from it. In the sandbox, open **Templates** and choose
**Create document**; or call the canonical bucket route:

```bash
curl -s http://localhost:3000/api/buckets/default/documents \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "Vendor review",
    "templateId": "vendor-policy",
    "templateVersion": "1.0.0",
    "locale": "en"
  }' | jq .
```

Omit `templateVersion` to pin the latest published version. Omit `locale` to
use the template's `defaultLocale`. The manifest also supports Arabic:

```bash
curl -s http://localhost:3000/api/buckets/default/documents \
  -H 'Content-Type: application/json' \
  -d '{
    "title": "مراجعة المورد",
    "templateId": "vendor-policy",
    "templateVersion": "1.0.0",
    "locale": "ar"
  }'
```

The template reference explains every field and both schema versions:
[Template reference](templates.md).

## 7. Embed the editor

The `flowdoc` package is not published to npm at this revision. Use it from the
workspace (as `apps/web` does), or pack/publish it with
[the release runbook](runbooks/release-packages.md):

```bash
npm pack -w flowdoc --dry-run   # inspect the tarball
npm pack -w flowdoc             # produces flowdoc-0.1.0.tgz
```

A minimal host:

```tsx
import {CollaborativeEditor} from 'flowdoc';

export function DocumentScreen({
  documentId,
  token,
}: {
  documentId: string;
  token: string;
}) {
  return (
    <CollaborativeEditor
      documentId={documentId}
      collabUrl="ws://localhost:1234"
      accessToken={token}
      user={{name: 'Alice', color: '#2563eb'}}
      placeholder="Start writing…"
      onStatusChange={(status) => console.log(status)}
      onError={(error) => console.error(error)}
    />
  );
}
```

The editor owns the Y.Doc, Hocuspocus provider, awareness, cursors, toolbar,
presence, and optional comments/translation. It does **not** create documents,
mint tokens, own routing, or fetch a document list.

For local development in `AUTH_MODE=dev`, `accessToken` may be omitted and the
server falls back to a dev actor. Production hosts must mint a short-lived,
document-scoped JWT and pass it as `accessToken`.

The full prop table and feature guide is [Editor guide](editor.md).

## 8. Next steps

| Goal | Guide |
| --- | --- |
| Learn the model before authoring | [Concepts and architecture](concepts.md) |
| Author a real template | [Template reference](templates.md) |
| Turn on comments, mentions, images, anchors, translation | [Editor guide](editor.md) |
| Call the API from a backend | [HTTP API and authentication](http-api.md) |
| Connect Claude or another MCP host | [MCP guide](mcp.md) |
| Deploy safely | [Operations](operations.md) |
| Something failed | [Troubleshooting](troubleshooting.md) |

## Verify the installation

The repository ships executable checks. They are optional for a docs-only or
first-run setup, but they prove the stack:

```bash
npm run typecheck
npm test
npm run build
npm run smoke:collab      # two clients, persistence, room auth
npm run smoke:history     # actor attribution, preview, restore
npm run smoke:flowdoc     # import/export round trip and tamper rejection
npm run smoke:mcp         # MCP tools over stdio
```

The smoke scripts expect the normal dev server (and, for `smoke:mcp`, a mock
translation provider) to be running. `npm run e2e` is self-contained and starts
its own isolated Postgres, OpenBao, and SeaweedFS stack; it is heavier and is
documented in [Operations — verification](operations.md#verification).
