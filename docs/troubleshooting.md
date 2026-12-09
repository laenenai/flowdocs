# Troubleshooting

Start with the exact error and the layer that produced it. Most local failures
are configuration, a stale schema, or an authorization scope.

## First diagnostics

```bash
# Is Postgres up and healthy?
docker compose ps

# Is the API process alive, and are its dependencies ready?
curl -s http://localhost:3000/api/health
curl -s http://localhost:3000/api/ready

# Is the schema current?
npm run db:migrate:status

# What auth mode is the server using?
curl -s http://localhost:3000/api/ready

# Is the generated MCP reference stale?
npm run docs:mcp:check
```

Check the server terminal first. Startup errors are explicit and fail closed;
they usually name the exact environment variable or migration.

## Server will not start

### `AUTH_ISSUER is required`

The server always verifies JWTs. For local development, `mise run dev` wires
Dex and the BFF JWKS. For a standalone API, set `AUTH_ISSUER`, `AUTH_AUDIENCE`,
and exactly one of `AUTH_JWKS_URL` / `AUTH_PUBLIC_KEY_FILE` (both or neither is
a startup error).

### `ENCRYPTION_DEV_KEY must decode to exactly 32 bytes`

Generate a fresh key:

```bash
openssl rand -base64 32
```

Put it in `.env` as `ENCRYPTION_DEV_KEY=...`. Do not reuse a truncated or
passphrase value.

### `ENCRYPTION_PROVIDER=local is not allowed when NODE_ENV=production`

Production must use OpenBao:

```dotenv
ENCRYPTION_PROVIDER=openbao
OPENBAO_ADDR=https://bao.example.com
OPENBAO_TOKEN_FILE=/run/secrets/openbao-token
```

The same rule applies to `STORAGE_PROVIDER=local`: production must use S3.

### `S3_BUCKET is required when STORAGE_PROVIDER=s3`

Set `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`. If you use a
custom endpoint, `S3_ENDPOINT` must be an absolute `http://` or `https://` URL.

### Startup refuses a retired dev-auth variable

The error names the removed mode/token/unsafe variable and its replacement.
Delete it from the environment. Configure `AUTH_ISSUER`, `AUTH_AUDIENCE`, and
exactly one key source, and mint service administration with
`mise run token -- --service --admin`.

## Database and migrations

### `ECONNREFUSED 127.0.0.1:5434`

Postgres is not running, or it is on a different port.

```bash
npm run up
docker compose ps
```

The local container maps host port **5434** to container port 5432. If you use
your own Postgres, update `DATABASE_URL`.

### Redis connection refused / readiness stays false

Live collaboration and readiness need Redis on `REDIS_URL` (default
`redis://localhost:6379`).

```bash
npm run up
docker compose ps redis
docker exec lexical-redis-1 redis-cli ping
```

If you run your own Redis, set `REDIS_URL` (and `REDIS_PREFIX` when several
deployments share it) before restarting the server.

### `Database migrations are pending (...)`

```bash
npm run db:migrate
```

In production, run this before rollout or set `AUTO_MIGRATE=true` deliberately.
`ALLOW_PENDING_MIGRATIONS=true` is a non-production test override and is refused
in production.

### `Database migration checksum drift: ...`

An already-applied migration file was edited. Restore the original file or add a
new forward migration. Do not edit applied migrations, and do not delete rows
from `schema_migrations` to “fix” it.

### `db:migrate:down` refuses to run

It is a development tool and is refused when `NODE_ENV=production`. Production
policy is forward-fix.

## Collaboration connection

### The editor says `disconnected` or cannot connect

Check, in order:

1. The Hocuspocus server is listening: `ws://localhost:1234` in dev.
2. `collabUrl` points at the WebSocket port, not the HTTP API port.
3. Your reverse proxy forwards WebSocket upgrades (`Upgrade` and `Connection`
   headers) to the Hocuspocus port.
4. The token is valid and scoped to the document's current bucket/key.
5. `CORS_ORIGIN` includes the browser origin.
6. The document exists and has not moved. Moving a document closes live
   connections; clients must reconnect at the new address.

### Edits are rejected but reads work

The connection is read-only. The token's base role plus verified tree grants do
not resolve `edit` on any section of the pinned tree. Check the token role and
`treeGrants` claim. Hocuspocus sets `connection.readOnly = true` when the actor
cannot edit any section.

### A section is read-only in the editor

The tree requirements projection reports `edit: false` for that section, or the
snapshot's node capabilities omit `edit`. The editor refuses content edits and
structural moves. This is expected policy, not a bug. Check the pinned tree ACL,
the token role, and the placement-level ACL narrowing.

### `404 NoSuchKey` for a document you can see elsewhere

The token's bucket/prefix does not contain the document's current address.
Out-of-scope ids deliberately return 404 so a token cannot probe other buckets.
Mint a token with the right `bucket`, `prefix`, or `doc` claim.

## Templates

### `404 TemplateNotFound`

The template is not visible to the caller's bucket, or the id/version is wrong.

```bash
curl -s 'http://localhost:3000/api/templates?bucket=default'
```

Deployment-scoped templates are visible everywhere. Bucket-scoped templates are
visible only in their bucket. Publish with the intended scope:

```bash
npm run templates:publish -- templates/tree-starter/1.0.0.yaml --scope deployment
# or
npm run templates:publish -- templates/tree-starter/1.0.0.yaml --scope bucket --bucket default
```

### `TemplateVersionExists` on publish

The same `id@version` already exists with different content. Templates are
immutable. Bump `version` and publish again. Republishing the exact same manifest
is idempotent.

### `TemplateUnavailable` when opening a document

The document is pinned to a template version that no longer exists or cannot be
parsed. Do not delete template rows that documents reference. Restore the
version or restore the database.

### Validation error with a path

The path points at the field to fix:

```text
$.sectionTypes.overview.blocks[0].type: unsupported block type "heading2"
$.sectionTypes.overview.checks[1].block: check "budget_rows" targets unknown block "budget"
$.tree.root.children[0].type: placement type "details" is not a declared section type
```

Run the validator directly for a clean error:

```bash
npm run templates:validate -- templates/your-template.yaml
```

Common causes:

- unquoted `version` (`1.0` is a YAML number; quote it),
- a missing `blocks` or `checks` array on a section type,
- a check that targets a block key the section type does not own,
- a placement whose `type` is not a declared section type,
- duplicate placement keys,
- more than one node for a `presence: required` placement,
- a `lockOverrideRoles` entry that is not an ACL role with `edit` capability.


## Locks

### `409 BlockLocked` / editor refuses edits

The block is `readonly` and currently locked. Read the tree requirements
projection and check the section block's `canUnlock`:

```bash
curl -s http://localhost:3000/api/documents/$DOC/tree/requirements \
  | jq '.sections[].blocks[] | {blockId, readonly, locked, canUnlock}'
```

Unlock with a caller that has section `edit` plus `manage_tree` or the section
type's override role:

```bash
curl -s -X POST \
  http://localhost:3000/api/documents/$DOC/tree/sections/$NODE/blocks/$BLOCK/lock \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"locked":false,"reason":"Legal approved an edit"}'
```

If `canUnlock` is false, the caller's role cannot unlock that section. Ask an
owner or a role named in the section's `lockOverrideRoles`.

### `409 NotReadonly`

The block is not a `readonly` block, so it has no lock to change. Only template
`readonly` blocks participate.

### `409 LockedBlockRestore`

History restore would overwrite a currently locked block. Unlock the named
blocks first. Unlocking is audited; the restore path does not bypass it.

### `changedSinceAcceptance` is true

A lock or unlock happened after the acceptance. Lock state is outside the
content digest, so the projection flags it explicitly. Review the change and
accept again if appropriate.

## Review and acceptance

### `409` with a stale section digest or tree version

The section or tree changed after you read the projection. Re-read
`GET /api/documents/:id/tree/requirements` and the tree snapshot, take the new
section digest and `treeVersion`, and retry. Do not reuse stale values.

### `409 RequirementsNotMet`

Submit is missing a required block or a blocking check is failing. The error
identifies the section and the failing requirements.

### `403 SelfApproval`

The caller is the submitter or the section's last editor. Use a different
reviewer principal. A service token that creates a tree must send
`author: {id, name}` so the self-approval check compares against the real
author.

### The section is `changed` after I edited it

That is expected. An edit after submit makes the submission digest stale, and
`changed` is recorded durably. Undoing back to the submitted bytes does not
restore acceptance. Resubmit and accept again.

### Tree accept is rejected

Tree accept requires every required section to be `accepted` and to pass every
blocking check. Return or reopen the failing sections first.

## Comments

### `403` when creating or resolving comments

The role lacks `comment` (creating/replies) or `review` (marking/clearing a
blocking thread). Check the base role and the pinned tree grant. If you only want
to hide the UI, set `comments.canComment = false`; the server still enforces.

### Comments do not appear

- Is the `comments` prop configured?
- Does the adapter `baseUrl` point at the API origin?
- Does the `headers` callback return a valid bearer token?
- Does the document id match the room?

The editor stores only the thread id as a mark. Thread bodies live in the
adapter; a failure to list threads is an adapter/API problem, not a Yjs problem.

## Translation

### `404` when reading a translation

The language has no cached snapshot yet. Create it:

```bash
curl -s -X POST http://localhost:3000/api/documents/$DOC/translations/ar \
  -H 'Authorization: Bearer <token>' \
  -H 'Content-Type: application/json' \
  -d '{"sourceLanguage":"en"}'
```

The side-by-side pane loads the cache on first sync and calls `POST` when you
press **Translate** or when a later edit is translated in Live mode.

### `Unknown TRANSLATION_PROVIDER`

Use `mock`, `http`, or leave it empty. Empty uses `http` when
`TRANSLATION_API_URL` is set; otherwise it uses `mock`.

### HTTP provider fails

Check `TRANSLATION_API_URL`, `TRANSLATION_API_KEY`, and
`TRANSLATION_TIMEOUT_MS`. The provider must return
`{segments: [{blockId, markdown}]}`. A provider failure leaves the previous
snapshot intact.

## Images and assets

### `413 PayloadTooLarge`

The upload exceeds `ASSET_MAX_BYTES` (default 10 MiB, hard maximum 15 MiB).
Reduce the file or raise the limit deliberately and restart.

### `415 UnsupportedMedia`

Only JPEG, PNG, WebP, AVIF, and GIF are accepted. SVG is rejected. Check that
the `Content-Type` is an `image/*` type the server supports.

### Images render as “unavailable”

The `assets` prop is missing, or its `fetch` adapter cannot authenticate. Without
an adapter, existing image nodes still render as placeholders. Check the asset
proxy credentials and the document id.

## MCP

### `npm run docs:mcp:check` fails

The generated reference drifted:

```bash
npm run docs:mcp
git add docs/mcp-tools.json
```

Do not hand-edit `docs/mcp-tools.json`.

### MCP tools return `ECONNREFUSED`

Set `COLLAB_API_URL` to a reachable API origin. The MCP server has no database
connection of its own.

### “multiple buckets are visible; pass bucket”

Set `COLLAB_BUCKET` or pass `bucket` explicitly to the tool. See
[MCP — Bucket selection](mcp.md#bucket-selection).

## Frontend and packaging

### Vite cannot reach the API

In the sandbox, requests use the Vite dev proxy when `VITE_API_URL` is unset. If
you set it, use the API origin (for example `http://localhost:3000`) and ensure
CORS allows the web origin. `VITE_COLLAB_URL` must be the WebSocket URL.

### Two copies of Lexical

`flowdoc` depends on Lexical 0.54. If the host also installs a different
`lexical` version, React context and node identity break. Keep one copy. The
package's dependencies are pinned; do not install a second incompatible copy.

### The editor renders but styles are missing

The package imports its CSS automatically. If your bundler strips it, import
`flowdoc/styles.css` explicitly. The package also marks CSS as a side effect for
tree-shaking.

### `npm pack -w flowdoc --dry-run` shows source or tests

The package should ship `dist/`, `README.md`, and metadata only. `files: ["dist"]`
plus `prepack` handles this. See the
[release runbook](runbooks/release-packages.md).

## When to stop and ask

Escalate rather than guess when:

- production data appears encrypted with a key you cannot locate,
- a migration is drifted and you are not sure which file changed,
- a template version referenced by documents is missing,
- an acceptance is disputed and the digest/sign-off history is inconsistent,
- an export contains unexpected plaintext or the wrong profile.
