# Removing `AUTH_MODE=dev`: JWT-only server authentication

**Status:** Design approved — Approach A (Dex everywhere) chosen by the human.
**Date:** 2026-12-09
**Scope:** Design only. No product code, dependency, or commit changes are made by this document.

**Client scope (decided 2026-12-09):** `apps/web` is sunset. The only remaining
browser client is `apps/flowdoc-app` — the Go BFF and its React SPA in
`apps/flowdoc-app/web`. `apps/web` and its Playwright suite (`scripts/e2e.mjs`,
`scripts/e2e-run.mjs`) are deleted by the tree-v1 reset project, not by this
auth project. This document neither converts nor preserves them.

---

## 1. Intent and why

The server currently has two authentication implementations selected at startup by
`AUTH_MODE` (`packages/server/src/env.ts:50-58`): a development mode that mints
self-asserted tokens and accepts tokenless requests, and JWT mode that verifies a
host-signed token. Production already uses JWT (`deploy/nomad/flowdoc-api.nomad.hcl:203`),
so the development mode is a second identity path that production never exercises.

That second path is a real attack surface, not just a convenience:

- `POST /api/dev/token` mints an `owner` token for any existing document without
  any credential (`packages/server/src/api.ts:973-1042`). It derives the bucket
  and prefix from the document row, so knowing a document id is enough to obtain
  full access to it.
- In dev mode, a request with no `Authorization` header is treated as the
  wildcard owner (`packages/server/src/auth-request.ts:127`,
  `packages/server/src/auth.ts:124-125`, `packages/server/src/auth.ts:198-209`).
  The wildcard skips scope containment (`packages/server/src/auth.ts:88`), skips
  tree-grant checks (`packages/server/src/tree/claims.ts:308-311`,
  `packages/server/src/tree/routes.ts:204`,
  `packages/server/src/tree/event-stream.ts:148,189`), and is accepted by the
  privacy-admin check (`packages/server/src/tree/privacy-routes.ts:30`).
- The only containment is a loopback bind plus an opt-out
  (`packages/server/src/env.ts:103-108`,
  `packages/server/src/collab.ts:703-713`). The multi-instance proof stack
  deliberately disables that containment
  (`docker-compose.multi.yml:66-68`), which is exactly how a well-meaning
  deployment drifts into an unauthenticated server.
- `ALLOW_UNSAFE_PUBLIC_DEV_AUTH` exists only to make dev auth reachable off
  loopback (`packages/server/src/env.ts:95-97`).

The cost is not only security. Every authorization change has to be implemented
and tested twice, every test has to decide which mode to boot, every local
workflow uses a token shape that production does not use, and the browser dev
path never exercises the BFF, JWKS rotation, cookie session, or five-minute
token refresh that production relies on.

**Decision:** the server is always JWT. Local browser development runs the same
Dex + Go BFF + Node API stack as production. Tests use a per-run test issuer.
API-only workflows mint real JWTs with a CLI. Local infrastructure is
production-shaped (OpenBao, S3-compatible storage, Redis, Postgres).

---

## 2. Goals, non-goals, anti-goals

### Goals

1. One server authentication path: verify a signed Ed25519 JWT on every REST
   request and every Hocuspocus connection.
2. Remove every dev-only route, claim, environment variable, flag, default, and
   branch from the server.
3. Keep the 15-minute token ceiling (currently enforced at
   `packages/server/src/auth-jwt.ts:108-115` and
   `packages/server/src/tree/claims.ts:36`).
4. Preserve service-account capabilities (bucket administration, collection
   create/list, templated document author attribution) without a permanent
   shared secret.
5. Make local browser development exercise Dex, the BFF, cookies, JWKS, and
   token refresh.
6. Keep the unit/integration suite fast: no Dex, no OpenBao, no S3, no network
   in the default test run.
7. Make the old dev surfaces fail closed and loudly if they reappear in a
   deployment.

### Non-goals

- Changing the document role model (`viewer`, `commenter`, `editor`,
  `reviewer`, `owner`) or the existing claim wire format for `bucket`, `prefix`,
  `doc`, `role`, `templateRoles`, `treeGrants`, or `nodeRoles`
  (`packages/server/src/auth-jwt.ts:88-173`).
- Replacing Dex or OIDC in production, or choosing a production identity
  provider.
- Changing encryption, storage, retention, or tree-grant semantics.
- Building a general-purpose token service or identity provider.
- Redesigning the `apps/flowdoc-app/web` SPA or the React editor API.
- Deleting or converting `apps/web` or its Playwright suite. That removal is
  owned by the tree-v1 reset project; this design assumes an
  `apps/flowdoc-app`-only tree by the time Stage 4 lands.

### Anti-goals

- Keeping `AUTH_MODE` as a no-op, alias, or warning. That preserves the
  configuration surface and the illusion of two modes.
- A test-only bypass or `NODE_ENV=test` auth fixture inside the production
  binary.
- A long-lived shared service secret, a wildcard actor, or a tokenless fallback.
- Weakening issuer, audience, expiry, scope, or grant verification to make tests
  easier.

---

## 3. Constraints

| Constraint | Implication |
| --- | --- |
| **15-minute token lifetime** | The verifier rejects any token whose `exp - iat` or `exp - now` exceeds 900 seconds (`packages/server/src/auth-jwt.ts:108-115`; limit at `packages/server/src/tree/claims.ts:36`). Test tokens, CLI tokens, and BFF tokens must respect it. The Go BFF default is 5 minutes (`apps/flowdoc-app/internal/config/config.go:91`). |
| **Service accounts** | Bucket administration (`packages/server/src/auth.ts:251-257`), collection create/list (`packages/server/src/api.ts:1045-1225`), cross-bucket moves (`packages/server/src/api.ts:1190-1225`), and service-attributed template creation (`packages/server/src/api.ts:848-849,608-650`) must keep working without a human present. |
| **Go BFF claim compatibility** | The BFF emits `iss`, `aud`, `sub`, `name`, `bucket`, `prefix`, `role`, `iat`, `nbf`, `exp`, and optional `color`/`doc` (`apps/flowdoc-app/internal/token/claims.go:61-74`, `apps/flowdoc-app/internal/token/issuer.go:84-100`). The `Claims` struct has a `templateRoles` field (`claims.go:73`), but `Issuer.Sign` does not populate it today, so the server must accept its absence. The BFF emits no `treeGrants`, so tree routes are not reachable through the BFF today. |
| **No new runtime dependency** | Use `jose` (already a server dependency), Node's built-in `crypto`, and the existing Docker images (Postgres, Redis, Dex, OpenBao, SeaweedFS). No new npm package, Go module, or container image. |
| **No widening** | The new service-account token must not grant more than the current `AUTH_SERVICE_TOKEN`: full bucket administration and service-attributed operations, but with a bounded lifetime and an explicit service marker. Normal user tokens must not gain admin or cross-bucket access. |
| **Tests must stay fast** | Default unit/integration tests use an in-process Ed25519 keypair and local encryption/storage. Only a dedicated parity smoke starts OpenBao and S3. |
| **Local onboarding must stay workable** | One documented command (`mise run dev`) starts dependencies and the app. One command (`mise run token`) mints API-only tokens. Documentation must not require the reader to understand OIDC internals. |
| **Multi-instance and HA proofs** | Every instance in a proof stack must trust the same issuer public key. Per-instance dev keypairs (`packages/server/src/auth-dev.ts:43-50`) disappear. |
| **MCP and CLI clients** | They already send `Authorization: Bearer` and do not branch on `AUTH_MODE` (`packages/mcp/src/api.ts:511,1063`). They must now always receive a token. |

---

## 4. Approaches considered

### Approach A — Dex everywhere (chosen)

The server is always JWT. Local browser development runs Dex, the Go BFF, the
Node API, OpenBao, S3-compatible storage, Redis, and Postgres. Tests use a
per-run test issuer. API-only workflows mint tokens with a CLI.

**Why it wins:**

- The local browser path is the production path: same cookie session
  (`apps/flowdoc-app/internal/httpserver/server.go:112-119`), same BFF minting
  (`apps/flowdoc-app/internal/httpserver/token_source.go:46-95`), same JWKS
  verification (`packages/server/src/auth-request.ts:81-87`), same five-minute
  refresh.
- The dev-token route, wildcard claims, mode branching, and unsafe flags can all
  be deleted, not merely disabled.
- Tests get a real verifier with a real signature, so a regression in claim
  parsing, issuer/audience pinning, or expiry is caught.
- API-only work stays possible and scriptable.

**Costs:** Docker and Go become prerequisites for browser development; the
default test run needs a setup file; 15 in-scope dev-token scripts and roughly
two dozen server test files must be converted. The two `apps/web` Playwright
scripts are deleted with that app by the tree-v1 reset, not converted here. This
intentionally supersedes the
2026-12-04 decision log's rejection of full Compose for local development
(`docs/DECISION_LOG.md:415`): parity is now the requirement, and the API/BFF/
Vite processes still run on the host for hot reload.

### Approach B — CLI-only API dev, Dex for the SPA

Keep a lightweight API path where developers mint tokens with a CLI, and use Dex
only for the browser SPA.

**Why not:** It still leaves two local identity paths (CLI-minted tokens and
Dex/BFF sessions), and the API path does not exercise the BFF proxy or cookie
session. It is cheaper for API-only work but does not deliver the parity goal,
and it invites a future "just one more dev shortcut" for the SPA.

### Approach C — `NODE_ENV=test` auth fixture

Add a test-only identity fixture (a fixed key, a test header, or an
auto-authenticated actor) that is active when `NODE_ENV=test`.

**Why not:** It is a third identity path, it puts test trust into the
production binary, and a mis-set `NODE_ENV` becomes an authentication bypass.
It also fails to test the JWT verifier that production depends on. Rejected on
the same fail-closed principle that removed `AUTH_MODE=dev` from production.

---

## 5. Target design

### 5.1 Server: always JWT

#### 5.1.1 Environment contract

`packages/server/src/env.ts` keeps only JWT configuration and fails closed on
anything dev-shaped.

**Removed from `env`:**

- `AUTH_MODE` (`env.ts:50-58,94,342`).
- `ALLOW_UNSAFE_PUBLIC_DEV_AUTH` (`env.ts:95-97,306`).
- `AUTH_SERVICE_TOKEN` (`env.ts:195,208-211,349`).
- The dev-dependent bind default (`env.ts:103-104`).
- The dev-mode production rejection (`env.ts:123-127`).
- The `if (AUTH_MODE === 'jwt')` wrapper around the required-key checks
  (`env.ts:199-214`).

**Kept and tightened:**

- `AUTH_ISSUER` (required, non-empty).
- `AUTH_AUDIENCE` (default `lexical-collab`, required by the verifier).
- Exactly one of `AUTH_JWKS_URL` or `AUTH_PUBLIC_KEY_FILE`. Setting both is a
  startup error; setting neither is a startup error.
- `AUTH_DISABLE_COLLECTION_ROUTES` (default `false`) remains, because it is a
  route-surface switch, not an auth mode.
- `API_BIND_HOST` and `COLLAB_BIND_HOST` keep their overrides. Their default
  becomes `127.0.0.1` for every environment; container and production
  deployments set `0.0.0.0` explicitly (see §6.5). This removes the last
  behavior difference that depended on `AUTH_MODE`.

**New startup refusals** (all in `env.ts`, before any listener opens):

```text
AUTH_MODE is set -> throw:
  "AUTH_MODE was removed; the server always verifies JWTs. Remove AUTH_MODE and set AUTH_ISSUER/AUTH_AUDIENCE plus AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE."

ALLOW_UNSAFE_PUBLIC_DEV_AUTH is true -> throw:
  "ALLOW_UNSAFE_PUBLIC_DEV_AUTH no longer has any effect; remove it."

AUTH_SERVICE_TOKEN is non-empty -> throw:
  "AUTH_SERVICE_TOKEN was replaced by short-lived service JWTs; remove it and mint a service token with `mise run token -- --service`."

AUTH_JWKS_URL and AUTH_PUBLIC_KEY_FILE are both non-empty -> throw.

AUTH_ISSUER is empty -> throw.

Neither key source is set -> throw.
```

Refusing any non-empty `AUTH_MODE`, including `AUTH_MODE=jwt`, is deliberate: it
proves the setting is gone from every deployment and avoids a silent
"configured but ignored" state. A blank/whitespace value counts as unset.

#### 5.1.2 Verifier construction

`packages/server/src/auth-request.ts:73-92` becomes:

1. If `AUTH_JWKS_URL` is set, build `createRemoteJWKSet(new URL(...))`.
2. Else read `AUTH_PUBLIC_KEY_FILE`, `importSPKI(pem, 'Ed25519')`, and cache the
   key.
3. Never construct an in-memory dev keypair. Delete the
   `getDevKeyPair()` branch at `auth-request.ts:75-80` and the
   `auth-dev.ts` import at `auth-request.ts:6`.

The verifier stays pinned to `algorithms: ['EdDSA']`, `issuer`, and `audience`
(`packages/server/src/auth-jwt.ts:195-199`). Do not add an algorithm allowlist
or a "try HS256" fallback.

Add a startup assertion in `packages/server/src/index.ts` (before
`prepareDatabase`, near `assertEncryptionConfigured()` at `index.ts:109`):

- For a key file: read and parse it. A missing, unreadable, or non-Ed25519 key
  fails startup.
- For JWKS: do not block startup on the network (the BFF may still be booting),
  but register an auth readiness check (below) that fails until the JWKS is
  reachable and contains at least one Ed25519 key.

#### 5.1.3 Authorization changes

`packages/server/src/auth.ts`:

- Delete `getDevUser()` (`auth.ts:45-48`).
- Delete `getAuthMode()` and `isDevAuthMode()` (`auth.ts:50-56`).
- Delete the `DEV_ACTOR` import (`auth.ts:5`).
- Delete `serviceTokensMatch`, `hashToken`, and the `timingSafeEqual` import
  (`auth.ts:96-109`); service accounts are now JWTs.
- `authenticateConnection` (`auth.ts:114-143`): a missing token is always
  `Authentication required`; remove the dev wildcard branch at
  `auth.ts:124-125`.
- `assertClaimsAccess` (`auth.ts:83-96`): always apply `inScope`; delete the
  `claims.wildcard !== true` bypass at `auth.ts:88`.
- `resolveScopeAccess` (`auth.ts:180-243`): a token is always required; delete
  the static-service branch at `auth.ts:188-196` and the dev branch at
  `auth.ts:198-209`; delete the wildcard rejection at `auth.ts:216-218`.
- `requireBucketAdmin` (`auth.ts:251-257`): unchanged control flow, but the
  error text changes to "Bucket administration requires a service-account
  token with the admin claim."
- Remove `wildcard` from `RequestScope` (`auth.ts:168`) after converting
  `tree/privacy-routes.ts:30`.

`packages/server/src/auth-request.ts`:

- Delete `wildcardClaims()` (`auth-request.ts:62-71`) and the `DEV_ACTOR`
  import (`auth-request.ts:6`).
- `authenticateRequest` (`auth-request.ts:125-129`): no token is always
  `401 Authentication required`; delete the dev fallback.
- Add `assertNoLegacyAuthClaims(payload)`: reject `wildcard`, a non-boolean
  `service` or `admin`, and `admin` without `service`. This is the fail-closed
  replacement for the old internal marker.

`packages/server/src/auth-types.ts`:

- Delete `wildcard?: true` from `AccessClaims`
  (`auth-types.ts:137-140`).
- Add `service?: true` and `admin?: true` (see §5.1.4).
- Keep `expiresAt` optional only for internally constructed claims; verified
  tokens always set it (`auth-jwt.ts:165-173`).

`packages/server/src/tree/claims.ts`:

- Delete the `claims.wildcard === true` owner branch
  (`tree/claims.ts:308-311`). A caller without `treeGrants` gets no tree access.
- Delete all three wildcard shortcuts in
  `packages/server/src/tree/routes.ts:204` and
  `packages/server/src/tree/event-stream.ts:148,189`.

`packages/server/src/tree/privacy-routes.ts`:

- Change `if (!scope.service && !scope.wildcard)` to
  `if (!scope.service || !scope.admin)` (or the exact existing independent-admin
  rule expressed with `scope.admin`). The intent is that only a service/admin
  token can be the independent privacy administrator; a normal user token and
  an anonymous request cannot.

`packages/server/src/collab.ts`:

- Delete the dev loopback gate at `collab.ts:703-713`. The dependency/readiness
  gate below it (`collab.ts:714-728`) stays.

#### 5.1.4 Service accounts as JWTs

Replace the permanent `AUTH_SERVICE_TOKEN` with issuer-signed service tokens.
This closes the last unsigned bearer credential without losing capability.

New optional claims:

| Claim | Type | Meaning |
| --- | --- | --- |
| `service` | `true` | The token represents a non-human service principal. Sets `RequestScope.service`, which enables service-attributed template creation (`api.ts:848-849`). |
| `admin` | `true` | The token may administer buckets across the deployment. Only honored when `service === true`. Sets `RequestScope.admin`. |

Verification rules in `auth-jwt.ts`:

- `service` and `admin`, if present, must be literal booleans; anything else
  invalidates the token.
- `admin === true` without `service === true` invalidates the token. This
  prevents a normal user token from being escalated by an issuer mistake.
- `admin === true` with a role other than `owner` invalidates the token. Admin
  bypasses route capabilities (`api.ts:738`), so an "admin viewer" would be a
  confusing half-privilege; admin tokens are owner tokens.
- `expiresAt` is still required and still capped at 900 seconds. There is no
  non-expiring service token.

`resolveScopeAccess` behavior:

```ts
const claims = await verifyRequestTokenOrThrow(token);

if (claims.admin === true) {
  return {
    actor: claims.actor,
    admin: true,
    bucket: requestedBucket ?? claims.bucket,
    prefix: '',
    role: claims.role,
    service: claims.service === true,
    claims,
  };
}

// Normal JWT path: reject document tokens for collection routes, reject
// bucket mismatch, and use the token's own scope.
```

A service token that needs document access also carries a concrete `bucket`,
`prefix`, and `role` (usually `owner`). `admin` only widens collection/bucket
administration; document access still goes through `assertClaimsAccess` and the
token's scope. This preserves the old service-token behavior without a wildcard
claim.

`readServiceAuthor` (`api.ts:608-650`) stays: service-attributed template
creation still requires an explicit `author` object. Its error message changes
from "service token" to "service account" (the credential is a JWT); the
condition remains `scope.service`.

#### 5.1.5 Removed routes

Delete:

- `POST /api/dev/token` (`api.ts:971-1042`).
- The dev-only body parser registration (`api.ts:694`).
- `GET /api/auth/config` (`api.ts:962-969`). The BFF SPA does not use it
  (`apps/flowdoc-app/web/src/auth/AuthProvider.tsx:59` uses `/bff/session`).
- The `/api/dev/token` entry in the observability route allowlist
  (`packages/server/src/observability.ts:13`).
- The `/api/dev/token` entry in tree route coverage
  (`packages/server/src/tree/route-coverage.ts:245-247`).
- The dev-token request helpers that are used only by that route:
  `readDocumentRole` (`api.ts:485-493`), `readOptionalName`
  (`api.ts:495-512`), `readOptionalTemplateRoles` (`api.ts:514-525`),
  `assertCanonicalDevGrantClaims` (`api.ts:527-533`),
  `readOptionalTreeGrants` (`api.ts:535-541`), and `readOptionalNodeRoles`
  (`api.ts:543-551`). Keep `readServiceAuthor` (`api.ts:608-650`).
- The OpenAPI paths in `docs/openapi.json:141-199` and `:200-...`.

Both routes must return `404` after the change, not `401` or `403`. A 404 proves
the surface is gone; a 401 would suggest a hidden auth path still exists.

#### 5.1.6 Actor attribution without a dev user

`getDevUser()` is used as a default actor in three product files:

- `packages/server/src/history.ts:5,106`.
- `packages/server/src/markdown.ts:23,207,249,294,353,418,511`.
- `packages/server/src/live-document.ts:5,97`.

Replace it with explicit identity:

- User-facing mutation routes pass the verified `claims.actor` (they already do
  in `api.ts:1434-1440`, `:1465-1471`, `:1488-1494`).
- Server-internal operations that have no human actor (projection, restore,
  migration repair) pass `SERVICE_ACTOR`
  (`packages/server/src/auth.ts:39-43`) explicitly.
- `history.ts:106` becomes
  `connectionContext?.user ?? directContext?.user ?? SERVICE_ACTOR`. This is a
  server-created operation, not a client identity; it must never be a
  client-controllable "Dev User".
- Add a test asserting that a REST mutation's history actor equals the token's
  `sub`/`name`, so a forgotten pass-through cannot silently fall back to
  `SERVICE_ACTOR`.

#### 5.1.7 Readiness

Add an `authVerifier` probe to `createReadiness`
(`packages/server/src/readiness.ts:44-58`) and include it in both API and
websocket checks:

- Key-file mode: the key was parsed at startup; the probe is a cheap
  `true` after startup, or re-reads the file if the deployment supports
  rotation.
- JWKS mode: fetch `AUTH_JWKS_URL` with a short timeout (e.g. 2 seconds), require
  HTTP 200, parse `keys`, and require at least one `kty: "OKP"`, `crv:
  "Ed25519"` key. Cache success for 30-60 seconds to avoid hammering the BFF on
  every readiness poll; cache failures briefly (e.g. 5 seconds) so recovery is
  fast but a broken issuer does not cause a fetch storm.

Wire the probe in `packages/server/src/index.ts` next to the existing readiness
checks (`index.ts:481-525`). This is what makes an instance fail closed when the
BFF/JWKS is unreachable, instead of accepting tokens until the first request
fails.

Because the Node API now depends on the BFF's JWKS for readiness, the local app
startup order changes: start Node API, wait for `/api/health`, start the BFF,
wait for BFF `/healthz` and `/.well-known/jwks.json`, then wait for
`/ws/ready`. The current order waits for `/ws/ready` before starting the BFF
(`scripts/app-stack.mjs:351-369`), which would deadlock once auth readiness is
part of `/ws/ready`.

### 5.2 Test issuer

#### 5.2.1 Files

Add:

```text
packages/server/vitest.config.ts
packages/server/src/auth-sign.ts                         (new, no env import)
packages/server/src/test-auth.test-helpers.ts            (new, excluded from build)
packages/server/src/test-auth-setup.test-helpers.ts      (new, excluded from build)
```

`packages/server/tsconfig.build.json` already excludes `src/**/*.test-helpers.ts`,
so the helper and setup file never ship in `dist`. `auth-sign.ts` is product code
and is shared by the CLI; it must not import `env.ts`.

#### 5.2.2 Key generation and injection order

`test-auth-setup.test-helpers.ts` is registered as a Vitest `setupFiles` entry.
Vitest runs setup files before evaluating the test file's static import graph, so
the environment is set before any transitive import of `env.ts`.

The setup file:

1. Generates an Ed25519 keypair **synchronously** with
   `generateKeyPairSync('ed25519')` from `node:crypto`.
2. Writes `public.pem` and `private.pem` (PKCS#8) to a unique temp directory,
   e.g. `<tmpdir>/flowdoc-test-auth-<pid>-<random>/`.
3. Forces a deterministic auth environment (not "only when unset"):
   - `AUTH_MODE=''`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=''`,
     `AUTH_SERVICE_TOKEN=''` and `AUTH_JWKS_URL=''` so a developer `.env` or
     shell export cannot leak into the test run. An empty string is present in
     `process.env`, so `dotenv` does not overwrite it; the removed-variable
     checks treat blank as unset.
   - `AUTH_ISSUER=https://issuer.test.flowdoc.invalid`
   - `AUTH_AUDIENCE=flowdoc-test`
   - `AUTH_PUBLIC_KEY_FILE=<temp>/public.pem`
   - `TEST_AUTH_PRIVATE_KEY_FILE=<temp>/private.pem`
   - `TEST_AUTH_ISSUER`, `TEST_AUTH_AUDIENCE` for the helper
4. Registers cleanup on `process.on('exit')` (best-effort; temp dirs are
   disposable).

A test that needs a different issuer, audience, JWKS URL, or service token sets
it explicitly in `beforeAll` and calls `vi.resetModules()`, exactly as the
current mode-specific tests do. Those explicit values override the setup
values. `installTestAuthEnvironment()` is idempotent within a worker: it caches
the keypair and temp directory at module scope, so calling it from both the
setup file and a defensive import cannot rotate the key mid-run.

Do not use `AUTH_JWKS_URL` for the default test issuer. A key file is
synchronous, local, and has no port or network. Tests that specifically cover
remote JWKS behavior start a loopback JWKS server, set `AUTH_JWKS_URL`, and
reset modules before importing the server modules.

#### 5.2.3 Helper API

`test-auth.test-helpers.ts` exports:

```ts
export function installTestAuthEnvironment(): void;
export function testAuthEnv(): NodeJS.ProcessEnv;
export function testPublicKeyPem(): string;

export type TestTokenInput = {
  actor?: {id: string; name: string; color?: string};
  bucket?: string;                 // default "acme"
  prefix?: string;                 // default ""
  role?: DocumentRole;             // default "owner"
  documentId?: string;
  templateRoles?: unknown;
  treeGrants?: unknown;
  nodeRoles?: unknown;
  service?: boolean;
  admin?: boolean;
  expiresInSeconds?: number;       // default 300, max 900
  issuer?: string;
  audience?: string;
};

export function mintTestToken(input?: TestTokenInput): Promise<string>;

export const ownerToken: (input?: Omit<TestTokenInput, 'role'>) => Promise<string>;
export const viewerToken: (input?: Omit<TestTokenInput, 'role'>) => Promise<string>;
export const scopedToken: (bucket: string, prefix: string, role: DocumentRole) => Promise<string>;
export const serviceToken: (input?: Omit<TestTokenInput, 'service'>) => Promise<string>;
export const adminToken: (input?: Omit<TestTokenInput, 'service' | 'admin'>) => Promise<string>;
```

`mintTestToken` uses `auth-sign.ts` so tests and the CLI exercise the same
claim-building and validation code. It validates `treeGrants`, `nodeRoles`, and
`templateRoles` with the same parsers the verifier uses, and refuses TTLs above
900 seconds.

Representative conversions:

- `auth.test.ts` `describe('dev tokens')` (`auth.test.ts:519-608`) becomes
  `describe('test issuer tokens')` using `mintTestToken`.
- `tree/privacy-routes.test.ts` `signDevToken` calls
  (`tree/privacy-routes.test.ts:65,78`) become `mintTestToken({actor, bucket,
  role, treeGrants})`.
- `collab-config.test.ts:69,820` uses `mintTestToken` and a real verifier.
- Tests that construct `AccessClaims` directly
  (13 files, listed in §6.2) stop setting `wildcard: true` and instead supply
  explicit `treeGrants` or remove the field.
- Tests that intentionally present the wrong key (signature-rejection tests) may
  keep a second local keypair and point `AUTH_PUBLIC_KEY_FILE` at its public
  half; they must mint the bad token with that local key. All other tests use
  the shared helper key.

#### 5.2.4 `postgres-integration-env.ts`

`packages/server/src/flowdoc/postgres-integration-env.ts:42` stops setting
`AUTH_MODE=dev`. The auth environment is installed by the Vitest setup file
before this module runs, so the helper only keeps the provider/database defaults:

```ts
defaultEnv('NODE_ENV', 'test');
defaultEnv('ENCRYPTION_PROVIDER', 'local');
defaultEnv('STORAGE_PROVIDER', 'local');
defaultEnv('ENCRYPTION_DEV_KEY', randomBytes(32).toString('base64'));
```

If a team member runs one integration file outside Vitest, they must set
`AUTH_ISSUER`, `AUTH_AUDIENCE`, and `AUTH_PUBLIC_KEY_FILE` (or use `mise run
token` plus a local test key). Document that in the file header. Do not import
the test helper from this file: it is built into `dist`, and importing an
excluded helper would break `npm run build -w @lexical-collab/server`.

#### 5.2.5 Parallel safety

- Each Vitest worker gets its own setup invocation, keypair, temp directory, and
  module graph. A token minted by worker A is not expected to verify in worker B.
- No test starts the production server in-process and shares it across workers.
  HTTP tests call `app.listen(0, '127.0.0.1')` and keep the keypair in the same
  worker (e.g. `api-auth-http.test.ts:261-290`,
  `buckets-http.test.ts:216-250`).
- Child-process tests (`tree/migration.integration.test.ts:534`,
  `tree/runtime-role.integration.test.ts:68-69`) pass `testAuthEnv()` to the
  child, including the same `AUTH_PUBLIC_KEY_FILE` path, so the child verifies
  tokens minted by the parent.
- Do not use a fixed committed private key. A per-run key prevents a test token
  from being replayed outside the test process and keeps parallel runs
  independent.

### 5.3 CLI and script token minting

#### 5.3.1 `flowdoc token` command

Add a small CLI at `packages/server/src/token-cli.ts`, exposed as:

```bash
mise run token -- --bucket default --role owner --name "Ada Lovelace"
```

and, for parity with the requested command name, an npm bin alias
`flowdoc-token` in `packages/server/package.json` that points at the built
`dist/token-cli.js`. `mise run token` is the documented local entry point; the
binary is for scripts and CI. The Go BFF binary is already named `flowdoc`
(`apps/flowdoc-app/cmd/flowdoc`), so the Node CLI uses the hyphenated name
rather than shadowing it; `mise run token` is the `flowdoc token` equivalent.

Flags:

| Flag | Meaning |
| --- | --- |
| `--bucket <name>` | Token bucket (required; use `default` for a deployment-wide admin token). |
| `--prefix <path>` | Folder boundary (default `""`). |
| `--role <role>` | `viewer`, `commenter`, `editor`, `reviewer`, or `owner` (default `owner`). |
| `--document <uuid>` | Add the `doc` claim; cannot be combined with a bucket/prefix override that conflicts. |
| `--name <name>` | Actor display name (required). |
| `--subject <id>` | Actor id (default derived from `--name`, e.g. `cli:<slug>`). |
| `--color <hex>` | Optional actor color. |
| `--template-role <templateId>=<role,role>` | Repeatable `templateRoles` entry. |
| `--tree-grants <json-or-@file>` | Canonical `treeGrants` array. |
| `--node-roles <json-or-@file>` | Canonical `nodeRoles` object. |
| `--service` | Set `service: true`. |
| `--admin` | Set `admin: true`; requires `--service`. |
| `--ttl <duration>` | Default `5m`, maximum `15m`; rejects above the server cap. |
| `--issuer <iss>` / `--audience <aud>` | Override `AUTH_ISSUER`/`AUTH_AUDIENCE`. |
| `--signing-key-file <pem>` | PKCS#8 Ed25519 private key. Defaults to `FLOWDOC_TOKEN_SIGNING_KEY_FILE`, then `BFF_SIGNING_KEY_FILE`, then `.data/flowdoc-app-signing-key.pem`. |
| `--jwks-url <url>` | For `--inspect`/`--verify` only; minting requires a private key. |
| `--public-key-file <pem>` | For `--verify` only (SPKI Ed25519 public key). |
| `--init-issuer <dir>` | Generate `private.pem`/`public.pem` for API-only local use and exit. |
| `--inspect <token>` / `--verify <token>` | Decode claims or verify a token against `--jwks-url` or a public key file. |
| `--json` | Print `{token, claims, expiresAt}` instead of the bare token. |

The CLI uses `auth-sign.ts` and prints a token that the server accepts without
any dev-mode branch. It must never write a token to a log by default. It loads
`.env` and then `.env.app` (without overriding explicit flags) so
`AUTH_ISSUER`, `AUTH_AUDIENCE`, and `BFF_SIGNING_KEY_FILE` resolve the same way
the app scripts do.

For local API-only work without the BFF, `mise run token -- --init-issuer .data/api-issuer`
generates `private.pem`/`public.pem`, starts the Node API with
`AUTH_PUBLIC_KEY_FILE=.data/api-issuer/public.pem`, and mints tokens with
`--signing-key-file .data/api-issuer/private.pem` and the same issuer /
audience. That is still JWT-only; it simply uses the CLI as the local issuer.

#### 5.3.2 The 15 in-scope dev-token scripts

Every script below currently calls `/api/dev/token` or sets `AUTH_MODE`. Replace
the mint with `scripts/lib/token-issuer.mjs` (a plain ESM helper that generates
one per-run keypair, sets the server env, and mints tokens with `jose` through
`createRequire` from the server package). The helper writes public/private PEMs
to a temp directory so containerized servers can mount the public key.

`scripts/e2e.mjs` and `scripts/e2e-run.mjs` are **out of scope**: they drive the
retired `apps/web` sandbox and are deleted by the tree-v1 reset. Do not convert
them, and do not make any design decision depend on them.

| Script | Current dev hook | Replacement |
| --- | --- | --- |
| `scripts/ci.mjs` | `AUTH_MODE` defaults at `:24,37`; `COLLAB_API_TOKEN: ''` at `:43` | Mint a CI token with the per-run issuer; set `AUTH_*`; pass `COLLAB_API_TOKEN`. |
| `scripts/collab-smoke.ts` | `/api/dev/token` at `:34` | `COLLAB_API_TOKEN` from `mintToken`. |
| `scripts/history-smoke.mjs` | `/api/dev/token` at `:8` | `COLLAB_API_TOKEN`. |
| `scripts/crypto-smoke.mjs` | `/api/dev/token` at `:32` | `COLLAB_API_TOKEN`. |
| `scripts/translation-smoke.mjs` | `/api/dev/token` at `:10` | `COLLAB_API_TOKEN`. |
| `scripts/flowdoc-smoke.mjs` | Requires `COLLAB_API_TOKEN` **or** `AUTH_MODE=dev` at `:63-64` | Require `COLLAB_API_TOKEN`; delete the dev fallback and the `AUTH_MODE` check. |
| `scripts/flowdoc-quota-smoke.mjs` | `/api/dev/token` at `:118`; asserts `AUTH_MODE=dev` at `:48-49` | Require `COLLAB_API_TOKEN`; delete the mode assertion. |
| `scripts/multi-instance-e2e.mjs` | `/api/dev/token` at `:219,622`; dev comments at `:6,35` | Generate one issuer key; mount the public PEM into every instance; mint per-instance tokens. |
| `scripts/tree-multi-instance-e2e.mjs` | `/api/dev/token` at `:216` | Same shared-issuer pattern. |
| `scripts/tree-authoring-e2e.mjs` | `/api/dev/token` at `:113,420,468`; `AUTH_MODE: 'dev'` at `:143` | Mint scoped/tree-grant tokens with the helper; set JWT env. |
| `scripts/tree-collaboration-security-e2e.mjs` | `/api/dev/token` at `:145` | Mint tokens with the helper. |
| `scripts/tree-shared-socket-spike.mjs` | `/api/dev/token` at `:180` | Mint tokens with the helper. |
| `scripts/chaos-multi-instance.mjs` | `/api/dev/token` at `:369` | Mint tokens with the helper; shared issuer key. |
| `scripts/load-collab.mjs` | `/api/dev/token` at `:527` | Mint a pool of tokens with the helper; same key. |
| `scripts/security-multi-instance.mjs` | Already `AUTH_MODE=jwt` at `:457-466`; asserts the mode at `:870-876` | Keep the JWT design; remove the mode assertion and the `AUTH_MODE` line; reuse the shared helper. |

`docker-compose.multi.yml:55,66` and `docker-compose.ha.yml:59` also contain
dev auth. Convert those stacks to a generated override that mounts the public
PEM and sets `AUTH_ISSUER`, `AUTH_AUDIENCE`, and `AUTH_PUBLIC_KEY_FILE` on every
instance (the pattern already used by
`scripts/security-multi-instance.mjs:455-470`). Remove
`ALLOW_UNSAFE_PUBLIC_DEV_AUTH` and keep `API_BIND_HOST=0.0.0.0` /
`COLLAB_BIND_HOST=0.0.0.0` because the containers are reached through published
ports.

#### 5.3.3 Live proofs and E2E

- Browser E2E (`mise run app:e2e`) is the only browser suite. It logs in through
  Dex and never mints a dev token. It already proves the two-tab collaboration
  and showcase flows (`scripts/app-e2e.mjs:20-54`).
- API-only proofs (`multi-instance`, `tree-*`, `chaos`, `load`) mint one token
  per run with `scripts/lib/token-issuer.mjs`. The issuer keypair is generated
  by the script; the public PEM is mounted into every server container; the
  private key stays in the harness process.
- There is no second browser client to keep working. `apps/web` and its
  Playwright suite are deleted by the tree-v1 reset; do not add an
  `E2E_ACCESS_TOKEN` compatibility path for it.

### 5.4 Local stack: Dex everywhere

#### 5.4.1 Compose topology

Reuse the existing services and images. No new container image is required.

| Service | Profile(s) | Host port | Role |
| --- | --- | --- | --- |
| `db` | always | `5434` | Postgres 16 (`docker-compose.yml:2-18`). |
| `redis` | always | `6379` | Collaboration transport/heartbeat (`docker-compose.yml:20-31`). |
| `dex` | `app`, `dev` | `5556` | OIDC issuer (`docker-compose.yml:51-58`, config `docker/dex/config.yaml`). |
| `openbao` | `e2e`, `dev` | `8201` | Transit encryption (`docker-compose.yml:86-105`). |
| `openbao-init` | `e2e` | none | Enables transit, creates the key and scoped token (`docker-compose.yml:107-128`), writes `./.e2e/openbao-token`. |
| `openbao-init-dev` | `dev` | none | Same init, but mounts `./.data:/token` and writes `./.data/openbao-token`. Keeping it separate leaves the e2e token path unchanged. |
| `seaweedfs` | `e2e`, `dev` | `8333` | S3-compatible asset storage (`docker-compose.yml:129-148`, credentials `docker/seaweedfs/s3.json`). |

The Go BFF and Node API run on the host for hot reload, not in Compose:
`scripts/app-stack.mjs` starts `npm run dev:server`, `go run ./cmd/flowdoc`, and
the `apps/flowdoc-app/web` Vite SPA. This is the only browser stack. The Node
API and BFF still talk to the Compose dependencies over `127.0.0.1`.

`mise run dev` becomes:

```bash
docker compose --profile dev up -d --wait db redis dex openbao seaweedfs
docker compose --profile dev run --rm openbao-init-dev
# then app-stack: migrate, start Node API, start BFF, start Vite
```

`mise run up` becomes the dev dependency bring-up (db, redis, dex, openbao,
seaweedfs plus `openbao-init-dev`). `mise run app:dev` remains the low-level
alias for the app processes. `npm run dev` points at the same app
stack so the old muscle memory still works; `npm run dev:server` and
`npm run dev:web` remain advanced escape hatches that require
`AUTH_*` to be set.

#### 5.4.2 `.env.app.example`

Replace the current JWT-only Node block (`.env.app.example:14-23`) with a
production-shaped local block:

```dotenv
NODE_ENV=development
DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical
REDIS_URL=redis://127.0.0.1:6379
API_BIND_HOST=127.0.0.1
COLLAB_BIND_HOST=127.0.0.1
AUTH_ISSUER=http://localhost:8088
AUTH_AUDIENCE=flowdoc
AUTH_JWKS_URL=http://localhost:8088/.well-known/jwks.json
AUTH_DISABLE_COLLECTION_ROUTES=false
CORS_ORIGIN=http://localhost:5173
AUTO_MIGRATE=true

ENCRYPTION_PROVIDER=openbao
OPENBAO_ADDR=http://127.0.0.1:8201
OPENBAO_TOKEN_FILE=.data/openbao-token
OPENBAO_ALLOW_HTTP=true

STORAGE_PROVIDER=s3
S3_ENDPOINT=http://127.0.0.1:8333
S3_REGION=us-east-1
S3_BUCKET=flowdoc-dev-assets
S3_ACCESS_KEY_ID=lexical
S3_SECRET_ACCESS_KEY=lexical-e2e-secret
S3_FORCE_PATH_STYLE=true
S3_AUTO_CREATE_BUCKET=true
```

Remove `AUTH_MODE` (line 16) and `AUTH_SERVICE_TOKEN` (line 20). `OPENBAO_ALLOW_HTTP`
is allowed because `NODE_ENV=development`; it is already refused in production
(`packages/server/src/env.ts:142-145`). `S3_AUTO_CREATE_BUCKET` is already read
by the server (`env.ts:181`), so no bucket-init container is needed.

The BFF block (`.env.app.example:25-44`) stays as-is: `OIDC_ISSUER`,
`FLOWDOC_ISSUER`, `FLOWDOC_AUDIENCE`, `FLOWDOC_TOKEN_TTL=5m`,
`BFF_SIGNING_KEY_FILE`, and the Dex client already match the target design.

#### 5.4.3 SPA cookies and tokens

The browser path is unchanged from the production-shaped BFF design, and it is
the only browser path:

1. The `apps/flowdoc-app/web` SPA opens `/bff/login`; the BFF starts the OIDC
   code flow with Dex
   (`apps/flowdoc-app/internal/httpserver/server.go:112-113`).
2. Dex redirects to `/bff/callback`; the BFF stores the session server-side and
   sets the HTTP-only `flowdoc_sid` cookie
   (`apps/flowdoc-app/internal/config/config.go:67-72`,
   `apps/flowdoc-app/internal/httpserver/server.go:114`).
3. The SPA fetches `/bff/session` with `credentials: 'same-origin'`
   (`apps/flowdoc-app/web/src/auth/AuthProvider.tsx:59,92`;
   `apps/flowdoc-app/web/src/api/client.ts:82`).
4. REST calls go same-origin to `/api/*`; the BFF proxy mints or reuses a
   bucket-wide token from the session (`token_source.go:46-95`). The Node API
   verifies it against the BFF JWKS (`AUTH_JWKS_URL`).
5. The editor calls `/bff/collab-token?documentId=...`
   (`apps/flowdoc-app/web/src/api/collab.ts:14`); the BFF mints a
   document-scoped token (`apps/flowdoc-app/internal/httpserver/collab.go:40`,
   `DemoAuthorizer.ScopeFor` at `internal/auth/authorizer.go:81-90`). The
   Hocuspocus connection verifies the same JWKS.

The Vite dev server proxies `/api`, `/bff`, and `/.well-known` to the BFF
(`apps/flowdoc-app/web/vite.config.ts:13-24`). No dev token endpoint is involved.

#### 5.4.4 API-only developer flow

```bash
mise run dev                         # or just the deps: mise run up
export TOKEN="$(mise run token -- \
  --bucket default --role owner --name 'API Dev' --ttl 15m)"
curl -s http://127.0.0.1:3000/api/buckets/default/documents \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"My first document"}' | jq .
```

Bucket administration:

```bash
export ADMIN="$(mise run token -- --service --admin --name 'CI Admin' --ttl 5m)"
curl -s http://127.0.0.1:3000/api/buckets \
  -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"acme","displayName":"Acme"}' | jq .
```

If the developer does not want to run the BFF, they can start the Node API with
`AUTH_PUBLIC_KEY_FILE` pointing at a CLI-generated public key and the same
`AUTH_ISSUER`/`AUTH_AUDIENCE`. That is still a real JWT verification path; it
does not restore `AUTH_MODE`.

### 5.5 CI

#### 5.5.1 Default unit/integration job

`.github/workflows/ci.yml:20-27` drops `AUTH_MODE: dev`. The workflow keeps
`NODE_ENV=test`, `ENCRYPTION_PROVIDER=local`, `STORAGE_PROVIDER=local`, and
`TRANSLATION_PROVIDER=mock`. Auth is installed by the Vitest setup file, so the
job does not need any auth environment variables at the workflow level.

`scripts/ci.mjs:23-45` drops the `AUTH_MODE` defaults. The FlowDoc smoke server
gets a per-run issuer:

```js
const auth = await createCiIssuer();       // scripts/lib/token-issuer.mjs
const smokeEnv = {
  ...env,
  NODE_ENV: 'development',
  AUTH_ISSUER: auth.issuer,
  AUTH_AUDIENCE: auth.audience,
  AUTH_PUBLIC_KEY_FILE: auth.publicKeyFile,
  ENCRYPTION_PROVIDER: 'local',
  STORAGE_PROVIDER: 'local',
  API_PORT: '3199',
  COLLAB_PORT: '1340',
  COLLAB_API_URL: API_URL,
  COLLAB_API_TOKEN: await auth.mint({bucket: 'default', role: 'owner', name: 'CI Smoke'}),
};
```

Keep the existing Postgres + Redis + migration + FlowDoc smoke sequence
(`scripts/ci.mjs:146-177`). It stays fast because it uses local encryption and
storage and an in-process test issuer.

#### 5.5.2 Prod-shaped parity smoke

Add a second CI job, `parity`, that runs `mise run ci:parity` (new task) and
`scripts/auth-parity-smoke.mjs`:

1. Start a disposable Compose project with `db-e2e`, `redis`, `openbao`,
   `openbao-init`, and `seaweedfs` (the existing e2e profile).
2. Generate a per-run Ed25519 keypair.
3. Start the built `packages/server/dist/index.js` with:
   - `NODE_ENV=development` (so OpenBao HTTP is allowed) or a production-like
     environment with `OPENBAO_CA_FILE`; the design recommends `development`
     plus `OPENBAO_ALLOW_HTTP=true` for this disposable stack.
   - `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_KEY_FILE`.
   - `ENCRYPTION_PROVIDER=openbao`, `OPENBAO_ADDR`, `OPENBAO_TOKEN_FILE`.
   - `STORAGE_PROVIDER=s3`, `S3_ENDPOINT`, `S3_BUCKET`,
     `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_AUTO_CREATE_BUCKET=true`.
4. Mint an admin service token and an owner token with the CLI/helper.
5. Create a bucket, create a document, upload an asset, read both back.
6. Assert:
   - `POST /api/dev/token` with and without a valid token returns `404`.
   - `GET /api/auth/config` returns `404`.
   - `GET /api/buckets` without a token returns `401`.
   - A forged token returns `401`.
   - The valid token returns `200`.
7. Tear down the Compose project and temp keys.

This is separate from the unit job so a fast test run is still fast, but a PR
cannot merge if the JWT + OpenBao + S3 path regresses. The compose services are
already defined in `docker-compose.yml` (`openbao` at `:86-105`,
`openbao-init` at `:107-128`, `seaweedfs` at `:129-148`); the parity smoke uses
those services directly. The retired `apps/web` suite's `scripts/e2e-run.mjs`
is not a dependency; if its compose recipe is useful, copy the invocation into
the parity script before the tree-v1 reset deletes it.

The workflow shape:

```yaml
  parity:
    name: auth parity (JWT + OpenBao + S3)
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: jdx/mise-action@v2
        with: {cache: true}
      - run: npm ci
      - run: npm run build -w @lexical-collab/server
      - run: mise run ci:parity
```

Do not put `AUTH_MODE` in either job's `env` block.

### 5.6 Go BFF and MCP

#### 5.6.1 Go BFF

The BFF has no `AUTH_MODE` reference (verified by grep across
`apps/flowdoc-app`). It already emits the claim shape the server verifies:
`iss`, `aud`, `sub`, `name`, `bucket`, `prefix`, `role`, `iat`, `nbf`, `exp`,
optional `color` and `doc` (`internal/token/claims.go:61-74`,
`internal/token/issuer.go:84-100`). `templateRoles` exists on the struct but is
not populated by `Sign` today. It publishes the matching JWKS at
`/.well-known/jwks.json` (`internal/httpserver/server.go:83`), and the Node API
verifies it with `AUTH_JWKS_URL`.

**Required BFF change:** reject `FLOWDOC_TOKEN_TTL > 15m` at startup. The server
rejects any token over 900 seconds (`packages/server/src/auth-jwt.ts:108-115`),
so a deployment that sets `FLOWDOC_TOKEN_TTL=1h` currently signs tokens the API
will always reject. Add a bound in `config.Load`
(`apps/flowdoc-app/internal/config/config.go:91`):

```go
if cfg.FlowDocTokenTTL > 15*time.Minute {
    return Config{}, errors.New("FLOWDOC_TOKEN_TTL must not exceed 15m; the FlowDoc API rejects longer tokens")
}
```

Reject rather than clamp: a silent clamp hides a configuration mistake.

**Tree claims:** the BFF emits no `treeGrants`, so the server's tree routes will
not authorize BFF-issued tokens (`tree/claims.ts:322-330`). The current SPA does
not call tree routes (its only collaboration endpoint is
`/bff/collab-token?documentId=...` at `apps/flowdoc-app/web/src/api/collab.ts:14`),
so this is not a regression. If the SPA adds tree authoring, the BFF must add a
`treeGrants` field to `token.Claims` and a grant resolver to
`DemoAuthorizer`/`ScopeFor`. That grant policy is a product decision; see §9.

**Session changes:** none required. The BFF session store, cookie name, cookie
secure flag, and session TTL already match the design
(`apps/flowdoc-app/internal/config/config.go:67-72`). The BFF already mints
bucket-wide API tokens and document-scoped collaboration tokens; the Node API
simply stops accepting a second, tokenless identity.

#### 5.6.2 MCP

MCP has no `AUTH_MODE` reference. It sends `Authorization: Bearer` when
`COLLAB_API_TOKEN` is set (`packages/mcp/src/api.ts:511,1063`) and otherwise
makes unauthenticated calls that will now always fail. No MCP code change is
strictly required, but:

- Make `COLLAB_API_TOKEN` effectively required. Fail fast at startup with a
  clear message rather than discovering the 401 on the first tool call.
- Stop advertising `COLLAB_ACTOR_ID`, `COLLAB_ACTOR_NAME`, and
  `COLLAB_ACTOR_COLOR` as identity controls. In JWT mode the server ignores
  `X-Actor-*` and takes identity from claims (README currently documents the
  opposite for dev mode at `README.md:628-631`). Mint the token with the desired
  actor name/subject, or use `--service` plus the `author` field for
  service-attributed template creation.
- Update `docs/mcp.md` and `docs/mcp-tools.json` only if tool descriptions
  change; no wire-format change is needed.

---

## 6. Deletion inventory

Counts below are from a fresh grep on 2026-12-09. They supersede the earlier
recon where they differ: the repo-wide `AUTH_MODE` count is 240 including
historical plans and generated artifacts; `packages/server/src` has 49
occurrences across 20 files, of which 25 are non-test across 7 files. There are
147 server test files, 17 scripts that reference dev auth (15 in scope here; 2
belong to the retired `apps/web` suite), and 9 test files that call
`signDevToken`. `apps/web` unit tests are deleted with that app by the tree-v1
reset and are not part of this inventory.

### 6.1 Server source to delete or rewrite

| File | Change | Count / lines |
| --- | --- | --- |
| `packages/server/src/auth-dev.ts` | Delete the entire file (dev keypair, `DEV_ACTOR`, `signDevToken`). Move reusable signing into `auth-sign.ts`. | 135 lines |
| `packages/server/src/dev-token-http.test.ts` | Delete the entire file. | 222 lines |
| `packages/server/src/api.ts` | Delete `/api/dev/token`, `/api/auth/config`, dev body parser, and six dev-only request helpers. Keep `readServiceAuthor`. | `:694`, `:962-969`, `:971-1042`; helpers `:485-551` |
| `packages/server/src/auth-request.ts` | Delete dev verifier branch, `wildcardClaims`, `DEV_ACTOR` import, tokenless fallback. | `:6`, `:62-71`, `:75-80`, `:127` |
| `packages/server/src/auth.ts` | Delete `getDevUser`, `getAuthMode`, `isDevAuthMode`, `DEV_ACTOR` import, static service token comparison, dev branches, wildcard bypass. | `:5`, `:39-56`, `:88`, `:96-109`, `:124-125`, `:188-209`, `:216-218` |
| `packages/server/src/env.ts` | Delete `readAuthMode`, `AUTH_MODE`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`, dev bind default, dev production rejection, static service token. Add hard-fail assertions. | `:50-58`, `:94-97`, `:103-108`, `:123-127`, `:195`, `:199-214`, `:306`, `:342`, `:349` |
| `packages/server/src/collab.ts` | Delete the dev loopback upgrade gate. | `:703-713` |
| `packages/server/src/auth-types.ts` | Delete `wildcard`; add `service`/`admin`. | `:137-140` |
| `packages/server/src/auth-jwt.ts` | Parse and validate `service`/`admin`; reject `admin` without `service`; reject legacy `wildcard`. | `:88-190` |
| `packages/server/src/observability.ts` | Remove `/api/dev/token` from the route allowlist. | `:13` |
| `packages/server/src/tree/route-coverage.ts` | Remove the dev-token coverage entry. | `:245-247` |
| `packages/server/src/tree/claims.ts` | Remove the wildcard owner branch. | `:308-311` |
| `packages/server/src/tree/routes.ts` | Remove the wildcard bypass. | `:204` |
| `packages/server/src/tree/event-stream.ts` | Remove two wildcard bypasses. | `:148`, `:189` |
| `packages/server/src/tree/privacy-routes.ts` | Replace `scope.wildcard` with the service/admin rule. | `:30` |
| `packages/server/src/history.ts` | Replace `getDevUser()` with `SERVICE_ACTOR`. | `:5`, `:106` |
| `packages/server/src/markdown.ts` | Replace six `getDevUser()` defaults; require explicit actors on user paths. | `:23`, `:207`, `:249`, `:294`, `:353`, `:418`, `:511` |
| `packages/server/src/live-document.ts` | Replace `getDevUser()` default. | `:5`, `:97` |
| `packages/server/src/flowdoc/postgres-integration-env.ts` | Remove `defaultEnv('AUTH_MODE','dev')`; auth comes from the Vitest setup. | `:42` |
| `packages/server/src/readiness.ts` | Add the `authVerifier` check. | `:44-58` |
| `packages/server/src/index.ts` | Assert auth config at startup; wire the readiness probe; update app start ordering assumptions. | near `:109`, `:481-525` |

### 6.2 Test conversions

| Group | Count | Files / action |
| --- | --- | --- |
| `signDevToken` callers | 9 files | `auth.test.ts`, `collab-config.test.ts`, `templates/postgres.integration.test.ts`, `tree/content-access.integration.test.ts`, `tree/document-move-policy.integration.test.ts`, `tree/instantiate.integration.test.ts`, `tree/migration-grants.integration.test.ts`, `tree/migration.integration.test.ts`, `tree/privacy-routes.test.ts`. Replace with `mintTestToken`. |
| Hand-rolled Ed25519 keypairs | 9 files | `api-auth-http.test.ts`, `api-expensive-limits.test.ts`, `api-ready.test.ts`, `auth-jwt-mode.test.ts`, `auth.test.ts`, `buckets-http.test.ts`, `templates/create-http.test.ts`, `tree/migration-policy.test.ts`, `tree/migration.integration.test.ts`. Delete local `generateKeyPair`/`exportSPKI`/`mkdtemp` boilerplate; use the helper key. |
| `AUTH_MODE` references | 13 files | `api-auth-http.test.ts:272`, `api-expensive-limits.test.ts:46`, `api-ready.test.ts:230`, `assets-variants.test.ts:30`, `auth-jwt-mode.test.ts:65,966-1020`, `buckets-http.test.ts:228`, `crypto.test.ts:150,335`, `dev-token-http.test.ts:32` (deleted), `metrics.test.ts:22`, `nomad-production-config.test.ts:144,176`, `templates/create-http.test.ts:318`, `tree/migration.integration.test.ts:534`, `tree/runtime-role.integration.test.ts:68`. Remove the setting; rewrite env-validation tests for the new assertions. |
| `AccessClaims` constructions | 13 files | `auth-jwt-mode.test.ts`, `collab-config.test.ts`, `templates/access.test.ts`, `templates/lock.test.ts`, `templates/policy.test.ts`, `templates/requirements.test.ts`, `templates/reviews.test.ts`, `tree/claims.test.ts`, `tree/content-access.integration.test.ts`, `tree/event-hub.test.ts`, `tree/privacy-routes.test.ts`, `tree/recipient-events.integration.test.ts`, `tree/tree-db.integration.test.ts`. Remove `wildcard`; add `treeGrants` where tree access is intended. |
| `wildcard: true` / `wildcardClaims` | 5 files | `tree/migration-gate.test.ts:77`, `tree/routes.test.ts:145`, `tree/claims.test.ts:428`, `tree/authoring-routes.test.ts:79`, `auth.test.ts:19,622`. Replace with explicit tree grants or remove. |
| Static service-token users | 9 files | `api-auth-http.test.ts`, `api-expensive-limits.test.ts`, `api-ready.test.ts`, `auth-jwt-mode.test.ts`, `buckets-http.test.ts`, `crypto.test.ts`, `nomad-production-config.test.ts`, `templates/create-http.test.ts`, `tree/runtime-role.integration.test.ts`. Replace `AUTH_SERVICE_TOKEN` with `mintTestToken({service:true, admin:true})` or a scoped service token. |
| `getDevUser` in tests | 7 files | `markdown-lock.test.ts:131,180,206`, `templates/digest.test.ts`, `markdown-pool.test.ts`, plus any test-only imports. Replace with a fixture actor or `SERVICE_ACTOR`. |
| `postgres-integration-env` importers | 28 files | They inherit the Vitest setup automatically; only the helper itself changes. No per-file edit unless they set auth env explicitly. |
| Transitive `env.ts` importers | ~79 files (recon) | No per-file edit required once the setup file installs `AUTH_*` before the graph loads. Re-run the suite to catch files that set `AUTH_MODE` directly. |

### 6.3 Scripts (15 in scope; 2 retired with `apps/web`)

See the table in §5.3.2. The exact in-scope dev-token/`AUTH_MODE` lines are:
`chaos-multi-instance.mjs:369`, `ci.mjs:24,37,43`, `collab-smoke.ts:34`,
`crypto-smoke.mjs:32`, `flowdoc-quota-smoke.mjs:48-49,118`,
`flowdoc-smoke.mjs:63-64`, `history-smoke.mjs:8`, `load-collab.mjs:527`,
`multi-instance-e2e.mjs:6,35,219,622`,
`security-multi-instance.mjs:6,12-16,457-466,870-876`, `translation-smoke.mjs:10`,
`tree-authoring-e2e.mjs:99,113,143,420,468`,
`tree-collaboration-security-e2e.mjs:145`, `tree-multi-instance-e2e.mjs:6,216`,
`tree-shared-socket-spike.mjs:180`.

Out of scope: `e2e-run.mjs:50` and `e2e.mjs:154,236,495`. They belong to the
retired `apps/web` suite and are deleted by the tree-v1 reset. No conversion,
token injection, or compatibility shim is required.

### 6.4 Configuration and deployment

| File | Change |
| --- | --- |
| `.env.example:20-32` | Remove `AUTH_MODE`, `AUTH_SERVICE_TOKEN`; document `AUTH_ISSUER`, `AUTH_AUDIENCE`, exactly one key source, and the CLI. |
| `.env.example:139-145` | Remove `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`; document bind-host defaults. |
| `.env.example:50-77` | Switch the local defaults to the dev-stack OpenBao/S3 values (`ENCRYPTION_PROVIDER=openbao`, `OPENBAO_ADDR=http://127.0.0.1:8201`, `OPENBAO_TOKEN_FILE=.data/openbao-token`, `OPENBAO_ALLOW_HTTP=true`, `STORAGE_PROVIDER=s3`, S3 endpoint/bucket/credentials). Keep `local` only as a commented test/CI option. `ENCRYPTION_DEV_KEY` becomes test-only. |
| `.env.app.example:16,20` | Remove `AUTH_MODE` and `AUTH_SERVICE_TOKEN`; add OpenBao/S3 local provider block. |
| `deploy/nomad/flowdoc-api.nomad.hcl:203` | Remove `AUTH_MODE = "jwt"`; remove the `AUTH_SERVICE_TOKEN` template line at `:263`; add explicit `API_BIND_HOST`/`COLLAB_BIND_HOST = "0.0.0.0"`. |
| `deploy/vm/README.md:54,87` | Remove `AUTH_MODE`; replace the service-token note with the service-JWT/CLI note. |
| `docker-compose.multi.yml:29-31,48,54-68` | Remove dev auth and `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`; add a generated JWT override/mount. Keep `0.0.0.0` binds. |
| `docker-compose.ha.yml:30,50,59` | Same. |
| `docker-compose.yml:33-49` (`server` full profile) | Add explicit JWT env or remove the legacy `server` profile; it currently has no auth env and would fail the new startup checks. |

### 6.5 Docs

Current-facing docs to update:

Rows that remove `apps/web`/sandbox references are also owned by the tree-v1
reset; they are listed so the final docs are internally consistent. This
project must at least remove the dev-token and `AUTH_MODE` references it owns.

| File | Lines / action |
| --- | --- |
| `README.md:311` | Remove the dev-auth bind explanation; state loopback default + explicit `0.0.0.0` in containers. |
| `README.md:73,189-243,833-835` | Remove the `apps/web` table row and every "sandbox"/`npm run dev:web` dual-client instruction; document `mise run dev` and the `apps/flowdoc-app` SPA as the only browser path. |
| `README.md:623-631,720-726,769,930` | Replace dev-mode identity/token text with JWT-only + CLI + Dex/BFF. |
| `docs/getting-started.md:34,125-134,204,305` | Remove the `apps/web` table row and the sandbox-path instructions; keep only the `mise run dev`/`app:dev` Dex+BFF flow. |
| `docs/getting-started.md:46,60-62,178-179,218,343` | Replace `AUTH_MODE=dev` onboarding with `mise run dev` + Dex; API-only uses `mise run token`. |
| `docs/operations.md:39,90-93,193,282,399` | Remove `AUTH_MODE`/service token rows; document the CLI and auth readiness. |
| `docs/SECURITY.md:109,117-118` | Remove dev mode; describe the single JWT path and service JWTs. |
| `docs/API.md:25-26,49,55` | Remove dev-token and tokenless fallback sections. |
| `docs/http-api.md:16,66,86-89,115` | Remove `AUTH_MODE`, `/api/dev/token`, `/api/auth/config`. |
| `docs/editor.md:31` | Remove the "dev fallback" for `accessToken`; the editor requires a token. |
| `docs/troubleshooting.md:20,31-38,73-75` | Replace auth-mode errors with the new startup errors and `mise run token`. |
| `docs/concepts.md:12,30` | Remove `apps/web` from the architecture diagram and table; the only browser client is `apps/flowdoc-app` (Go BFF + its SPA). |
| `docs/runbooks/flowdoc-import-export.md:82-99,154` | Replace `AUTH_MODE=dev` smoke commands with `COLLAB_API_TOKEN="$(mise run token ...)"`. |
| `docs/openapi.json:141-199,200-...` | Remove `/api/auth/config` and `/api/dev/token` paths and their schemas. |
| `docs/guide.html` | Regenerate with `mise run docs:html`; never hand-edit. |
| `docs/adr/0012-jwt-roles-and-enforcement.md:46` | Mark the dev-mode paragraph as superseded; add/reference a new ADR for JWT-only auth. |
| `docs/adr/0021-ci-and-executable-verification.md:24` | Replace the `AUTH_MODE=dev` CI description. |
| `docs/superpowers/plans/*`, `docs/superpowers/specs/*` | Leave historical plans unchanged; add a note only where a plan is still executed. |

---

## 7. Staged cutover

Each stage ends with a green gate. Stages 1–3 can ship independently; stage 4
is the irreversible code cutover and must land with all conversions complete.

### Stage 1 — Test issuer and signer library

**Work:**

- Add `auth-sign.ts`, `test-auth.test-helpers.ts`,
  `test-auth-setup.test-helpers.ts`, `vitest.config.ts`.
- Add `scripts/lib/token-issuer.mjs`.
- Convert `auth.test.ts`, `collab-config.test.ts`, and the tree grant tests to
  the helper. Leave dev mode available for the rest.

**Green gate:**

```bash
cd packages/server && npx vitest run src/auth.test.ts src/collab-config.test.ts
npm test -w @lexical-collab/server
```

No production behavior changes. Safe to ship alone.

### Stage 2 — Local stack and SPA via Dex

**Work:**

- Add the `dev` compose profile and the dev OpenBao init.
- Update `.env.app.example` to OpenBao/S3 and remove `AUTH_MODE` /
  `AUTH_SERVICE_TOKEN`.
- Change `mise run dev` / `npm run dev` to the app stack.
- Update `scripts/app-stack.mjs` start order (Node → BFF/JWKS → WS readiness)
  and dependency checks.
- Treat `apps/web` as unsupported and heading for deletion by the tree-v1
  reset. This project does not convert it, does not keep a second browser
  client, and does not maintain a dual-client local-stack path. If `apps/web`
  is still present when this stage lands (the reset may finish later), its
  dev-token code must not be used as a reference or kept working.

**Green gate:**

```bash
mise run dev
# browser: Dex login as demo@flowdoc.local / flowdoc-demo, create + edit a doc,
# open a second tab and see sync
mise run app:e2e
npm run typecheck
```

Dev mode still exists on the server, so this stage can be reverted without
breaking the old path.

### Stage 3 — Convert tests, scripts, and CI

**Work:**

- Convert all 9 `signDevToken` test files, 13 `AUTH_MODE` test files, 13
  `AccessClaims` constructions, 5 wildcard tests, and 9 service-token tests.
- Update `postgres-integration-env.ts`.
- Convert the 15 in-scope scripts and the multi/HA compose stacks. The two
  `apps/web` Playwright scripts are deleted by the tree-v1 reset, not converted.
- Update `.github/workflows/ci.yml`, `scripts/ci.mjs`, and add
  `scripts/auth-parity-smoke.mjs`.
- Add the service-token claim support in the server (behind the new claims,
  still with `AUTH_MODE` present but unused by tests).

**Green gate:**

```bash
env -u AUTH_MODE npm test -w @lexical-collab/server
mise run ci
mise run ci:parity
npm run test:multi
npm run test:tree-multi
```

The suite must pass with `AUTH_MODE` absent from the shell.

### Stage 4 — Delete dev surfaces

**Work:**

- Delete `auth-dev.ts`, `dev-token-http.test.ts`, `/api/dev/token`,
  `/api/auth/config`, wildcard fields/branches, `getDevUser`, static service
  token comparison, dev env/flags/binds, and the dev route coverage entry.
- Add the startup refusals and the auth readiness probe.
- Remove `/api/dev/token` and `/api/auth/config` from OpenAPI.
- Update `observability.ts` and `tree/route-coverage.ts`.
- If `apps/web` still exists in the tree, the tree-v1 reset must delete it
  before or in the same release. This project does not keep `/api/dev/token`
  alive for it.

**Green gate:**

```bash
npm run typecheck
npm run build
env -u AUTH_MODE npm test -w @lexical-collab/server
mise run ci
mise run ci:parity
mise run app:e2e
```

Also run the negative checks in §8. This is the cutover: after it, `AUTH_MODE`
and `AUTH_SERVICE_TOKEN` are startup errors, and `/api/dev/token` is a 404.

### Stage 5 — Deployment artifacts and docs

**Work:**

- Update Nomad, VM docs, compose profiles, `.env.example`, and all
  current-facing docs.
- Add the new ADR and mark ADR 0012/0021 as amended.
- Regenerate `docs/guide.html`, `docs/mcp-tools.json` if needed.

**Green gate:**

```bash
npm run docs:mcp:check
npm run docs:html:check
npm test -w @lexical-collab/server -- src/nomad-production-config.test.ts
git grep -n "AUTH_MODE" -- ':!docs/superpowers' ':!node_modules'
```

The final grep should return only historical documents and this design.

---

## 8. Verification

### 8.1 No dev route exists

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:3000/api/dev/token
# 404

curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/auth/config
# 404
```

Run both with no token and with a valid JWT. A `401`/`403` is a failure: it means
the route still exists behind an auth guard.

### 8.2 JWT-only startup fails closed

```bash
AUTH_MODE=dev node packages/server/dist/index.js
# exits non-zero with "AUTH_MODE was removed"

AUTH_MODE=jwt node packages/server/dist/index.js
# also exits non-zero: the setting itself is gone

ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true node packages/server/dist/index.js
# exits non-zero

AUTH_SERVICE_TOKEN=legacy node packages/server/dist/index.js
# exits non-zero

AUTH_JWKS_URL=https://issuer.example/jwks AUTH_PUBLIC_KEY_FILE=/tmp/key.pem \
  node packages/server/dist/index.js
# exits non-zero (both key sources set)

node packages/server/dist/index.js
# exits non-zero (no key source)
```

### 8.3 Tests run without dev mode

```bash
env -u AUTH_MODE -u AUTH_SERVICE_TOKEN npm test -w @lexical-collab/server
# all tests pass

env -u AUTH_MODE -u AUTH_SERVICE_TOKEN npm run typecheck
# passes
```

### 8.4 JWT authorization behavior

```bash
# No token -> 401
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/buckets

# Forged token -> 401
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'Authorization: Bearer not-a-jwt' http://127.0.0.1:3000/api/buckets

# Real token -> 200
TOKEN="$(mise run token -- --bucket default --role owner --name 'Verify')"
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/buckets

# Cross-bucket access -> 403/404, never 200
OTHER="$(mise run token -- --bucket other --role owner --name 'Other')"
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer $OTHER" \
  http://127.0.0.1:3000/api/buckets/default/documents
```

### 8.5 Browser flow via Dex

```bash
mise run dev
# open http://localhost:5173
# sign in as demo@flowdoc.local / flowdoc-demo
# create a document, edit it, open a second tab, confirm sync
mise run app:e2e
```

`app:e2e` proves Dex login, two-tab collaboration, and the showcase flow
(`scripts/app-e2e.mjs:20-54`). It must not use `/api/dev/token`.

### 8.6 Parity smoke

```bash
mise run ci:parity
```

This is the JWT + OpenBao + S3 proof described in §5.5.2. It must show:
`404` for both dev routes, `401` for anonymous API access, `200` for a CLI-minted
token, and a successful encrypted asset round-trip.

### 8.7 Repository checks

```bash
git grep -n "AUTH_MODE" -- ':!docs/superpowers' ':!node_modules' ':!packages/server/dist'
git grep -n "signDevToken\|getDevUser\|wildcardClaims\|ALLOW_UNSAFE_PUBLIC_DEV_AUTH" \
  -- ':!docs/superpowers' ':!node_modules' ':!packages/server/dist'
npm run docs:check
```

Expected: no production/test/script hits. Only historical design/plan documents
and this file may mention the removed symbols.

---

## 9. Risks and open questions

1. **Service-account model (human decision).** This design replaces the opaque
   `AUTH_SERVICE_TOKEN` with issuer-signed JWTs carrying `service: true` and
   `admin: true`. That is one identity path and removes a permanent secret, but
   it means bucket bootstrap requires a signing key and a CLI. If the human
   prefers to keep an opaque service credential for bootstrapping, the design
   must reintroduce a second credential type; that conflicts with the "one
   identity path" goal. The admin claim is not wider than today's service token,
   but it is powerful: approve the `service`/`admin` claim names, the
   `admin`-requires-`service` rule, and the 15-minute cap.
   **Critical operational sub-question:** who mints production service tokens?
   The design assumes the deployment controls a FlowDoc issuer key (the Go BFF
   or an equivalent sidecar) that can sign `service`/`admin` claims. If
   production uses an external OIDC provider that cannot issue custom FlowDoc
   claims, there is no key the operator can use with `mise run token`. In that
   case the deployment must either run a FlowDoc issuer with a provisioned
   signing key or keep `AUTH_SERVICE_TOKEN` as a documented exception. The
   human must choose before Stage 4, because removing the static token without
   a production minting path would remove bucket administration from
   production.

2. **Tree grants from the Go BFF (human/product decision).** The BFF emits no
   `treeGrants`, so BFF-issued tokens cannot access tree routes. The
   `apps/flowdoc-app/web` SPA does not use them today. If tree authoring is
   expected through Dex login, the BFF needs a grant resolver and a
   `treeGrants` claim, and the human must define the demo policy (tree-wide
   owner? per-node roles?). Without that decision, tree authoring remains an
   API/CLI workflow.

3. **BFF token TTL above 15 minutes (human/ops decision).** The design rejects
   `FLOWDOC_TOKEN_TTL > 15m` at BFF startup because the Node verifier rejects
   longer tokens (`auth-jwt.ts:108-115`). If an operator needs longer-lived
   tokens, the server cap must be raised deliberately; do not silently clamp.

4. **Hard-fail rollout (human/ops decision).** `AUTH_MODE` and
   `AUTH_SERVICE_TOKEN` become startup errors. Existing deployments must remove
   them in the same release. If a staged rollout needs one release of
   warnings, the human must choose that; the design recommends hard failure so
   a stale manifest cannot run in an ambiguous state.

5. **Local dev secrets (human/security decision).** The design uses an
   auto-generated BFF signing key (`.data/flowdoc-app-signing-key.pem`,
   `BFF_ALLOW_EPHEMERAL_KEY=true`) and a dev OpenBao token in `.data/`. That is
   convenient and non-production, but it means local tokens die when the key is
   deleted and the OpenBao token is a bearer secret on disk. Confirm this is
   acceptable, or require a `mise run dev:keys` provisioning step with
   documented file permissions.

6. **`/api/auth/config` compatibility (human decision).** The design deletes it.
   If an external client still polls it, keep a one-release compatibility route
   returning `{mode: "jwt"}` and delete it in the next release. `apps/web` is
   retired by the tree-v1 reset, so no in-repo consumer remains; only an
   out-of-repo client would justify the compatibility route.
