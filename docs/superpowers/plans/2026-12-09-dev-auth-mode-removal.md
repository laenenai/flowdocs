# Removing `AUTH_MODE=dev` — JWT-only Server Authentication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the server's development identity path so every REST request and Hocuspocus connection verifies a signed Ed25519 JWT, while tests, local Dex/BFF development, the CLI, and CI all use that same path.

**Architecture:** One verifier configuration feeds REST and collaboration: either `AUTH_JWKS_URL` or a parsed `AUTH_PUBLIC_KEY_FILE`, pinned to `EdDSA`, `AUTH_ISSUER`, and `AUTH_AUDIENCE`. Tests install a per-worker Ed25519 keypair before `env.ts` loads; scripts and CI mint real tokens with the shared `auth-sign` code; local browser development runs Dex + the Go BFF + the Node API; a Docker-backed parity job proves JWT + OpenBao + S3 together. All dev branches, routes, flags, and the static service token are deleted, not aliased.

**Tech Stack:** Node 22, TypeScript, Express, Hocuspocus, `jose`, Vitest, Go (BFF), Docker Compose (Dex, OpenBao, SeaweedFS, Postgres, Redis), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-09-dev-auth-mode-removal-design.md`

## Global Constraints

- Token lifetime ceiling: `exp - iat` and `exp - now` must not exceed **900 seconds**; the BFF default is **5 minutes** and `FLOWDOC_TOKEN_TTL > 15m` is a startup error.
- Exactly one of `AUTH_JWKS_URL` or `AUTH_PUBLIC_KEY_FILE` must be set; both set is a startup error; neither set is a startup error.
- `AUTH_ISSUER` is required and non-empty; `AUTH_AUDIENCE` defaults to `lexical-collab`.
- `API_BIND_HOST` and `COLLAB_BIND_HOST` default to `127.0.0.1` in every environment; container/production deployments set `0.0.0.0` explicitly.
- No **new** npm package, Go module, or container image. Use `jose`, Node's `crypto`, and the existing Postgres/Redis/Dex/OpenBao/SeaweedFS images.
- `AUTH_MODE` must not survive as a no-op, alias, warning, or ignored setting. Any non-empty value is a startup refusal, including `AUTH_MODE=jwt`.
- No test-only identity bypass or `NODE_ENV=test` fixture in the production binary. Tests use a real signature and the production verifier.
- No long-lived shared service secret, wildcard actor, or tokenless fallback. Service accounts are short-lived JWTs carrying `service` / `admin`.
- Do not weaken issuer, audience, expiry, scope, or grant verification to make tests or scripts easier.
- `apps/web` is retired by the tree-v1 project. This plan does not modify or depend on it; the only browser client is `apps/flowdoc-app` (Go BFF + SPA).
- Do not depend on tree-v1 deletions (document-template routes, requirements, review routes, `templateRoles`) or design tree-grant semantics. Token/collaboration changes stay generic; preserve claim passthrough.
- Default unit/integration tests must stay fast: no Dex, OpenBao, S3, or network; only the dedicated parity smoke starts the Docker stack.
- Every test run in this plan that includes integration tests uses `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical`.

## Review Focus

Five input/failure classes most likely to bite, most likely first. Each is pinned by a test in the task that owns the code.

1. **A stale `AUTH_MODE` or `AUTH_SERVICE_TOKEN` survives in a test file, script, `.env`, Compose file, or Nomad manifest.** A reasonable person expects the process to refuse to start, not silently run an ambiguous mode. Pinned by Task 12's startup-refusal tests, Task 10's script scan, and Task 16's docs/manifest scan.
2. **A token is expired, over 900 seconds, or outside the 5-second clock skew.** A reasonable client expects `401 Invalid or expired access token`, never acceptance. Pinned by Task 1's TTL tests and Task 14's clock-skew tests.
3. **An issuer mistake or forged payload produces `admin` without `service`, a non-boolean `service`/`admin`, or an `admin` non-owner.** A reasonable operator expects the token to be invalid, not half-privileged. Pinned by Task 7's claim-validation tests.
4. **JWKS is unreachable, rotated to a non-Ed25519 key, or briefly unavailable.** A reasonable operator expects readiness to fail closed and recover, not accept tokens until the first request. Pinned by Task 14's loopback-JWKS readiness tests.
5. **A developer starts the browser stack without Dex, OpenBao, or S3.** A reasonable developer expects an actionable "run `mise run up`" failure before any server starts, never an unauthenticated or half-started stack. Pinned by Task 6's dependency-check test.

---

## File Structure

**Server auth core**

- `packages/server/src/auth-sign.ts` — shared claim construction and Ed25519 signing; must not import `env.ts`.
- `packages/server/src/auth-types.ts` — `AccessClaims` gains `service` / `admin`, loses `wildcard`.
- `packages/server/src/auth-jwt.ts` — verifier, claim parsing, service/admin invariants, legacy-claim refusal.
- `packages/server/src/auth-request.ts` — verifier construction, REST entry point, startup auth assertion.
- `packages/server/src/auth.ts` — connection/scope authorization; no dev or static-token branch.
- `packages/server/src/auth-readiness.ts` — key-file/JWKS readiness probe with short caches.
- `packages/server/src/env.ts` — JWT-only environment contract and removed-variable refusals.
- `packages/server/src/index.ts` — startup auth assertion and readiness wiring.
- `packages/server/src/readiness.ts` — includes the auth verifier probe.

**Test infrastructure**

- `packages/server/vitest.config.ts` — registers the auth setup file.
- `packages/server/src/test-auth.test-helpers.ts` — per-worker keypair, `testAuthEnv`, `mintTestToken`, token builders.
- `packages/server/src/test-auth-setup.test-helpers.ts` — Vitest `setupFiles` entry that runs before `env.ts` loads.

**CLI, scripts, local stack, CI**

- `packages/server/src/token-cli.ts` — `flowdoc-token` / `mise run token` implementation.
- `scripts/lib/token-issuer.mjs` — plain-ESM per-run issuer for scripts and CI.
- `scripts/app-stack.mjs` — production-shaped startup order and dependency checks.
- `docker-compose.yml`, `docker-compose.multi.yml`, `docker-compose.ha.yml` — dev/JWT proof topology.
- `.env.app.example`, `.env.example` — production-shaped local defaults.
- `scripts/auth-parity-smoke.mjs` — JWT + OpenBao + S3 parity proof.
- `.github/workflows/ci.yml` — unit job without `AUTH_MODE`, plus the parity job.

**Deleted**

- `packages/server/src/auth-dev.ts`
- `packages/server/src/dev-token-http.test.ts`
- `/api/dev/token`, `/api/auth/config`, the dev body parser, and the six dev-only request helpers in `packages/server/src/api.ts`.
- `wildcard` claims and every wildcard branch in `auth.ts`, `auth-request.ts`, `auth-types.ts`, `tree/claims.ts`, `tree/routes.ts`, `tree/event-stream.ts`.

---

### Task 1: Shared JWT Claim Builder and Signer

**Files:**
- Create: `packages/server/src/auth-sign.ts`
- Test: `packages/server/src/auth-sign.test.ts`

**Interfaces:**
- Consumes: `Actor`, `DocumentRole`, `TemplateRoleGrants`, `TreeGrant`, `isDocumentRole`, `parseTemplateRoleGrants` from `auth-types.ts`; `parseTreeGrants`, `parseNodeRoleGrants`, `TREE_GRANT_LIMITS` from `tree/claims.ts`; `validateBucketName`, `validateTokenPrefix` from `scope.ts`.
- Produces:
  - `type SignAccessTokenInput = { actor: Actor; bucket: string; prefix?: string; role: DocumentRole; documentId?: string; templateRoles?: unknown; treeGrants?: unknown; nodeRoles?: unknown; service?: boolean; admin?: boolean; issuer: string; audience: string; ttlSeconds?: number; nowSeconds?: number }`
  - `function accessTokenClaims(input: SignAccessTokenInput): Record<string, unknown>`
  - `async function signAccessToken(input: SignAccessTokenInput, privateKey: CryptoKey | KeyObject): Promise<string>`
  - `function assertServiceAdminRules(input: Pick<SignAccessTokenInput, 'role' | 'service' | 'admin'>): void`

- [ ] **Step 1: Write the failing tests**

`packages/server/src/auth-sign.test.ts`:

```ts
import {generateKeyPairSync} from 'node:crypto';
import {importSPKI} from 'jose';
import {describe, expect, it} from 'vitest';
import {accessTokenClaims, signAccessToken} from './auth-sign.js';
import {createJwtVerifier} from './auth-jwt.js';

const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const publicPem = publicKey.export({type: 'spki', format: 'pem'}).toString();

async function verify(token: string) {
  return createJwtVerifier({
    audience: 'flowdoc-test',
    issuer: 'https://issuer.test.flowdoc.invalid',
    key: await importSPKI(publicPem, 'Ed25519'),
  })(token);
}

it('signs claims the production verifier accepts', async () => {
  const token = await signAccessToken({
    actor: {id: 'user_1', name: 'Ada Lovelace', color: '#2563eb'},
    bucket: 'acme',
    prefix: 'contracts/',
    role: 'editor',
    issuer: 'https://issuer.test.flowdoc.invalid',
    audience: 'flowdoc-test',
  }, privateKey);
  await expect(verify(token)).resolves.toMatchObject({
    bucket: 'acme', prefix: 'contracts/', role: 'editor',
    actor: {id: 'user_1', name: 'Ada Lovelace', color: '#2563eb'},
  });
});

it('refuses TTLs above the 900-second server cap', () => {
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'owner',
    issuer: 'i', audience: 'a', ttlSeconds: 901,
  })).toThrow('must not exceed 900 seconds');
});

it('rejects admin without service and admin with a non-owner role', () => {
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'owner',
    issuer: 'i', audience: 'a', admin: true,
  })).toThrow('admin requires service');
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'viewer',
    issuer: 'i', audience: 'a', service: true, admin: true,
  })).toThrow('admin tokens must be owner tokens');
});

it('emits the service and admin claims together', () => {
  expect(accessTokenClaims({
    actor: {id: 'svc', name: 'Service'}, bucket: 'default', role: 'owner',
    issuer: 'i', audience: 'a', service: true, admin: true,
  })).toMatchObject({service: true, admin: true, role: 'owner'});
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/auth-sign.test.ts`
Expected: FAIL — cannot resolve `./auth-sign.js`.

- [ ] **Step 3: Implement `auth-sign.ts` without importing `env.ts`**

`accessTokenClaims` validates `role`, bucket, prefix, template roles, tree grants, node roles, and calls `assertServiceAdminRules`. It builds `iss`, `aud`, `sub`, `name`, `bucket`, `prefix`, `role`, `iat`, `nbf`, `exp`, plus `doc`, `color`, `templateRoles`, `treeGrants`, `nodeRoles` only when present; `service`/`admin` only when true. Default TTL is **300 seconds**; reject anything outside `1..900`. `signAccessToken` sets `{alg: 'EdDSA', typ: 'JWT'}` and signs.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/auth-sign.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-sign.ts packages/server/src/auth-sign.test.ts
git commit -m "feat(server): extract shared JWT signing library"
```

---

### Task 2: Per-Worker Test Issuer and Token Builders

**Files:**
- Create: `packages/server/src/test-auth.test-helpers.ts`
- Create: `packages/server/src/test-auth-setup.test-helpers.ts`
- Test: `packages/server/src/test-auth.test.ts`

**Interfaces:**
- Consumes: `signAccessToken`, `accessTokenClaims` from Task 1.
- Produces:
  - `installTestAuthEnvironment(options?: {jwtOnly?: boolean}): void`
  - `testAuthEnv(): NodeJS.ProcessEnv`
  - `testPublicKeyPem(): string`
  - `type TestTokenInput = { actor?: {id: string; name: string; color?: string}; bucket?: string; prefix?: string; role?: DocumentRole; documentId?: string; templateRoles?: unknown; treeGrants?: unknown; nodeRoles?: unknown; service?: boolean; admin?: boolean; expiresInSeconds?: number; issuer?: string; audience?: string }`
  - `mintTestToken(input?: TestTokenInput): Promise<string>`
  - `ownerToken`, `viewerToken`, `scopedToken`, `serviceToken`, `adminToken` with the signatures in the spec §5.2.3.

- [ ] **Step 1: Write the failing tests**

`packages/server/src/test-auth.test.ts`:

```ts
import {readFileSync} from 'node:fs';
import {importSPKI} from 'jose';
import {describe, expect, it} from 'vitest';
import {createJwtVerifier} from './auth-jwt.js';
import {
  adminToken, installTestAuthEnvironment, mintTestToken,
  testAuthEnv, testPublicKeyPem,
} from './test-auth.test-helpers.js';

installTestAuthEnvironment();

it('installs a per-process public key', () => {
  const env = testAuthEnv();
  expect(env.AUTH_PUBLIC_KEY_FILE).toContain(`${process.pid}`);
  expect(readFileSync(env.AUTH_PUBLIC_KEY_FILE!, 'utf8')).toBe(testPublicKeyPem());
});

it('mints tokens accepted by the real verifier', async () => {
  const verifier = createJwtVerifier({
    audience: testAuthEnv().AUTH_AUDIENCE!,
    issuer: testAuthEnv().AUTH_ISSUER!,
    key: await importSPKI(testPublicKeyPem(), 'Ed25519'),
  });
  await expect(verifier(await mintTestToken({role: 'editor'})))
    .resolves.toMatchObject({role: 'editor', bucket: 'acme'});
});

it('mints service and admin tokens', async () => {
  await expect(adminToken()).resolves.toEqual(expect.any(String));
});

it('is idempotent within a worker', () => {
  const first = testAuthEnv().AUTH_PUBLIC_KEY_FILE;
  installTestAuthEnvironment();
  expect(testAuthEnv().AUTH_PUBLIC_KEY_FILE).toBe(first);
});

it('refuses a TTL above 900 seconds', async () => {
  await expect(mintTestToken({expiresInSeconds: 901}))
    .rejects.toThrow('must not exceed 900 seconds');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/test-auth.test.ts`
Expected: FAIL — cannot resolve `./test-auth.test-helpers.js`.

- [ ] **Step 3: Implement the helper and setup module**

Use `mkdtempSync(path.join(tmpdir(), 'flowdoc-test-auth-<pid>-'))`, `generateKeyPairSync('ed25519')`, `writeFileSync` for `public.pem` (SPKI) and `private.pem` (PKCS#8, mode `0o600`). Cache all state at module scope. `installTestAuthEnvironment` sets:

```ts
AUTH_MODE = ''; ALLOW_UNSAFE_PUBLIC_DEV_AUTH = ''; AUTH_SERVICE_TOKEN = ''; AUTH_JWKS_URL = '';
AUTH_ISSUER = 'https://issuer.test.flowdoc.invalid';
AUTH_AUDIENCE = 'flowdoc-test';
AUTH_PUBLIC_KEY_FILE = <temp>/public.pem;
TEST_AUTH_PRIVATE_KEY_FILE = <temp>/private.pem;
TEST_AUTH_ISSUER = AUTH_ISSUER; TEST_AUTH_AUDIENCE = AUTH_AUDIENCE;
```

`jwtOnly` is accepted so a pre-Stage-3 run can keep the ambient mode; the default is `true`. `mintTestToken` loads the private key with `importPKCS8` once, calls `signAccessToken`, defaults actor `{id:'test-user', name:'Test User', color:'#64748b'}`, bucket `acme`, prefix `''`, role `owner`, TTL `300`, and refuses TTLs above `900`.

`test-auth-setup.test-helpers.ts` contains only:

```ts
import {installTestAuthEnvironment} from './test-auth.test-helpers.js';
installTestAuthEnvironment();
```

Vitest runs `setupFiles` before evaluating the test file's static import graph, so `env.ts` sees this environment on its first load. Each worker gets its own setup invocation, keypair, temp directory, and module graph; child-process tests pass `testAuthEnv()` so the child verifies tokens minted by the parent. Do **not** register the setup in a Vitest config yet; Task 9 registers it after all tests are converted. Do not import `env.ts` from either helper.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/test-auth.test.ts`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/test-auth.test-helpers.ts \
  packages/server/src/test-auth-setup.test-helpers.ts \
  packages/server/src/test-auth.test.ts
git commit -m "test(server): add per-worker JWT test issuer"
```

---

### Task 3: Script Token Issuer

**Files:**
- Create: `scripts/lib/token-issuer.mjs`
- Test: `scripts/lib/token-issuer.test.mjs`

**Interfaces:**
- Produces:
  - `async function createTokenIssuer(options?: {issuer?: string; audience?: string; ttlSeconds?: number; dir?: string; privateKeyFile?: string}): Promise<{issuer: string; audience: string; publicKeyFile?: string; privateKeyFile: string; mint(input?: object): Promise<string>; env(extra?: object): Record<string, string>; cleanup(): void}>`
  - `async function createCiIssuer(options?: object): Promise<...>` — an alias that writes under `tmpdir()`.
  - `async function mintFromEnvironment(input: object): Promise<string>` — loads `.env` then `.env.app` without overriding existing values, resolves the key from `FLOWDOC_TOKEN_SIGNING_KEY_FILE`, then `BFF_SIGNING_KEY_FILE`, then `.data/flowdoc-app-signing-key.pem`, and issuer/audience from `AUTH_ISSUER`/`AUTH_AUDIENCE`.

- [ ] **Step 1: Write the failing test**

`scripts/lib/token-issuer.test.mjs`:

```js
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync, statSync} from 'node:fs';
import {importSPKI, jwtVerify} from 'jose';
import {createTokenIssuer} from './token-issuer.mjs';

test('writes a keypair and mints verifiable tokens', async () => {
  const issuer = await createTokenIssuer({ttlSeconds: 60});
  try {
    assert.match(issuer.env().AUTH_PUBLIC_KEY_FILE, /public\.pem$/);
    assert.equal(statSync(issuer.privateKeyFile).mode & 0o777, 0o600);
    const token = await issuer.mint({bucket: 'acme', role: 'editor', actor: {id: 'a', name: 'Ada'}});
    const key = await importSPKI(readFileSync(issuer.env().AUTH_PUBLIC_KEY_FILE, 'utf8'), 'Ed25519');
    const {payload} = await jwtVerify(token, key, {issuer: issuer.issuer, audience: issuer.audience});
    assert.equal(payload.role, 'editor');
    assert.equal(payload.bucket, 'acme');
  } finally {
    issuer.cleanup();
  }
});

test('refuses a TTL above 900 seconds', async () => {
  await assert.rejects(() => createTokenIssuer({ttlSeconds: 901}), /900/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/lib/token-issuer.test.mjs`
Expected: FAIL — cannot find `./token-issuer.mjs`.

- [ ] **Step 3: Implement the ESM helper**

Use `createRequire(path.join(ROOT, 'packages/server/package.json'))` to load `jose`. Generate `generateKeyPairSync('ed25519')`, export SPKI/PKCS#8 PEMs, and `mkdtempSync` under `tmpdir()`. `mint` builds the same claim names as `auth-sign.ts`, rejects `ttlSeconds > 900`, and sets `iat`, `nbf`, `exp`. `cleanup` removes the temp directory. The helper must never print a token.

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test scripts/lib/token-issuer.test.mjs`
Expected: PASS, 2 tests.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/token-issuer.mjs scripts/lib/token-issuer.test.mjs
git commit -m "feat(scripts): add per-run JWT issuer"
```

---

### Task 4: `flowdoc-token` CLI and `mise run token`

**Files:**
- Create: `packages/server/src/token-cli.ts`
- Test: `packages/server/src/token-cli.test.ts`
- Modify: `packages/server/package.json`
- Modify: `mise.toml`

**Interfaces:**
- Consumes: `accessTokenClaims`, `signAccessToken` from Task 1.
- Produces:
  - `type TokenCliDeps = {env?: NodeJS.ProcessEnv; stdout?: (line: string) => void; now?: () => number}`
  - `async function runTokenCli(argv: string[], deps?: TokenCliDeps): Promise<void>`
  - `function parseTokenArgs(argv: string[]): TokenCliOptions`
  - npm bin `flowdoc-token` -> `./dist/token-cli.js`; `mise run token` -> `tsx packages/server/src/token-cli.ts`.

- [ ] **Step 1: Write the failing tests**

`packages/server/src/token-cli.test.ts`:

```ts
import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {importSPKI} from 'jose';
import {afterEach, expect, it} from 'vitest';
import {createJwtVerifier} from './auth-jwt.js';
import {runTokenCli} from './token-cli.js';

const dirs: string[] = [];
function keyPair() {
  const dir = mkdtempSync(path.join(tmpdir(), 'flowdoc-token-cli-'));
  dirs.push(dir);
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const privateFile = path.join(dir, 'private.pem');
  const publicFile = path.join(dir, 'public.pem');
  writeFileSync(privateFile, privateKey.export({type: 'pkcs8', format: 'pem'}));
  writeFileSync(publicFile, publicKey.export({type: 'spki', format: 'pem'}));
  return {privateFile, publicFile};
}
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, {force: true, recursive: true})));

it('mints a token accepted by the verifier', async () => {
  const {privateFile, publicFile} = keyPair();
  let out = '';
  await runTokenCli([
    '--bucket', 'acme', '--role', 'editor', '--name', 'Ada',
    '--issuer', 'https://issuer.test', '--audience', 'flowdoc-test',
    '--signing-key-file', privateFile,
  ], {stdout: (line) => { out = line; }});
  const verify = createJwtVerifier({
    audience: 'flowdoc-test', issuer: 'https://issuer.test',
    key: await importSPKI(readFileSync(publicFile, 'utf8'), 'Ed25519'),
  });
  await expect(verify(out.trim())).resolves.toMatchObject({bucket: 'acme', role: 'editor'});
});

it('rejects --ttl above 15m and --admin without --service', async () => {
  const {privateFile} = keyPair();
  await expect(runTokenCli(['--name', 'Ada', '--ttl', '16m', '--signing-key-file', privateFile]))
    .rejects.toThrow('15m');
  await expect(runTokenCli(['--name', 'Ada', '--admin', '--signing-key-file', privateFile]))
    .rejects.toThrow(/requires .*service/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/token-cli.test.ts`
Expected: FAIL — cannot resolve `./token-cli.js`.

- [ ] **Step 3: Implement the CLI**

Support every flag in spec §5.3.1. `runTokenCli` parses flags, loads `.env` and `.env.app` with `dotenv` without overriding explicit flags, resolves the signing key (`--signing-key-file`, `FLOWDOC_TOKEN_SIGNING_KEY_FILE`, `BFF_SIGNING_KEY_FILE`, `.data/flowdoc-app-signing-key.pem`), and prints the bare token unless `--json`. `--init-issuer <dir>` writes `private.pem`/`public.pem` and exits. `--inspect` decodes without verifying; `--verify` uses `--jwks-url` or `--public-key-file`. Never log a token unless it is the requested output. `main()` catches errors, writes the message to stderr, and sets `process.exitCode = 1`.

Add `"bin": {"flowdoc-token": "./dist/token-cli.js"}` to `packages/server/package.json`, and:

```toml
[tasks.token]
description = "Mint a short-lived JWT for API-only work"
run = "tsx packages/server/src/token-cli.ts"
```

- [ ] **Step 4: Run the tests and build**

Run: `npm test -w @lexical-collab/server -- src/token-cli.test.ts && npm run build -w @lexical-collab/server`
Expected: PASS; `dist/token-cli.js` exists and has a `#!/usr/bin/env node` shebang.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/token-cli.ts packages/server/src/token-cli.test.ts \
  packages/server/package.json mise.toml
git commit -m "feat(cli): add flowdoc-token and mise run token"
```

---

### Task 5: Production-Shaped Dev Compose Profile and Environment

**Files:**
- Create: `scripts/local-stack.test.mjs`
- Modify: `docker-compose.yml`
- Modify: `.env.app.example`
- Modify: `mise.toml`
- Modify: `package.json`

**Interfaces:**
- Consumes: existing `dex`, `openbao`, `openbao-init`, `seaweedfs` service definitions.
- Produces: `dev` profile with `db`, `redis`, `dex`, `openbao`, `seaweedfs`, `openbao-init-dev`; `.data/openbao-token`; `mise run up` and `mise run dev`; `npm run dev` pointing at the app stack.

- [ ] **Step 1: Write the failing static test**

`scripts/local-stack.test.mjs`:

```js
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const compose = readFileSync('docker-compose.yml', 'utf8');
const env = readFileSync('.env.app.example', 'utf8');

test('dev profile defines the production-shaped dependencies', () => {
  for (const service of ['dex', 'openbao', 'seaweedfs', 'openbao-init-dev']) {
    assert.match(compose, new RegExp(`\\n  ${service}:`));
  }
  assert.match(compose, /profiles: \["dev"\]/);
  assert.match(compose, /\.\/\.data:\/token/);
  assert.match(compose, /\.data\/openbao-token/);
});

test('app env is JWT-only and uses OpenBao + S3', () => {
  assert.doesNotMatch(env, /AUTH_MODE|AUTH_SERVICE_TOKEN/);
  assert.match(env, /AUTH_JWKS_URL=http:\/\/localhost:8088\/\.well-known\/jwks\.json/);
  assert.match(env, /ENCRYPTION_PROVIDER=openbao/);
  assert.match(env, /STORAGE_PROVIDER=s3/);
  assert.match(env, /API_BIND_HOST=127\.0\.0\.1/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/local-stack.test.mjs`
Expected: FAIL — `openbao-init-dev` is missing and `.env.app.example` still has `AUTH_MODE` / `AUTH_SERVICE_TOKEN`.

- [ ] **Step 3: Implement the compose profile and environment**

In `docker-compose.yml`: add `dev` to the `dex` profiles (`["app", "dev"]`), add `dev` to `openbao` and `seaweedfs`, and add `openbao-init-dev`:

```yaml
  openbao-init-dev:
    image: quay.io/openbao/openbao:2.2.1
    profiles: ["dev"]
    depends_on:
      openbao:
        condition: service_healthy
    environment:
      BAO_ADDR: http://openbao:8200
      BAO_TOKEN: lexical-e2e-root
    volumes:
      - ./docker/openbao/policy.hcl:/etc/openbao/policy.hcl:ro
      - ./.data:/token
    entrypoint: ["/bin/sh", "-c"]
    command:
      - |
        set -eu
        bao secrets enable transit >/dev/null 2>&1 || true
        bao write -f transit/keys/lexical-documents >/dev/null
        bao policy write lexical-documents /etc/openbao/policy.hcl >/dev/null
        rm -f /token/openbao-token
        bao token create -policy=lexical-documents -ttl=24h -renewable=false -field=token > /token/openbao-token
        chmod 0600 /token/openbao-token
```

Replace `.env.app.example`'s Node block with the spec §5.4.2 block: `NODE_ENV=development`, `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical`, `REDIS_URL=redis://127.0.0.1:6379`, `API_BIND_HOST=127.0.0.1`, `COLLAB_BIND_HOST=127.0.0.1`, `AUTH_ISSUER=http://localhost:8088`, `AUTH_AUDIENCE=flowdoc`, `AUTH_JWKS_URL=http://localhost:8088/.well-known/jwks.json`, `AUTH_DISABLE_COLLECTION_ROUTES=false`, `CORS_ORIGIN=http://localhost:5173`, `AUTO_MIGRATE=true`, OpenBao and S3 blocks. Remove `AUTH_MODE` and `AUTH_SERVICE_TOKEN`. Keep the BFF block unchanged.

In `mise.toml`:

```toml
[tasks.up]
description = "Start local dependencies (Postgres, Redis, Dex, OpenBao, SeaweedFS)"
run = "docker compose --profile dev up -d --wait db redis dex openbao seaweedfs && docker compose --profile dev run --rm openbao-init-dev"

[tasks.dev]
description = "Start dependencies, then the Node API, Go BFF, and SPA"
run = "mise run up && node scripts/app-dev.mjs"
```

In root `package.json`: `"dev": "node scripts/app-dev.mjs"`, keep `"dev:server": "npm run dev -w @lexical-collab/server"`, change `"dev:web": "npm run dev -w @flowdoc/app-web"`. Remove the `concurrently` use for `dev`.

- [ ] **Step 4: Run the test and validate Compose**

Run: `node --test scripts/local-stack.test.mjs && docker compose --profile dev config >/dev/null`
Expected: PASS; Compose renders without error.

- [ ] **Step 5: Commit**

```bash
git add docker-compose.yml .env.app.example mise.toml package.json scripts/local-stack.test.mjs
git commit -m "feat(dev): run local stack with Dex, OpenBao, and S3"
```

---

### Task 6: App Stack Startup Order and Dependency Fail-Fast

**Files:**
- Modify: `scripts/app-stack.mjs`
- Create: `scripts/app-stack.test.mjs`

**Interfaces:**
- Produces:
  - `export async function waitForAppReadiness(input: {apiPort: number; wsHealthPort: number; bffOrigin: string; waitForHttp: typeof waitForHttp; child?: unknown}): Promise<void>` — order is API `/api/health`, BFF `/healthz`, BFF `/.well-known/jwks.json`, then WS `/ws/ready`.
  - `export async function checkDependencies(env: Record<string, string | undefined>): Promise<void>` — checks Postgres, Redis, Dex discovery, OpenBao, and S3; every failure names `mise run up`.
- Consumes: `startAppStack` from the existing module; Task 5's compose profile.

- [ ] **Step 1: Write the failing tests**

`scripts/app-stack.test.mjs`:

```js
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkDependencies, waitForAppReadiness} from './app-stack.mjs';

test('waits for the BFF and JWKS before websocket readiness', async () => {
  const calls = [];
  await waitForAppReadiness({
    apiPort: 3000, wsHealthPort: 1235, bffOrigin: 'http://localhost:8088',
    waitForHttp: async (url) => { calls.push(url); },
  });
  assert.deepEqual(calls.map((url) => new URL(url).pathname), [
    '/api/health', '/healthz', '/.well-known/jwks.json', '/ws/ready',
  ]);
});

test('missing Dex fails with an actionable dependency message', async () => {
  await assert.rejects(
    () => checkDependencies({
      DATABASE_URL: 'postgres://127.0.0.1:1/x',
      REDIS_URL: 'redis://127.0.0.1:1',
      OIDC_ISSUER: 'http://127.0.0.1:1/dex',
      OPENBAO_ADDR: 'http://127.0.0.1:1',
      S3_ENDPOINT: 'http://127.0.0.1:1',
    }),
    /mise run up/,
  );
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/app-stack.test.mjs`
Expected: FAIL — `waitForAppReadiness` / `checkDependencies` are not exported.

- [ ] **Step 3: Implement the startup order and dependency checks**

`startAppStack` must: start the Node API, wait for `/api/health`, start the Go BFF, wait for BFF `/healthz` and `/.well-known/jwks.json`, then wait for WS `/ws/ready`, then start Vite. This removes the current deadlock where `/ws/ready` is awaited before the BFF exists. Add Dex discovery (`${OIDC_ISSUER}/.well-known/openid-configuration`), OpenBao (`OPENBAO_ADDR`), and S3 (`S3_ENDPOINT`) to `checkDependencies`. Fail before spawning any server if a dependency is missing.

- [ ] **Step 4: Run the test and the app proof**

Run: `node --test scripts/app-stack.test.mjs`
Expected: PASS, 2 tests.
Run: `mise run app:dev` then, in another shell, `node scripts/app-e2e.mjs`
Expected: Dex login, two-tab sync, and showcase proof pass; `app:e2e` never calls `/api/dev/token`.

- [ ] **Step 5: Commit**

```bash
git add scripts/app-stack.mjs scripts/app-stack.test.mjs
git commit -m "feat(app): order startup around BFF JWKS readiness"
```

---

### Task 7: Service and Admin Claims

**Files:**
- Modify: `packages/server/src/auth-types.ts`
- Modify: `packages/server/src/auth-jwt.ts`
- Modify: `packages/server/src/auth.ts`
- Modify: `packages/server/src/env.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/tree/privacy-routes.ts`
- Test: `packages/server/src/auth-service-claims.test.ts`

**Interfaces:**
- Produces: `AccessClaims.service?: true`, `AccessClaims.admin?: true`; `RequestScope.service: boolean`, `RequestScope.admin: boolean`; verifier rejects `admin` without `service`, non-boolean flags, and `admin` with a non-`owner` role; `resolveScopeAccess` returns a requested bucket for admin tokens and the token's own bucket otherwise; `requireBucketAdmin` error text becomes `"Bucket administration requires a service-account token with the admin claim."`; `readServiceAuthor` error text says "service account".
- Consumes: Task 2's `mintTestToken`; existing `resolveScopeAccess`, `readServiceAuthor`.

- [ ] **Step 1: Write the failing tests**

`packages/server/src/auth-service-claims.test.ts`:

```ts
import {readFile} from 'node:fs/promises';
import {importPKCS8, SignJWT} from 'jose';
import {beforeAll, expect, it} from 'vitest';
import {
  installTestAuthEnvironment, mintTestToken, testAuthEnv,
} from './test-auth.test-helpers.js';

let auth: typeof import('./auth.js');
let authRequest: typeof import('./auth-request.js');

beforeAll(async () => {
  installTestAuthEnvironment();
  const {vi} = await import('vitest');
  vi.resetModules();
  auth = await import('./auth.js');
  authRequest = await import('./auth-request.js');
});

// Bypasses auth-sign's own validation to prove the verifier independently
// rejects the same shapes an issuer mistake could produce.
async function rawToken(payload: Record<string, unknown>) {
  const env = testAuthEnv();
  const key = await importPKCS8(readFile(env.TEST_AUTH_PRIVATE_KEY_FILE!, 'utf8'), 'Ed25519');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({bucket: 'acme', name: 'Ada', prefix: '', ...payload})
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject('raw')
    .setIssuer(env.AUTH_ISSUER!)
    .setAudience(env.AUTH_AUDIENCE!)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 300)
    .sign(key);
}

it('accepts a service admin token and widens only collection scope', async () => {
  const token = await mintTestToken({role: 'owner', service: true, admin: true});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  const scope = await auth.resolveScopeAccess(req, 'other');
  expect(scope).toMatchObject({admin: true, service: true, bucket: 'other', prefix: ''});
});

it('does not let a normal owner token list another bucket', async () => {
  const token = await mintTestToken({role: 'owner'});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  await expect(auth.resolveScopeAccess(req, 'other'))
    .rejects.toThrow('not valid for this bucket');
});

it('rejects admin without service at verification', async () => {
  await expect(authRequest.verifyAccessToken(await rawToken({role: 'owner', admin: true})))
    .rejects.toThrow('Invalid or expired');
});

it('rejects non-boolean service/admin and admin viewer tokens', async () => {
  await expect(authRequest.verifyAccessToken(await rawToken({role: 'owner', service: 'true'})))
    .rejects.toThrow('Invalid or expired');
  await expect(authRequest.verifyAccessToken(
    await rawToken({role: 'viewer', service: true, admin: true}),
  )).rejects.toThrow('Invalid or expired');
});

it('service without admin is not an independent privacy administrator', async () => {
  const token = await mintTestToken({role: 'owner', service: true});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  await expect(auth.resolveScopeAccess(req)).resolves.toMatchObject({service: true, admin: false});
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/auth-service-claims.test.ts`
Expected: FAIL — `service` / `admin` are not parsed and `admin` tokens are not privileged.

- [ ] **Step 3: Implement claim parsing and scope behavior**

In `auth-jwt.ts`, parse `service` and `admin` with a strict boolean reader; reject when present but not `true`/`false`; reject `admin === true && service !== true`; reject `admin === true && role !== 'owner'`. Return them on `AccessClaims`.

In `auth.ts`, after `verifyRequestTokenOrThrow`, if `claims.admin === true` return `{actor, admin: true, bucket: requestedBucket ?? claims.bucket, prefix: '', role: claims.role, service: claims.service === true, claims}` before the document-token/bucket-mismatch checks. Keep the static service-token branch until Task 13 so existing static-token tests still pass. Change `requireBucketAdmin` error text.

In `env.ts`, remove only the `AUTH_SERVICE_TOKEN` requirement inside the JWT block; keep reading the variable until Task 12/13 deletion. In `privacy-routes.ts`, require `scope.service && scope.admin` (wildcard remains accepted until Task 13). In `api.ts`, change the `readServiceAuthor` error strings from "service token" to "service account"; condition remains `scope.service`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/auth-service-claims.test.ts src/auth-jwt-mode.test.ts`
Expected: PASS; existing JWT verifier tests still pass.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-types.ts packages/server/src/auth-jwt.ts \
  packages/server/src/auth.ts packages/server/src/env.ts packages/server/src/api.ts \
  packages/server/src/tree/privacy-routes.ts packages/server/src/auth-service-claims.test.ts
git commit -m "feat(auth): verify service and admin JWT claims"
```

---

### Task 8: Convert Core Auth and Tree Tests off Dev Tokens and Wildcards

**Files:**
- Modify: `packages/server/src/auth.test.ts`
- Modify: `packages/server/src/collab-config.test.ts`
- Modify: `packages/server/src/templates/postgres.integration.test.ts`
- Modify: `packages/server/src/tree/content-access.integration.test.ts`
- Modify: `packages/server/src/tree/document-move-policy.integration.test.ts`
- Modify: `packages/server/src/tree/instantiate.integration.test.ts`
- Modify: `packages/server/src/tree/migration-grants.integration.test.ts`
- Modify: `packages/server/src/tree/migration.integration.test.ts`
- Modify: `packages/server/src/tree/privacy-routes.test.ts`
- Modify: `packages/server/src/tree/migration-gate.test.ts`
- Modify: `packages/server/src/tree/routes.test.ts`
- Modify: `packages/server/src/tree/claims.test.ts`
- Modify: `packages/server/src/tree/authoring-routes.test.ts`
- Modify: `packages/server/src/templates/access.test.ts`
- Modify: `packages/server/src/templates/lock.test.ts`
- Modify: `packages/server/src/templates/policy.test.ts`
- Modify: `packages/server/src/templates/requirements.test.ts`
- Modify: `packages/server/src/templates/reviews.test.ts`
- Modify: `packages/server/src/tree/event-hub.test.ts`
- Modify: `packages/server/src/tree/recipient-events.integration.test.ts`
- Modify: `packages/server/src/tree/tree-db.integration.test.ts`

**Interfaces:**
- Consumes: `installTestAuthEnvironment`, `mintTestToken`, `ownerToken`, `viewerToken`, `scopedToken`, `serviceToken`, `adminToken` from Task 2; `auth-sign` from Task 1.
- Produces: no test imports `signDevToken` or constructs `wildcard: true`; tree tests that intend access pass explicit `treeGrants`.

- [ ] **Step 1: Write one failing conversion assertion**

In `auth.test.ts`, replace the `describe('dev tokens')` block's first test with:

```ts
it('round-trips a document token with bucket and prefix', async () => {
  const token = await mintTestToken({
    actor: {id: 'dev:alice', name: 'Alice'},
    bucket: 'acme', documentId: DOCUMENT_ID, prefix: 'contracts/', role: 'commenter',
  });
  const claims = await verifyAccessToken(token);
  expect(claims).toMatchObject({
    bucket: 'acme', prefix: 'contracts/', documentId: DOCUMENT_ID,
    role: 'commenter', actor: {name: 'Alice'},
  });
});
```

In `tree/claims.test.ts`, add:

```ts
it('grants no tree access without treeGrants', () => {
  const claims = {actor: {id: 'u', name: 'U'}, bucket: 'acme', prefix: '', role: 'owner'} as const;
  expect(toTreeClaims(claims as never, {treeId: 't', bucket: 'acme', key: 'k'})).toBeNull();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical npm test -w @lexical-collab/server -- src/auth.test.ts src/tree/claims.test.ts`
Expected: FAIL — `signDevToken` still used, and the wildcard owner branch still returns a tree owner.

- [ ] **Step 3: Convert the files**

Replace every `signDevToken(...)` with `mintTestToken(...)` and call `installTestAuthEnvironment()` once per file before importing modules that read `env.ts` (use `vi.resetModules()` after installing). Replace `wildcard: true` with explicit `treeGrants` only where tree access is intended; otherwise remove it. Replace `wildcardClaims()` with `mintTestToken({bucket: '', role: 'owner'})` only where the test asserts tokenless behavior, and assert `401` instead. Replace `getDevUser` test imports with a local fixture actor or `SERVICE_ACTOR`.

- [ ] **Step 4: Run the converted tests**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical npm test -w @lexical-collab/server -- src/auth.test.ts src/collab-config.test.ts src/tree/claims.test.ts src/tree/routes.test.ts src/tree/privacy-routes.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth.test.ts packages/server/src/collab-config.test.ts \
  packages/server/src/templates/postgres.integration.test.ts \
  packages/server/src/tree/content-access.integration.test.ts \
  packages/server/src/tree/document-move-policy.integration.test.ts \
  packages/server/src/tree/instantiate.integration.test.ts \
  packages/server/src/tree/migration-grants.integration.test.ts \
  packages/server/src/tree/migration.integration.test.ts \
  packages/server/src/tree/privacy-routes.test.ts \
  packages/server/src/tree/migration-gate.test.ts \
  packages/server/src/tree/routes.test.ts \
  packages/server/src/tree/claims.test.ts \
  packages/server/src/tree/authoring-routes.test.ts \
  packages/server/src/templates/access.test.ts packages/server/src/templates/lock.test.ts \
  packages/server/src/templates/policy.test.ts packages/server/src/templates/requirements.test.ts \
  packages/server/src/templates/reviews.test.ts packages/server/src/tree/event-hub.test.ts \
  packages/server/src/tree/recipient-events.integration.test.ts \
  packages/server/src/tree/tree-db.integration.test.ts
git commit -m "test(server): convert auth and tree tests to the test issuer"
```

---

### Task 9: Enable the JWT-Only Test Setup and Convert HTTP/Integration Tests

**Files:**
- Create: `packages/server/vitest.config.ts`
- Modify: `packages/server/src/test-auth-setup.test-helpers.ts`
- Modify: `packages/server/src/flowdoc/postgres-integration-env.ts`
- Modify: `packages/server/src/api-auth-http.test.ts`
- Modify: `packages/server/src/api-expensive-limits.test.ts`
- Modify: `packages/server/src/api-ready.test.ts`
- Modify: `packages/server/src/assets-variants.test.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `packages/server/src/buckets-http.test.ts`
- Modify: `packages/server/src/crypto.test.ts`
- Modify: `packages/server/src/metrics.test.ts`
- Modify: `packages/server/src/nomad-production-config.test.ts`
- Modify: `packages/server/src/templates/create-http.test.ts`
- Modify: `packages/server/src/tree/migration.integration.test.ts`
- Modify: `packages/server/src/tree/migration-policy.test.ts`
- Modify: `packages/server/src/tree/runtime-role.integration.test.ts`

**Interfaces:**
- Consumes: Task 2 helper; Task 7 service/admin claims.
- Produces: `vitest.config.ts` with `test.setupFiles: ['./src/test-auth-setup.test-helpers.ts']` and `test.environment: 'node'`; `postgres-integration-env.ts` no longer sets `AUTH_MODE`; every test file runs under JWT unless it explicitly overrides `AUTH_*` and calls `vi.resetModules()`.

- [ ] **Step 1: Write the failing setup assertion**

Add to `auth-jwt-mode.test.ts` or a new `test-auth-environment.test.ts`:

```ts
import {expect, it} from 'vitest';
import {env} from './env.js';

it('boots the suite with a JWT verifier and no dev mode', () => {
  expect(env.AUTH_MODE).not.toBe('dev');
  expect(env.AUTH_PUBLIC_KEY_FILE).toContain('flowdoc-test-auth-');
  expect(env.AUTH_ISSUER).toBe('https://issuer.test.flowdoc.invalid');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/auth-jwt-mode.test.ts`
Expected: FAIL — the setup file is not registered; the mode may still be ambient `dev`.

- [ ] **Step 3: Register the setup and convert the files**

Create `packages/server/vitest.config.ts`:

```ts
import {defineConfig} from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['./src/test-auth-setup.test-helpers.ts'],
  },
});
```

`test-auth-setup.test-helpers.ts` already calls `installTestAuthEnvironment()`; the default `jwtOnly: true` now forces `AUTH_MODE=''`, `AUTH_SERVICE_TOKEN=''`, `AUTH_JWKS_URL=''`, and `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=''`.

Remove `defaultEnv('AUTH_MODE', 'dev')` from `flowdoc/postgres-integration-env.ts`; keep `NODE_ENV`, `ENCRYPTION_PROVIDER=local`, `STORAGE_PROVIDER=local`, and the random `ENCRYPTION_DEV_KEY`. Document in the file header that running one integration file outside Vitest requires `AUTH_ISSUER`, `AUTH_AUDIENCE`, and `AUTH_PUBLIC_KEY_FILE`.

For each listed file: delete local `generateKeyPair`/`exportSPKI`/`mkdtemp` boilerplate and use `testAuthEnv()` or `mintTestToken`; delete `process.env.AUTH_MODE = ...`; replace `AUTH_SERVICE_TOKEN` with `mintTestToken({service:true, admin:true})` or a scoped service token. In child-process tests, pass `{...process.env, ...testAuthEnv()}` so the child verifies the parent's key. Keep deliberate wrong-key tests: generate a second local keypair and point that request at a token signed by it.

- [ ] **Step 4: Run the full server suite with no dev mode in the shell**

Run: `env -u AUTH_MODE -u AUTH_SERVICE_TOKEN TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical npm test -w @lexical-collab/server`
Expected: PASS, no `AUTH_MODE` or `AUTH_SERVICE_TOKEN` in the environment.

- [ ] **Step 5: Commit**

```bash
git add packages/server/vitest.config.ts packages/server/src/test-auth-setup.test-helpers.ts \
  packages/server/src/flowdoc/postgres-integration-env.ts packages/server/src/*.test.ts \
  packages/server/src/templates/*.test.ts packages/server/src/tree/*.test.ts
git commit -m "test(server): run the whole suite on the JWT test issuer"
```

---

### Task 10: Convert the In-Scope Scripts and Multi/HA Compose Stacks

**Files:**
- Create: `scripts/dev-auth-scan.test.mjs`
- Modify: `scripts/ci.mjs`
- Modify: `scripts/collab-smoke.ts`
- Modify: `scripts/history-smoke.mjs`
- Modify: `scripts/crypto-smoke.mjs`
- Modify: `scripts/translation-smoke.mjs`
- Modify: `scripts/flowdoc-smoke.mjs`
- Modify: `scripts/flowdoc-quota-smoke.mjs`
- Modify: `scripts/multi-instance-e2e.mjs`
- Modify: `scripts/tree-multi-instance-e2e.mjs`
- Deferred to tree-v1: `scripts/tree-authoring-e2e.mjs` (drives `apps/web`)
- Modify: `scripts/tree-collaboration-security-e2e.mjs`
- Modify: `scripts/tree-shared-socket-spike.mjs`
- Modify: `scripts/chaos-multi-instance.mjs`
- Modify: `scripts/load-collab.mjs`
- Modify: `scripts/security-multi-instance.mjs`
- Modify: `docker-compose.multi.yml`
- Modify: `docker-compose.ha.yml`

**Interfaces:**
- Consumes: `createTokenIssuer`, `createCiIssuer`, `mintFromEnvironment` from Task 3.
- Produces: no in-scope script references `/api/dev/token` or `AUTH_MODE`; harnesses generate one issuer keypair per run, mount the public PEM into every instance, and mint per-instance tokens; `ci.mjs` mints one CI token.

- [ ] **Step 1: Write the failing scan test**

`scripts/dev-auth-scan.test.mjs`:

```js
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const IN_SCOPE = [
  'chaos-multi-instance.mjs', 'ci.mjs', 'collab-smoke.ts', 'crypto-smoke.mjs',
  'flowdoc-quota-smoke.mjs', 'flowdoc-smoke.mjs', 'history-smoke.mjs',
  'load-collab.mjs', 'multi-instance-e2e.mjs', 'security-multi-instance.mjs',
  'translation-smoke.mjs', 'tree-authoring-e2e.mjs',
  'tree-collaboration-security-e2e.mjs', 'tree-multi-instance-e2e.mjs',
  'tree-shared-socket-spike.mjs',
];

test('in-scope scripts do not use dev auth', () => {
  for (const name of IN_SCOPE) {
    const source = readFileSync(`scripts/${name}`, 'utf8');
    assert.doesNotMatch(source, /\/api\/dev\/token/, name);
    assert.doesNotMatch(source, /AUTH_MODE/, name);
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/dev-auth-scan.test.mjs`
Expected: FAIL — multiple scripts still reference `/api/dev/token` or `AUTH_MODE`.

- [ ] **Step 3: Convert the scripts and stacks**

- **Smoke scripts** (`collab-smoke`, `history-smoke`, `crypto-smoke`, `translation-smoke`, `flowdoc-smoke`, `flowdoc-quota-smoke`): replace the dev-token helper with `mintFromEnvironment` or `COLLAB_API_TOKEN`. `history-smoke` mints two actors (Alice owner, Bob editor) with the same signing key, creates the document with Alice, and asserts the initial version's actor is Alice (not `Dev User`). `flowdoc-quota-smoke` deletes the `/api/auth/config` assertion. `flowdoc-smoke` requires a token and drops the `AUTH_MODE === 'dev'` escape.
- **Harnesses** (`multi-instance-e2e`, `tree-multi-instance-e2e`, `tree-authoring-e2e`, `tree-collaboration-security-e2e`, `tree-shared-socket-spike`, `chaos-multi-instance`, `load-collab`, `security-multi-instance`): create one issuer with `createTokenIssuer()`, add a generated Compose override that mounts `public.pem` into each instance and sets `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_KEY_FILE`, `API_BIND_HOST=0.0.0.0`, `COLLAB_BIND_HOST=0.0.0.0`. Delete `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`. `security-multi-instance` keeps its JWT design, removes `AUTH_MODE` and the `/api/auth/config` assertion, and reuses the shared issuer.
- **`ci.mjs`**: delete the `AUTH_MODE` defaults; create `const auth = await createCiIssuer();`; pass `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_KEY_FILE`, and `COLLAB_API_TOKEN: await auth.mint({bucket:'default', role:'owner', actor:{id:'ci', name:'CI Smoke'}})` to `smokeEnv`. Keep the Postgres/Redis/migration/smoke sequence.
- **Compose**: `docker-compose.multi.yml` and `docker-compose.ha.yml` remove `AUTH_MODE`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`, and the static service token; add the generated JWT override/mount pattern; keep `0.0.0.0` binds.

Do not touch `scripts/e2e.mjs` or `scripts/e2e-run.mjs`; they are owned by the tree-v1 deletion.

> **Design correction (Stage 4b review):** `scripts/tree-authoring-e2e.mjs` is
> deferred to tree-v1. It drives `apps/web`, whose browser client obtains
> credentials from the retired dev `/api/auth/config` path. The spec forbids
> an `E2E_ACCESS_TOKEN` compatibility path and gives `apps/web` plus its
> Playwright suite to tree-v1, so this script stays at its pre-conversion
> content and is excluded from the scan. Task 10 therefore covers **14**
> in-scope scripts, not 15.

- [ ] **Step 4: Run the scan and syntax checks**

Run: `node --test scripts/dev-auth-scan.test.mjs`
Expected: PASS, 14 in-scope scripts clean (tree-authoring deferred).
Run: `node --check scripts/chaos-multi-instance.mjs && node --check scripts/multi-instance-e2e.mjs && node --check scripts/ci.mjs`
Expected: no syntax errors.

- [ ] **Step 5: Commit**

```bash
git add scripts/ci.mjs scripts/collab-smoke.ts scripts/history-smoke.mjs \
  scripts/crypto-smoke.mjs scripts/translation-smoke.mjs scripts/flowdoc-smoke.mjs \
  scripts/flowdoc-quota-smoke.mjs scripts/multi-instance-e2e.mjs \
  scripts/tree-multi-instance-e2e.mjs scripts/tree-authoring-e2e.mjs \
  scripts/tree-collaboration-security-e2e.mjs scripts/tree-shared-socket-spike.mjs \
  scripts/chaos-multi-instance.mjs scripts/load-collab.mjs \
  scripts/security-multi-instance.mjs docker-compose.multi.yml docker-compose.ha.yml \
  scripts/dev-auth-scan.test.mjs
git commit -m "chore(scripts): mint real JWTs for smokes and proof stacks"
```

---

### Task 11: CI Unit Job and MCP Token Requirement

**Files:**
- Modify: `.github/workflows/ci.yml`
- Create: `packages/mcp/src/config.ts`
- Modify: `packages/mcp/src/index.ts`
- Test: `packages/mcp/src/config.test.ts`

**Interfaces:**
- Produces: `function assertMcpToken(env: NodeJS.ProcessEnv): string` — trims `COLLAB_API_TOKEN` and throws `COLLAB_API_TOKEN is required; mint one with mise run token` when empty; called by `main()` before `createMcpServer()`.
- Consumes: Task 10's tokenized `ci.mjs`.

- [ ] **Step 1: Write the failing MCP test**

`packages/mcp/src/config.test.ts`:

```ts
import {expect, it} from 'vitest';
import {assertMcpToken} from './config.js';

it('requires COLLAB_API_TOKEN', () => {
  expect(() => assertMcpToken({})).toThrow('COLLAB_API_TOKEN is required');
  expect(assertMcpToken({COLLAB_API_TOKEN: ' token '})).toBe('token');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -w @lexical-collab/mcp -- src/config.test.ts`
Expected: FAIL — `config.ts` / `assertMcpToken` does not exist.

- [ ] **Step 3: Implement fail-fast and remove `AUTH_MODE` from CI**

Add `packages/mcp/src/config.ts` with `assertMcpToken`; call it at the start of `main()` in `packages/mcp/src/index.ts`. Do not require a token inside `CollabApiClient` (tests construct it without one).

In `.github/workflows/ci.yml`, drop `AUTH_MODE: dev` from the job `env`; keep `NODE_ENV=test`, `ENCRYPTION_PROVIDER=local`, `STORAGE_PROVIDER=local`, `TRANSLATION_PROVIDER=mock`. Auth comes from the Vitest setup and `scripts/ci.mjs`'s per-run issuer.

- [ ] **Step 4: Run the MCP test and the CI script gate**

Run: `npm test -w @lexical-collab/mcp -- src/config.test.ts`
Expected: PASS.
Run: `node --check scripts/ci.mjs && node --test scripts/dev-auth-scan.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml packages/mcp/src/config.ts \
  packages/mcp/src/config.test.ts packages/mcp/src/index.ts
git commit -m "ci: require a JWT for MCP and drop AUTH_MODE"
```

---

### Task 12: JWT-Only Environment Contract and Startup Refusals

**Files:**
- Modify: `packages/server/src/env.ts`
- Modify: `packages/server/src/index.ts`
- Modify: `packages/server/src/auth-request.ts`
- Test: `packages/server/src/env-jwt-only.test.ts`
- Test: `packages/server/src/auth-config.test.ts`

**Interfaces:**
- Produces:
  - `env` no longer has `AUTH_MODE`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`, or `AUTH_SERVICE_TOKEN`.
  - Startup refusals with the exact messages in spec §5.1.1.
  - `async function assertAuthVerifierConfigured(): Promise<void>` in `auth-request.ts` — key-file mode reads and parses the key; JWKS mode does not block on the network.
- Consumes: Task 7's service claims; Task 2's test helper.

- [ ] **Step 1: Write the failing tests**

`packages/server/src/env-jwt-only.test.ts`:

```ts
import {beforeEach, expect, it, vi} from 'vitest';

const BASE = {
  NODE_ENV: 'test',
  AUTH_ISSUER: 'https://issuer.test.flowdoc.invalid',
  AUTH_AUDIENCE: 'flowdoc-test',
  AUTH_PUBLIC_KEY_FILE: '/tmp/public.pem',
};

async function load(overrides: Record<string, string>) {
  vi.resetModules();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, BASE, overrides);
  return import('./env.js');
}

beforeEach(() => vi.resetModules());

it('refuses AUTH_MODE=dev and AUTH_MODE=jwt', async () => {
  await expect(load({AUTH_MODE: 'dev'})).rejects.toThrow('AUTH_MODE was removed');
  await expect(load({AUTH_MODE: 'jwt'})).rejects.toThrow('AUTH_MODE was removed');
});

it('refuses the removed unsafe flag and static service token', async () => {
  await expect(load({ALLOW_UNSAFE_PUBLIC_DEV_AUTH: 'true'}))
    .rejects.toThrow('ALLOW_UNSAFE_PUBLIC_DEV_AUTH no longer has any effect');
  await expect(load({AUTH_SERVICE_TOKEN: 'legacy'}))
    .rejects.toThrow('AUTH_SERVICE_TOKEN was replaced');
});

it('requires exactly one key source and a non-empty issuer', async () => {
  await expect(load({AUTH_JWKS_URL: 'https://issuer.example/jwks'}))
    .rejects.toThrow('mutually exclusive');
  await expect(load({AUTH_PUBLIC_KEY_FILE: ''}))
    .rejects.toThrow('AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE');
  await expect(load({AUTH_ISSUER: ' '})).rejects.toThrow('AUTH_ISSUER is required');
});

it('defaults the bind hosts to loopback and the audience to lexical-collab', async () => {
  const {env} = await load({AUTH_AUDIENCE: ''});
  expect(env.API_BIND_HOST).toBe('127.0.0.1');
  expect(env.COLLAB_BIND_HOST).toBe('127.0.0.1');
  expect(env.AUTH_AUDIENCE).toBe('lexical-collab');
  expect(env.AUTH_DISABLE_COLLECTION_ROUTES).toBe(false);
});
```

`packages/server/src/auth-config.test.ts`:

```ts
import {expect, it, vi} from 'vitest';

it('fails startup on a missing key file', async () => {
  vi.resetModules();
  process.env.AUTH_PUBLIC_KEY_FILE = '/definitely/missing/public.pem';
  const {assertAuthVerifierConfigured} = await import('./auth-request.js');
  await expect(assertAuthVerifierConfigured()).rejects.toThrow();
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/env-jwt-only.test.ts src/auth-config.test.ts`
Expected: FAIL — `AUTH_MODE=dev` is accepted and `assertAuthVerifierConfigured` is missing.

- [ ] **Step 3: Implement the environment contract and startup assertion**

Delete `readAuthMode`, `AUTH_MODE`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`, `AUTH_SERVICE_TOKEN`, the dev bind default, the dev production rejection, and the `if (AUTH_MODE === 'jwt')` wrapper. Add a `refuseRemovedAuthEnvironment()` helper that throws the exact messages in spec §5.1.1; treat blank/whitespace as unset. For the key-source pair, throw `"AUTH_JWKS_URL and AUTH_PUBLIC_KEY_FILE are mutually exclusive; set exactly one."`; for neither, throw `"AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE is required."`. Keep `AUTH_DISABLE_COLLECTION_ROUTES`, and default both bind hosts to `127.0.0.1`.

`assertAuthVerifierConfigured` reads and `importSPKI`s the key file; a missing, unreadable, or non-Ed25519 key rejects. For JWKS it returns immediately. Call it in `index.ts` beside `assertEncryptionConfigured()` before `prepareDatabase`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/env-jwt-only.test.ts src/auth-config.test.ts`
Expected: PASS, including both `AUTH_MODE=dev` and `AUTH_MODE=jwt` refusals.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/env.ts packages/server/src/index.ts \
  packages/server/src/auth-request.ts packages/server/src/env-jwt-only.test.ts \
  packages/server/src/auth-config.test.ts
git commit -m "feat(auth): make JWT the only server auth mode"
```

---

### Task 13: Delete Dev Routes, Wildcards, and Dev Identity Branches

**Files:**
- Delete: `packages/server/src/auth-dev.ts`
- Delete: `packages/server/src/dev-token-http.test.ts`
- Create: `packages/server/src/dev-routes-removed.test.ts`
- Modify: `packages/server/src/api-auth-http.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/auth.ts`
- Modify: `packages/server/src/auth-request.ts`
- Modify: `packages/server/src/auth-types.ts`
- Modify: `packages/server/src/auth-jwt.ts`
- Modify: `packages/server/src/collab.ts`
- Modify: `packages/server/src/history.ts`
- Modify: `packages/server/src/markdown.ts`
- Modify: `packages/server/src/live-document.ts`
- Modify: `packages/server/src/observability.ts`
- Modify: `packages/server/src/tree/route-coverage.ts`
- Modify: `packages/server/src/tree/claims.ts`
- Modify: `packages/server/src/tree/routes.ts`
- Modify: `packages/server/src/tree/event-stream.ts`
- Modify: `docs/openapi.json`

**Interfaces:**
- Consumes: Task 7's service/admin claims; Task 12's env.
- Produces: no `auth-dev.ts`, no `/api/dev/token` or `/api/auth/config`, no `wildcard`, no `getDevUser`, no static service-token comparison; REST and connection entry points always require a token; `toTreeClaims` returns `null` without `treeGrants`; every server-internal actor is explicit (`SERVICE_ACTOR`) or the verified `claims.actor`.

- [ ] **Step 1: Write the failing 404 test**

`packages/server/src/dev-routes-removed.test.ts`:

```ts
import {beforeAll, expect, it} from 'vitest';
import {installTestAuthEnvironment, ownerToken} from './test-auth.test-helpers.js';

let app: import('express').Express;
beforeAll(async () => {
  installTestAuthEnvironment();
  const {vi} = await import('vitest');
  vi.resetModules();
  const {createApi} = await import('./api.js');
  app = createApi({} as never, {} as never);
});

it('returns 404 for the removed dev routes with and without a token', async () => {
  const server = app.listen(0, '127.0.0.1');
  const {port} = server.address() as import('node:net').AddressInfo;
  try {
    for (const token of ['', await ownerToken()]) {
      for (const path of ['/api/dev/token', '/api/auth/config']) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: path.endsWith('token') ? 'POST' : 'GET',
          headers: token ? {authorization: `Bearer ${token}`} : {},
        });
        expect(response.status).toBe(404);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
```

Also add to `packages/server/src/api-auth-http.test.ts`:

```ts
it('attributes a REST Markdown mutation to the verified token actor', async () => {
  // PUT /api/documents/:id/markdown with the Ada owner token from beforeAll.
  // Assert the history recorder receives actor {id: 'user_123', name: 'Ada Lovelace'}
  // and never the removed 'Dev User' / SERVICE_ACTOR fallback.
  expect(mocks.recordHistory).toHaveBeenCalledWith(
    expect.objectContaining({actor: {id: 'user_123', name: 'Ada Lovelace'}}),
  );
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/dev-routes-removed.test.ts src/api-auth-http.test.ts`
Expected: FAIL — `/api/dev/token` and `/api/auth/config` still exist, and the mutation still falls back to the dev actor.

- [ ] **Step 3: Delete and rewrite**

- Delete `auth-dev.ts` and `dev-token-http.test.ts`.
- `api.ts`: delete `/api/dev/token`, `/api/auth/config`, the dev body-parser registration, `readDocumentRole`, `readOptionalName`, `readOptionalTemplateRoles`, `assertCanonicalDevGrantClaims`, `readOptionalTreeGrants`, `readOptionalNodeRoles`; keep `readServiceAuthor`.
- `auth.ts`: delete `getDevUser`, `getAuthMode`, `isDevAuthMode`, `DEV_ACTOR`, `serviceTokensMatch`, `hashToken`, the `timingSafeEqual` import, the dev wildcard branch in `authenticateConnection`, the `wildcard` bypass in `assertClaimsAccess`, the static-service and dev branches in `resolveScopeAccess`, and the wildcard rejection.
- `auth-request.ts`: delete `wildcardClaims`, the `DEV_ACTOR` import, the dev verifier branch, and the tokenless fallback.
- `auth-types.ts`: delete `wildcard`; keep `service`/`admin`.
- `auth-jwt.ts`: add `assertNoLegacyAuthClaims(payload)` that rejects `wildcard`, non-boolean `service`/`admin`, and `admin` without `service`; call it from `toAccessClaims`.
- `tree/claims.ts`: delete the wildcard owner branch. `tree/routes.ts` and `tree/event-stream.ts`: owner projection/stream access requires explicit tree grants; no wildcard.
- `collab.ts`: delete the dev loopback upgrade gate; keep the dependency/readiness gate.
- `observability.ts`: remove `/api/dev/token`; `tree/route-coverage.ts`: remove the dev coverage entry and `env.AUTH_MODE` branch.
- `docs/openapi.json`: remove `/api/auth/config`, `/api/dev/token`, and their schemas.
- `history.ts`: fallback becomes `connectionContext?.user ?? directContext?.user ?? SERVICE_ACTOR`.
- `markdown.ts`, `live-document.ts`: remove the six `getDevUser()` defaults; make `actor` required and update all call sites so user-facing routes pass `claims.actor` and server-internal operations pass `SERVICE_ACTOR`.

- [ ] **Step 4: Run the 404 test, typecheck, and full suite**

Run: `npm test -w @lexical-collab/server -- src/dev-routes-removed.test.ts src/api-auth-http.test.ts`
Expected: PASS, all four combinations return `404` and the mutation is attributed to the token actor.
Run: `npm run typecheck && npm run build`
Expected: PASS; no dangling `getDevUser` / `wildcard` references.

- [ ] **Step 5: Commit**

```bash
git add -A packages/server/src docs/openapi.json
git commit -m "refactor(auth): delete dev routes, wildcards, and dev actors"
```

---

### Task 14: Auth Readiness, Key Semantics, and BFF TTL Guard

**Files:**
- Create: `packages/server/src/auth-readiness.ts`
- Test: `packages/server/src/auth-readiness.test.ts`
- Modify: `packages/server/src/auth-request.ts`
- Modify: `packages/server/src/readiness.ts`
- Modify: `packages/server/src/index.ts`
- Modify: `apps/flowdoc-app/internal/config/config.go`
- Test: `apps/flowdoc-app/internal/config/config_test.go`

**Interfaces:**
- Produces:
  - `createAuthVerifierProbe(options: {jwksUrl?: string; publicKeyFile?: string; fetchImpl?: typeof fetch; now?: () => number}): () => Promise<boolean>` — key-file mode returns `true` after startup parse; JWKS mode fetches with a 2-second timeout, requires HTTP 200 and at least one `{kty:'OKP', crv:'Ed25519'}` key, caches success 30 seconds and failure 5 seconds.
  - `createReadiness` accepts `authVerifier?: () => Promise<boolean>` and includes it in both API and websocket checks.
  - `buildVerifier` in `auth-request.ts` uses only `AUTH_JWKS_URL` or `AUTH_PUBLIC_KEY_FILE`.
  - Go `config.Load` rejects `FLOWDOC_TOKEN_TTL > 15*time.Minute`.
- Consumes: Task 12's `assertAuthVerifierConfigured`.

- [ ] **Step 1: Write the failing tests**

`packages/server/src/auth-readiness.test.ts` starts a loopback HTTP server:

```ts
it('accepts a JWKS with at least one Ed25519 OKP key', async () => {
  // serve {keys:[{kty:'OKP', crv:'Ed25519', x:'...'}]}
  await expect(probe()).resolves.toBe(true);
});

it('fails closed for non-200, malformed, or RSA-only JWKS', async () => {
  // three cases: 503, {}, {keys:[{kty:'RSA'}]}
  await expect(probe()).resolves.toBe(false);
});

it('caches success and failure briefly', async () => {
  // count fetches; two successes within 30s = 1 fetch; after a forced failure,
  // a second call within 5s = 1 failure fetch.
});

it('recovers after JWKS rotates to an Ed25519 key', async () => {
  // RSA-only -> false; advance fake clock past 5s; Ed25519 -> true
});
```

In `auth-jwt-mode.test.ts`, add a local raw signer over the file's existing private key with explicit `iat`/`exp`, then assert:

```ts
it('rejects a token expired beyond the 5-second skew and accepts one inside it', async () => {
  await expect(verify(await signWithTimes({iatOffset: -20, expOffset: -10})))
    .rejects.toThrow('Invalid or expired');
  await expect(verify(await signWithTimes({iatOffset: -20, expOffset: -2})))
    .resolves.toMatchObject({role: 'owner'});
});
```

In `apps/flowdoc-app/internal/config/config_test.go`:

```go
func TestLoadRejectsTokenTTLAboveFifteenMinutes(t *testing.T) {
    env := maps.Clone(minimalEnv)
    env["FLOWDOC_TOKEN_TTL"] = "16m"
    setEnv(t, env)

    _, err := Load()
    if err == nil || !strings.Contains(err.Error(), "FLOWDOC_TOKEN_TTL must not exceed 15m") {
        t.Fatalf("Load() error = %v, want the 15m bound", err)
    }
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/auth-readiness.test.ts src/auth-jwt-mode.test.ts`
Expected: FAIL — `auth-readiness.ts` is missing and the probe is not wired.
Run: `cd apps/flowdoc-app && go test ./internal/config`
Expected: FAIL — `FLOWDOC_TOKEN_TTL=16m` is accepted.

- [ ] **Step 3: Implement readiness, verifier construction, and the Go bound**

Implement `createAuthVerifierProbe` with `AbortSignal.timeout(2000)` and the two caches. In `auth-request.ts`, `buildVerifier` becomes:

```ts
if (env.AUTH_JWKS_URL !== '') return createJwtVerifier({..., key: createRemoteJWKSet(new URL(env.AUTH_JWKS_URL))});
const pem = await readFile(env.AUTH_PUBLIC_KEY_FILE, 'utf8');
const key = await importSPKI(pem, 'Ed25519');
return createJwtVerifier({..., key});
```

Wire the probe in `index.ts` next to the existing readiness checks. In `config.Load`, after parsing the duration:

```go
if cfg.FlowDocTokenTTL > 15*time.Minute {
    return Config{}, errors.New("FLOWDOC_TOKEN_TTL must not exceed 15m; the FlowDoc API rejects longer tokens")
}
```

- [ ] **Step 4: Run the tests**

Run: `npm test -w @lexical-collab/server -- src/auth-readiness.test.ts src/auth-jwt-mode.test.ts`
Expected: PASS.
Run: `cd apps/flowdoc-app && go test ./...`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-readiness.ts packages/server/src/auth-readiness.test.ts \
  packages/server/src/auth-request.ts packages/server/src/readiness.ts \
  packages/server/src/index.ts apps/flowdoc-app/internal/config/config.go \
  apps/flowdoc-app/internal/config/config_test.go
git commit -m "feat(auth): fail readiness closed on a bad JWKS and cap BFF TTL"
```

---

### Task 15: JWT + OpenBao + S3 Parity Smoke and CI Job

**Files:**
- Create: `scripts/auth-parity-smoke.mjs`
- Create: `scripts/auth-parity-smoke.test.mjs`
- Modify: `mise.toml`
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Produces:
  - `export function parityChecks(): Array<{name: string; run: (ctx: {baseUrl: string; adminToken: string; ownerToken: string; fetchImpl?: typeof fetch}) => Promise<void>}>` — ordered checks: dev routes 404, anonymous buckets 401, forged token 401, valid token 200, admin bucket create, encrypted asset round-trip.
  - `mise run ci:parity` -> `node scripts/auth-parity-smoke.mjs`.
  - CI job `parity` running `npm ci`, `npm run build -w @lexical-collab/server`, `mise run ci:parity`.
- Consumes: Task 3's `createTokenIssuer`; Task 13's deleted routes; Task 12's env contract.

- [ ] **Step 1: Write the failing plan test**

`scripts/auth-parity-smoke.test.mjs`:

```js
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parityChecks} from './auth-parity-smoke.mjs';

test('the parity plan covers every required assertion', () => {
  assert.deepEqual(parityChecks().map((check) => check.name), [
    'dev routes return 404',
    'anonymous buckets return 401',
    'forged token returns 401',
    'valid token returns 200',
    'admin creates a bucket',
    'encrypted asset round-trip',
  ]);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/auth-parity-smoke.test.mjs`
Expected: FAIL — `auth-parity-smoke.mjs` / `parityChecks` does not exist.

- [ ] **Step 3: Implement the parity script and jobs**

Keep `parityChecks()` side-effect-free so the test can import it; run the Compose/server lifecycle only under `if (import.meta.url === pathToFileURL(process.argv[1]).href)`. The script starts a disposable Compose project with `db-e2e`, `redis`, `openbao`, `openbao-init`, `seaweedfs`; generates a per-run Ed25519 keypair; starts `packages/server/dist/index.js` with `NODE_ENV=development`, `OPENBAO_ALLOW_HTTP=true`, `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_KEY_FILE`, `ENCRYPTION_PROVIDER=openbao`, `OPENBAO_ADDR`, `OPENBAO_TOKEN_FILE`, `STORAGE_PROVIDER=s3`, and the S3 settings. Mint an admin service token and an owner token with `createTokenIssuer`. Implement `parityChecks()` in the order above. Both dev routes must return `404` with and without a token; anonymous `/api/buckets` must be `401`; a forged token must be `401`; the valid token must be `200`; admin must create a bucket; owner must create a document, upload an asset, and read it back. Tear down Compose and temp keys in `finally`.

`mise.toml`:

```toml
[tasks."ci:parity"]
description = "JWT + OpenBao + S3 parity smoke"
run = "node scripts/auth-parity-smoke.mjs"
```

`.github/workflows/ci.yml` adds:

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

Do not add `AUTH_MODE` to either job.

- [ ] **Step 4: Run the plan test and the parity smoke**

Run: `node --test scripts/auth-parity-smoke.test.mjs`
Expected: PASS, six check names in order.
Run: `npm run build -w @lexical-collab/server && mise run ci:parity`
Expected: PASS; both dev routes are `404`, anonymous/forged are `401`, valid is `200`, and the encrypted asset round-trip succeeds.

- [ ] **Step 5: Commit**

```bash
git add scripts/auth-parity-smoke.mjs scripts/auth-parity-smoke.test.mjs \
  mise.toml .github/workflows/ci.yml
git commit -m "ci: add JWT OpenBao S3 parity smoke"
```

---

### Task 16: Deployment Artifacts, Current Docs, and Final Greps

**Files:**
- Create: `scripts/docs-auth-scan.test.mjs`
- Modify: `.env.example`
- Modify: `deploy/nomad/flowdoc-api.nomad.hcl`
- Modify: `deploy/vm/README.md`
- Modify: `README.md`
- Modify: `docs/getting-started.md`
- Modify: `docs/operations.md`
- Modify: `docs/SECURITY.md`
- Modify: `docs/API.md`
- Modify: `docs/http-api.md`
- Modify: `docs/editor.md`
- Modify: `docs/troubleshooting.md`
- Modify: `docs/concepts.md`
- Modify: `docs/runbooks/flowdoc-import-export.md`
- Modify: `docs/mcp.md`
- Modify: `docs/adr/0012-jwt-roles-and-enforcement.md`
- Modify: `docs/adr/0016-buckets-and-path-scoped-access.md`
- Modify: `docs/adr/0021-ci-and-executable-verification.md`
- Modify: `docker-compose.yml` (`server` full profile)
- Regenerate: `docs/guide.html`

**Interfaces:**
- Consumes: all prior tasks.
- Produces: no current-facing doc, deployment manifest, or `.env.example` mentions `AUTH_MODE`, `AUTH_SERVICE_TOKEN`, `ALLOW_UNSAFE_PUBLIC_DEV_AUTH`, `/api/dev/token`, or `/api/auth/config`; Nomad and the full Compose profile set explicit bind hosts and JWT config; ADRs are amended.

- [ ] **Step 1: Write the failing docs scan**

`scripts/docs-auth-scan.test.mjs`:

```js
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const FILES = [
  'README.md', '.env.example', 'deploy/nomad/flowdoc-api.nomad.hcl',
  'deploy/vm/README.md', 'docs/getting-started.md', 'docs/operations.md',
  'docs/SECURITY.md', 'docs/API.md', 'docs/http-api.md', 'docs/editor.md',
  'docs/troubleshooting.md', 'docs/concepts.md',
  'docs/runbooks/flowdoc-import-export.md', 'docs/mcp.md',
];

const FORBIDDEN = /AUTH_MODE|AUTH_SERVICE_TOKEN|ALLOW_UNSAFE_PUBLIC_DEV_AUTH|\/api\/dev\/token|\/api\/auth\/config/;

test('current-facing docs and manifests are dev-auth-free', () => {
  for (const file of FILES) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), FORBIDDEN, file);
  }
});

test('Nomad sets explicit container binds', () => {
  const nomad = readFileSync('deploy/nomad/flowdoc-api.nomad.hcl', 'utf8');
  assert.match(nomad, /API_BIND_HOST\s*=\s*"0\.0\.0\.0"/);
  assert.match(nomad, /COLLAB_BIND_HOST\s*=\s*"0\.0\.0\.0"/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test scripts/docs-auth-scan.test.mjs`
Expected: FAIL on the first current-facing file that still mentions dev auth.

- [ ] **Step 3: Update artifacts and docs**

- `.env.example`: remove `AUTH_MODE` and `AUTH_SERVICE_TOKEN`; document `AUTH_ISSUER`, `AUTH_AUDIENCE`, exactly one of `AUTH_JWKS_URL`/`AUTH_PUBLIC_KEY_FILE`, and `mise run token`. Switch local defaults to OpenBao + S3 and keep `local` only as a commented test/CI option.
- `deploy/nomad/flowdoc-api.nomad.hcl`: remove `AUTH_MODE` and the `AUTH_SERVICE_TOKEN` template line; add `API_BIND_HOST = "0.0.0.0"` and `COLLAB_BIND_HOST = "0.0.0.0"`; replace the service-token note with the service-JWT/CLI note.
- `deploy/vm/README.md`: same contract; document `mise run token -- --service --admin`.
- `docker-compose.yml` `server` full profile: add explicit JWT env (`AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_PUBLIC_KEY_FILE` or `AUTH_JWKS_URL`) and `0.0.0.0` binds, or remove the legacy profile.
- Current docs: replace dev-mode onboarding with `mise run dev` + Dex; API-only uses `mise run token`; remove `/api/dev/token`, `/api/auth/config`, tokenless fallback, and `COLLAB_ACTOR_*` identity advertising. The only browser client is `apps/flowdoc-app`. Keep `apps/web` removal rows for the tree-v1 project; do not claim them here.
- ADR 0012: mark the dev-mode paragraph superseded and reference this design. ADR 0016: replace the `AUTH_SERVICE_TOKEN` administration note with service JWTs. ADR 0021: replace the `AUTH_MODE=dev` CI description with the Vitest test issuer.
- Do not edit historical plans/specs/reviews. `docs/DECISION_LOG.md` may retain the historical `AUTH_MODE` wording; add a one-line superseded pointer if the record is still cited.

- [ ] **Step 4: Regenerate docs and run the final gates**

Run: `npm run docs:mcp && npm run docs:html`
Expected: `docs/mcp-tools.json` and `docs/guide.html` regenerated; `docs:html` is never hand-edited.
Run: `node --test scripts/docs-auth-scan.test.mjs`
Expected: PASS.
Run: `npm run docs:mcp:check && npm run docs:html:check`
Expected: PASS.
Run: `npm test -w @lexical-collab/server -- src/nomad-production-config.test.ts`
Expected: PASS; the manifest test no longer expects `AUTH_MODE` or `AUTH_SERVICE_TOKEN`.
Run: `npm run typecheck && npm run build`
Expected: PASS.
Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical env -u AUTH_MODE -u AUTH_SERVICE_TOKEN npm test -w @lexical-collab/server`
Expected: PASS.
Run: `cd apps/flowdoc-app && go test ./...`
Expected: PASS.
Run:

```bash
git grep -n "AUTH_MODE\|AUTH_SERVICE_TOKEN\|ALLOW_UNSAFE_PUBLIC_DEV_AUTH" \
  -- ':!docs/superpowers' ':!node_modules' ':!packages/server/dist'
git grep -n "signDevToken\|getDevUser\|wildcardClaims\|/api/dev/token\|/api/auth/config" \
  -- ':!docs/superpowers' ':!node_modules' ':!packages/server/dist'
```

Expected: no production, test, script, manifest, current-doc, or OpenAPI hits; only historical plans/specs and this design may mention the removed symbols.

- [ ] **Step 5: Commit**

```bash
git add .env.example deploy/nomad/flowdoc-api.nomad.hcl deploy/vm/README.md \
  README.md docs docker-compose.yml scripts/docs-auth-scan.test.mjs
git commit -m "docs: document JWT-only auth and remove dev-mode guidance"
```

---

## Execution Notes

- Tasks 1–6 are safe to land independently: no production auth behavior is removed. Task 7 stops using the static service token but keeps the variable until Task 13; land Tasks 7–9 together if Stage 3 must be independently shippable.
- Tasks 7–9 are the conversion wave: Task 7 adds service/admin claims, Task 8 converts tree/auth unit tests, Task 9 flips the whole suite to the JWT test issuer.
- Tasks 10–11 remove dev auth from scripts and CI. Task 12 starts the irreversible server cutover. Tasks 12–13 must land in the same release as every deployment manifest/doc update that removes `AUTH_MODE` and `AUTH_SERVICE_TOKEN`; otherwise the new startup refusals stop an existing deployment.
- Task 14 proves the fail-closed readiness path and the BFF TTL guard. Task 15 proves JWT + OpenBao + S3 together. Task 16 closes the documentation and final-grep gate.
- `apps/web` and `scripts/e2e.mjs` / `scripts/e2e-run.mjs` are never modified by this plan.
