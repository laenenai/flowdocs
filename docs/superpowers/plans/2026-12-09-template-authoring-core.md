# Template Authoring Core Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add database-free template validation and admin-gated publication to the FlowDoc server, ship a reusable published React authoring package, and mount it in the sandbox app.

**Architecture:** Two Express routes wrap the existing `loadTemplateSource` + `parseTemplateManifest` + `publishTemplate` pipeline; validation returns a normalized manifest or one path-qualified error, and publish re-validates before the existing immutable insert. The UI is a new `flowdoc-template-authoring` workspace package with an injected `TemplateAuthoringClient`, an optional fetch adapter, and its own styles; the sandbox app supplies the bearer-token adapter and a `/templates/new` route.

**Tech Stack:** TypeScript, Express 5, Vitest, React 19, `tsup`, Vite, the existing `flowdoc` packaging pattern.

**Spec:** `docs/superpowers/specs/2026-12-09-template-authoring-design.md`

## Global Constraints

- **No new external runtime dependency.** Server uses existing modules; the package has no runtime dependencies and React is a peer (`>=18`).
- **No migration.** The `templates` table already supports publish.
- **No Go code and no `apps/flowdoc-app` change in this plan.** That is the separate Go-showcase plan.
- **No second validation path.** Both routes call `loadTemplateSource` then `parseTemplateManifest`; schema-3 keeps `DENY_ALL_TREE_HOSTS`.
- **Source limit:** raw `source` is at most `256 * 1024` UTF-8 bytes.
- **Error cardinality:** the parser is fail-fast; `errors` contains at most one entry.
- **Validate contract:** `200` with `{valid: false, errors}` for a completed invalid lint; `422` only for a malformed request body.
- **Publish contract:** `201` on success; `422` with `code: "TemplateInvalid"` and `details.errors` for invalid source; `409` with distinct codes for the two conflict classes.
- **Publish authorization:** admin (service token or dev wildcard) for any scope, **or** a non-document JWT with `role: "owner"`, empty `prefix`, for a **bucket-scoped** publish in that same bucket. Deployment always requires admin.
- **Package name:** `flowdoc-template-authoring`, version `0.1.0`, ESM, `files: ["dist"]`, `publishConfig.access: "public"`, CSS export, `prepack` build.
- **No drafts, no editing published versions, no host-section authoring.** Publishing is atomic and immutable.
- **Sandbox only in this plan:** `/templates/new` uses the bearer token; in dev mode the wildcard works, in JWT mode a missing collection token shows the server's 401/403.

## Review Focus

1. **A hostile YAML source (anchor/alias, duplicate key, custom tag) must return a path-qualified validation result, never a 500.** Test in Task 1.
2. **A source just over 256 KiB must be rejected before YAML parsing.** Test in Task 1.
3. **A prefix-scoped owner, a document owner, a viewer, a cross-bucket owner, and every deployment-scoped non-admin publish must be 403 with no `publishTemplate` call.** Test in Task 2.
4. **A conflicting publish must return distinct `TemplateVersionExists` / `TemplateVersionConflict` codes and must never overwrite the existing row.** Test in Task 2.
5. **Editing the source after a successful validation must disable Publish, and the server must still re-validate a publish that bypasses the UI.** Test in Tasks 2 and 5.

---

### Task 1: Source helper and validate route

**Files:**
- Create: `packages/server/src/templates/authoring-http.ts`
- Create: `packages/server/src/templates/authoring-http.test.ts`
- Modify: `packages/server/src/templates/routes.ts` (imports and `mountTemplateRoutes`)
- Modify: `packages/server/src/templates/routes.test.ts` (mock/error middleware and new tests)
- Modify: `docs/openapi.json` (validate path + shared schemas)

**Interfaces:**
- Consumes: `loadTemplateSource(text, filename): unknown` from `./authoring.js`; `parseTemplateManifest(input): TemplateManifest` and `templateManifestHash(manifest): string` from `./validate.js`; `TemplateValidationError` from `./types.js`.
- Produces:

```ts
export const TEMPLATE_SOURCE_MAX_BYTES = 256 * 1024;
export type TemplateSourceFormat = 'yaml' | 'json';
export type TemplateSourceRequest = {source: string; format: TemplateSourceFormat};
export type TemplateSourceError = {path: string; message: string};

export function readSourceRequest(req: Request): TemplateSourceRequest;
export function parseTemplateSource(
  source: string,
  format: TemplateSourceFormat,
): TemplateManifest;
export function templateSourceError(error: unknown): TemplateSourceError | null;
```

- Produces route: `POST /api/templates/validate` → `200 {valid: true, manifest, manifestHash}` or `200 {valid: false, errors: [TemplateSourceError]}`.
- Produces an optional test seam: `mountTemplateRoutes(app, hocuspocus, options?: {templateAuthoringRateLimit?: RequestHandler})`. When omitted, the route uses a dedicated 20-capacity/2-per-second bucket; tests pass a no-op middleware so the bucket never flakes the suite.

- [ ] **Step 1: Write the failing helper tests**

In `authoring-http.test.ts`:

```ts
import type {Request} from 'express';
import {describe, expect, it} from 'vitest';
import {
  TEMPLATE_SOURCE_MAX_BYTES,
  parseTemplateSource,
  readSourceRequest,
  templateSourceError,
} from './authoring-http.js';
import {TemplateValidationError} from './types.js';

const req = (body: unknown) => ({body}) as Request;

function jsonManifest() {
  return {
    schema: 1,
    id: 'test-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Test policy',
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {key: 'purpose', type: 'paragraph', label: 'Purpose', required: true, instructions: 'Say why.'},
    ],
    checks: [],
  };
}

describe('readSourceRequest', () => {
  it('accepts yaml and json with a source', () => {
    expect(readSourceRequest(req({source: 'schema: 1', format: 'yaml'}))).toEqual({
      source: 'schema: 1',
      format: 'yaml',
    });
  });

  it('rejects a missing source, a non-string source, and an unknown format', () => {
    expect(() => readSourceRequest(req({format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 1, format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 'x', format: 'toml'}))).toThrow(/format/i);
  });

  it('rejects a source over the byte limit before parsing', () => {
    const source = 'x'.repeat(TEMPLATE_SOURCE_MAX_BYTES + 1);
    expect(() => readSourceRequest(req({source, format: 'yaml'}))).toThrow(/256 KiB/);
  });
});

describe('parseTemplateSource', () => {
  it('normalizes a JSON document manifest', () => {
    const manifest = parseTemplateSource(JSON.stringify(jsonManifest()), 'json');
    expect(manifest.schema).toBe(1);
    expect(manifest.id).toBe('test-policy');
  });

  it('returns a path for a YAML parse error', () => {
    expect(() => parseTemplateSource('blocks: [', 'yaml')).toThrow(TemplateValidationError);
  });
});

describe('templateSourceError', () => {
  it('returns the path and strips the leading path prefix from the message', () => {
    const error = new TemplateValidationError('$.schema', 'schema must be 1, 2, or 3');
    expect(templateSourceError(error)).toEqual({
      path: '$.schema',
      message: 'schema must be 1, 2, or 3',
    });
  });

  it('returns null for an unrelated error', () => {
    expect(templateSourceError(new Error('boom'))).toBeNull();
  });
});
```

- [ ] **Step 2: Run the helper tests and verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts`
Expected: FAIL because `authoring-http.ts` does not exist.

- [ ] **Step 3: Implement `authoring-http.ts`**

Implement the exact signatures above. `readSourceRequest` reads `req.body` as a plain object, requires a non-empty string `source` (trim only for the emptiness check; return the original), requires `format` to be `'yaml'` or `'json'`, and checks `Buffer.byteLength(source, 'utf8') <= TEMPLATE_SOURCE_MAX_BYTES`. Throw `new HttpError(422, message, code)` with codes `SourceRequired`, `InvalidSourceFormat`, `SourceTooLarge`, `InvalidBody`. `parseTemplateSource` calls `loadTemplateSource(source, format === 'json' ? 'template.json' : 'template.yaml')` and then `parseTemplateManifest`. `templateSourceError` returns `null` for non-`TemplateValidationError`; otherwise strips a leading `` `${error.path}: ` `` from `error.message`.

- [ ] **Step 4: Write the failing validate-route test**

In `routes.test.ts`, add the route tests. First give the test server a no-op authoring limiter:

```ts
mountTemplateRoutes(app, HOCUSPOCUS, {
  templateAuthoringRateLimit: (_req, _res, next) => next(),
});
```

The test error middleware must serialize `details` too:

```ts
res.status(error.status).json({
  error: error.message,
  ...(error.code === undefined ? {} : {code: error.code}),
  ...(error.details === undefined ? {} : {details: error.details}),
});
```

Add:

```ts
describe('POST /api/templates/validate', () => {
  it('returns the normalized manifest and hash for valid source', async () => {
    const response = await post('/api/templates/validate', {
      source: JSON.stringify(MANIFEST),
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      valid: true,
      manifest: {id: MANIFEST.id, version: MANIFEST.version, schema: MANIFEST.schema},
    });
    expect(body.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.resolveScopeAccess).toHaveBeenCalledTimes(1);
  });

  it('returns 200 with a path-qualified error for invalid source', async () => {
    const response = await post('/api/templates/validate', {
      source: '{"schema":1,"id":"x"}',
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.valid).toBe(false);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].path).toBe('$.version');
  });

  it('rejects a malformed request body with 422', async () => {
    const response = await post('/api/templates/validate', {format: 'yaml'});
    expect(response.status).toBe(422);
  });

  it('requires an authenticated collection scope', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(new HttpError(401, 'Authentication required'));
    const response = await post('/api/templates/validate', {
      source: JSON.stringify(MANIFEST),
      format: 'json',
    });
    expect(response.status).toBe(401);
  });
});
```

- [ ] **Step 5: Run the route test and verify it fails**

Run: `npm test -w @lexical-collab/server -- src/templates/routes.test.ts`
Expected: FAIL with 404 for `/api/templates/validate`.

- [ ] **Step 6: Implement the validate route in `routes.ts`**

Import `createTokenBucket`, `createRateLimitMiddleware` from `../rate-limit.js`, the helper functions from `./authoring-http.js`, and `templateManifestHash` from `./validate.js`. Change the signature to `export function mountTemplateRoutes(app: express.Express, hocuspocus: Hocuspocus, options: {templateAuthoringRateLimit?: RequestHandler} = {}): void`. Inside it, use the injected middleware or create the default:

```ts
const templateAuthoringLimiter =
  options.templateAuthoringRateLimit ??
  createRateLimitMiddleware({
    bucket: createTokenBucket({capacity: 20, refillPerSecond: 2}),
  });
```

Add the route before `GET /api/templates`:

```ts
app.post(
  '/api/templates/validate',
  templateAuthoringLimiter,
  asyncRoute(async (req, res) => {
    await resolveScopeAccess(req);
    const {source, format} = readSourceRequest(req);
    res.setHeader('Cache-Control', 'no-store');
    try {
      const manifest = parseTemplateSource(source, format);
      res.json({valid: true, manifest, manifestHash: templateManifestHash(manifest)});
    } catch (error) {
      const detail = templateSourceError(error);
      if (detail === null) throw error;
      res.json({valid: false, errors: [detail]});
    }
  }),
);
```

- [ ] **Step 7: Run helper, route, and OpenAPI tests**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts src/templates/routes.test.ts src/openapi.test.ts`
Expected: helper and route tests PASS; `openapi.test.ts` FAILS with missing OpenAPI operation `POST /api/templates/validate`.

- [ ] **Step 8: Document the validate operation**

In `docs/openapi.json`, add `paths["/api/templates/validate"].post` with:
- tag `Templates`, `operationId`: `validateTemplateSource`, bearer auth;
- request body `#/components/schemas/TemplateSourceRequest`;
- `200` response `#/components/schemas/TemplateValidationResponse`;
- `401`, `403`, `422` responses.

Add the shared schemas:

```json
"TemplateSourceFormat": {"type": "string", "enum": ["yaml", "json"]},
"TemplateSourceRequest": {
  "type": "object",
  "required": ["source", "format"],
  "properties": {
    "source": {"type": "string", "maxLength": 262144},
    "format": {"$ref": "#/components/schemas/TemplateSourceFormat"}
  }
},
"TemplateSourceError": {
  "type": "object",
  "required": ["path", "message"],
  "properties": {"path": {"type": "string"}, "message": {"type": "string"}}
},
"TemplateValidationResponse": {
  "type": "object",
  "required": ["valid"],
  "properties": {
    "valid": {"type": "boolean"},
    "manifest": {},
    "manifestHash": {"type": "string"},
    "errors": {"type": "array", "items": {"$ref": "#/components/schemas/TemplateSourceError"}}
  }
}
```

- [ ] **Step 9: Run the full server template suite**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts src/templates/routes.test.ts src/openapi.test.ts`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add packages/server/src/templates/authoring-http.ts packages/server/src/templates/authoring-http.test.ts \
  packages/server/src/templates/routes.ts packages/server/src/templates/routes.test.ts docs/openapi.json
git commit -m "feat(templates): add database-free template validation route"
```

---

### Task 2: Publish route, authorization, and conflict mapping

**Files:**
- Modify: `packages/server/src/templates/authoring-http.ts` (publish request + predicate)
- Modify: `packages/server/src/templates/authoring-http.test.ts`
- Modify: `packages/server/src/templates/routes.ts`
- Modify: `packages/server/src/templates/routes.test.ts` (`publishTemplate` mock + tests)
- Modify: `docs/openapi.json` (publish operation + schemas)
- Modify: `docs/API.md` (templates table/paragraph)
- Modify: `docs/templates.md` (publishing section)

**Interfaces:**
- Consumes: Task 1 helpers; `publishTemplate({manifest, scope, bucket, createdBy})` and `TemplateVersionExists` / `TemplateVersionConflict` from `./db.js`; `RequestScope` from `../auth.js`.
- Produces:

```ts
export type TemplatePublishRequest = TemplateSourceRequest & {
  scope: TemplateScope;
  bucket: string | null;
};
export function readPublishRequest(req: Request): TemplatePublishRequest;
export function canPublishTemplates(
  scope: RequestScope,
  target: {scope: TemplateScope; bucket: string | null},
): boolean;
```

- Produces route: `POST /api/templates` → `201 PublishedTemplate`.

- [ ] **Step 1: Write the failing helper tests**

Add to `authoring-http.test.ts`:

```ts
import {canPublishTemplates, readPublishRequest} from './authoring-http.js';

const scope = (overrides = {}) => ({
  actor: {id: 'u1', name: 'Ada', color: '#2563eb'},
  bucket: 'acme',
  prefix: '',
  role: 'owner' as const,
  admin: false,
  service: false,
  wildcard: false,
  ...overrides,
});

describe('readPublishRequest', () => {
  it('requires a bucket exactly for bucket scope', () => {
    expect(readPublishRequest(req({source: 'x', format: 'yaml', scope: 'deployment'}))).toEqual({
      source: 'x', format: 'yaml', scope: 'deployment', bucket: null,
    });
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'bucket'}))).toThrow(/bucket/i);
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'deployment', bucket: 'acme'}))).toThrow(/bucket/i);
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'other'}))).toThrow(/scope/i);
  });
});

describe('canPublishTemplates', () => {
  it('allows admins for both scopes', () => {
    expect(canPublishTemplates(scope({admin: true}), {scope: 'deployment', bucket: null})).toBe(true);
    expect(canPublishTemplates(scope({admin: true}), {scope: 'bucket', bucket: 'acme'})).toBe(true);
  });

  it('allows a bucket-wide owner for its own bucket only', () => {
    expect(canPublishTemplates(scope(), {scope: 'bucket', bucket: 'acme'})).toBe(true);
    expect(canPublishTemplates(scope(), {scope: 'bucket', bucket: 'other'})).toBe(false);
    expect(canPublishTemplates(scope(), {scope: 'deployment', bucket: null})).toBe(false);
  });

  it('denies a prefix-scoped owner, a document owner, and non-owners', () => {
    expect(canPublishTemplates(scope({prefix: 'projects/'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
    expect(canPublishTemplates(scope({documentId: 'doc-1'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
    expect(canPublishTemplates(scope({role: 'editor'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
  });
});
```

- [ ] **Step 2: Run and verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts`
Expected: FAIL for missing exports.

- [ ] **Step 3: Implement the helper additions**

`readPublishRequest` calls `readSourceRequest`, requires `scope` to be `'bucket'` or `'deployment'` (`422 InvalidTemplateScope`), requires `bucket` via `validateBucketName` when scope is `bucket`, and rejects `bucket` when scope is `deployment` (`422 InvalidTemplateBucket`). Return `bucket: null` for deployment.

`canPublishTemplates` returns true when `scope.admin`; otherwise only when `target.scope === 'bucket'`, `scope.role === 'owner'`, `scope.prefix === ''`, `scope.documentId === undefined`, and `target.bucket === scope.bucket`.

- [ ] **Step 4: Write the failing publish-route tests**

In `routes.test.ts`:
- Add `publishTemplate: vi.fn()` to the `mocks` object.
- Extend the `vi.mock('./db.js', ...)` factory to export `publishTemplate: mocks.publishTemplate` and local `TemplateVersionExists` / `TemplateVersionConflict` classes with the same constructors. Import those classes from `./db.js` in the test for throwing.

Add:

```ts
describe('POST /api/templates', () => {
  const source = JSON.stringify(MANIFEST);

  it('publishes a bucket template with the verified actor as createdBy', async () => {
    mocks.publishTemplate.mockResolvedValueOnce(record());
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      templateId: 'controlled-policy', version: '1.0.0', scope: 'bucket', bucket: 'acme',
      status: 'published', manifestHash: 'hash', schemaVersion: 1,
    });
    expect(mocks.publishTemplate).toHaveBeenCalledWith(expect.objectContaining({
      manifest: expect.objectContaining({id: 'controlled-policy'}),
      scope: 'bucket', bucket: 'acme', createdBy: 'u1',
    }));
  });

  it('allows a bucket-wide owner JWT for its own bucket', async () => {
    mocks.publishTemplate.mockResolvedValueOnce(record());
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(201);
    expect(mocks.publishTemplate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['prefix-scoped owner', {prefix: 'projects/'}],
    ['document owner', {documentId: 'doc-1'}],
    ['editor', {role: 'editor'}],
  ])('denies a %s', async (_label, overrides) => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({...bucketScope(), ...overrides});
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(403);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('denies a deployment publish for a non-admin owner', async () => {
    const response = await post('/api/templates', {source, format: 'json', scope: 'deployment'});
    expect(response.status).toBe(403);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('allows an admin to publish deployment-wide', async () => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({...bucketScope(), admin: true, service: true});
    mocks.publishTemplate.mockResolvedValueOnce(record({bucket: null, scope: 'deployment'}));
    const response = await post('/api/templates', {source, format: 'json', scope: 'deployment'});
    expect(response.status).toBe(201);
  });

  it('maps both conflict classes to distinct 409 codes', async () => {
    mocks.publishTemplate.mockRejectedValueOnce(new TemplateVersionExists('controlled-policy', '1.0.0'));
    let response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionExists'});

    mocks.publishTemplate.mockRejectedValueOnce(new TemplateVersionConflict('controlled-policy', '1.0.0', 'different scope'));
    response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionConflict'});
  });

  it('returns 422 with details.errors for invalid source and never publishes', async () => {
    const response = await post('/api/templates', {source: '{"schema":1,"id":"x"}', format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.code).toBe('TemplateInvalid');
    expect(body.details.errors).toHaveLength(1);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 5: Run and verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/routes.test.ts`
Expected: FAIL with 404 for `POST /api/templates`.

- [ ] **Step 6: Implement the publish route**

In `routes.ts`, import `publishTemplate`, `TemplateVersionExists`, `TemplateVersionConflict` from `./db.js`, `readPublishRequest`, `canPublishTemplates` from `./authoring-http.js`, and `validateBucketName` is already imported. Add before `GET /api/templates`:

```ts
app.post(
  '/api/templates',
  templateAuthoringLimiter,
  asyncRoute(async (req, res) => {
    const request = readPublishRequest(req);
    const scope = await resolveScopeAccess(req, request.scope === 'bucket' ? request.bucket ?? undefined : undefined);
    if (!canPublishTemplates(scope, {scope: request.scope, bucket: request.bucket})) {
      throw new HttpError(403, 'Publishing templates requires the service token or a bucket-wide owner grant', 'TemplatePublishForbidden');
    }
    let manifest;
    try {
      manifest = parseTemplateSource(request.source, request.format);
    } catch (error) {
      const detail = templateSourceError(error);
      if (detail === null) throw error;
      throw new HttpError(422, detail.message, 'TemplateInvalid', {errors: [detail]});
    }
    try {
      const record = await publishTemplate({
        manifest,
        scope: request.scope,
        bucket: request.bucket,
        createdBy: scope.actor.id,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({
        templateId: record.templateId,
        version: record.version,
        scope: record.scope,
        bucket: record.bucket,
        status: record.status,
        label: record.label,
        manifestHash: record.manifestHash,
        schemaVersion: record.schemaVersion,
      });
    } catch (error) {
      if (error instanceof TemplateVersionExists) {
        throw new HttpError(409, error.message, 'TemplateVersionExists');
      }
      if (error instanceof TemplateVersionConflict) {
        throw new HttpError(409, error.message, 'TemplateVersionConflict');
      }
      throw error;
    }
  }),
);
```

- [ ] **Step 7: Run the server tests**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts src/templates/routes.test.ts`
Expected: PASS.

- [ ] **Step 8: Document the publish operation and authorization**

In `docs/openapi.json`, add `post` to `paths["/api/templates"]` with operationId `publishTemplate`, request body `#/components/schemas/TemplatePublishRequest`, `201` → `#/components/schemas/PublishedTemplate`, and `401`/`403`/`409`/`422` responses. Add:

```json
"TemplatePublishRequest": {
  "allOf": [
    {"$ref": "#/components/schemas/TemplateSourceRequest"},
    {
      "type": "object",
      "required": ["scope"],
      "properties": {
        "scope": {"type": "string", "enum": ["bucket", "deployment"]},
        "bucket": {"type": "string"}
      }
    }
  ]
},
"PublishedTemplate": {
  "type": "object",
  "required": ["templateId", "version", "scope", "bucket", "status", "label", "manifestHash", "schemaVersion"],
  "properties": {
    "templateId": {"type": "string"},
    "version": {"type": "string"},
    "scope": {"type": "string", "enum": ["bucket", "deployment"]},
    "bucket": {"type": ["string", "null"]},
    "status": {"type": "string"},
    "label": {},
    "manifestHash": {"type": "string"},
    "schemaVersion": {"type": "integer"}
  }
}
```

In `docs/API.md`, replace “the HTTP surface only lists and inspects templates” with a sentence naming the two new routes and the publish rule. Add table rows for both. In `docs/templates.md` under “Publishing and authoring,” add an “HTTP authoring” subsection with the request/response shapes and the admin/bucket-wide-owner rule; keep the CLI rules.

- [ ] **Step 9: Run the OpenAPI and server template suite**

Run: `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts src/templates/routes.test.ts src/openapi.test.ts`
Expected: PASS.

- [ ] **Step 10: Commit**

```bash
git add packages/server/src/templates/authoring-http.ts packages/server/src/templates/authoring-http.test.ts \
  packages/server/src/templates/routes.ts packages/server/src/templates/routes.test.ts \
  docs/openapi.json docs/API.md docs/templates.md
git commit -m "feat(templates): add admin-gated template publish route"
```

---

### Task 3: Package scaffold, types, and preview model

**Files:**
- Create: `packages/template-authoring/package.json`
- Create: `packages/template-authoring/tsconfig.json`
- Create: `packages/template-authoring/tsup.config.ts`
- Create: `packages/template-authoring/README.md`
- Create: `packages/template-authoring/LICENSE` (copy the root `LICENSE`)
- Create: `packages/template-authoring/src/index.ts`
- Create: `packages/template-authoring/src/types.ts`
- Create: `packages/template-authoring/src/errors.ts`
- Create: `packages/template-authoring/src/model.ts`
- Create: `packages/template-authoring/src/model.test.ts`
- Create: `packages/template-authoring/src/styles.css` (placeholder comment; filled in Task 5)
- Modify: `package-lock.json` (run `npm install`)

**Interfaces:**
- Produces `src/types.ts` exactly:

```ts
export type LocalizedText = string | Record<string, string>;
export type TemplateScope = 'bucket' | 'deployment';
export type TemplateSourceFormat = 'yaml' | 'json';
export type TemplateSourceError = {path: string; message: string};
export type BucketSummary = {name: string; displayName?: string | null};
export type TemplateSummary = {
  id: string; version: string; scope: TemplateScope; label: LocalizedText;
  requiredCount: number; optionalCount: number; kind?: 'tree';
};
export type TemplateDetail = {
  templateId: string; version: string; scope: TemplateScope;
  label: LocalizedText; manifest: unknown;
};
export type PublishedTemplate = {
  templateId: string; version: string; scope: TemplateScope; bucket: string | null;
  status: string; label: LocalizedText; manifestHash: string; schemaVersion: number;
};
export type TemplateValidationResult =
  | {valid: true; manifest: unknown; manifestHash: string}
  | {valid: false; errors: TemplateSourceError[]};

export type AuthoringManifest = {
  schema: 1 | 2 | 3;
  id: string;
  version: string;
  defaultLocale?: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  blocks?: Array<{key: string; type: string; label: LocalizedText; required: boolean; instructions?: LocalizedText}>;
  sections?: Array<{key: string; label: LocalizedText; instructions?: LocalizedText}>;
  checks?: unknown[];
  authoring?: {presence?: string};
  sectionTypes?: Record<string, {label: LocalizedText; authoring?: {presence?: string}}>;
  acl?: Record<string, {
    label: LocalizedText;
    capabilities?: string[];
    sections?: Record<string, string[]>;
  }>;
  tree?: {root: {
    key: string; type: string; label: LocalizedText;
    authoring?: {presence?: string}; children?: unknown[];
  }};
};

export type TemplateAuthoringClient = {
  listBuckets(): Promise<BucketSummary[]>;
  listTemplates(bucket?: string): Promise<TemplateSummary[]>;
  getTemplate(id: string, version: string): Promise<TemplateDetail>;
  validateTemplateSource(input: {source: string; format: TemplateSourceFormat}): Promise<TemplateValidationResult>;
  publishTemplateSource(input: {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string}): Promise<PublishedTemplate>;
};

export type TemplateAuthoringProps = {
  client: TemplateAuthoringClient;
  initialBucket?: string;
  onPublished?: (published: PublishedTemplate) => void;
  onBack?: () => void;
};
```

- Produces `src/errors.ts`:

```ts
export class TemplateAuthoringHttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly body: unknown;
  readonly errors: TemplateSourceError[];
  constructor(status: number, body: unknown, message?: string);
}
```

- Produces `src/model.ts`:

```ts
export type ManifestSummary = {
  schema: 1 | 2 | 3 | null;
  kind: 'document' | 'tree' | 'unknown';
  id: string; version: string; label: string; defaultLocale: string | null;
  sections: Array<{key: string; label: string}>;
  blocks: Array<{key: string; label: string; type: string; required: boolean}>;
  checks: number;
  sectionTypes: Array<{key: string; label: string}>;
  roles: Array<{key: string; label: string; capabilities: string[]}>;
  placements: Array<{key: string; label: string; type: string; depth: number; required: boolean | null}>;
  requiredCount: number; optionalCount: number;
};
export function localizedText(value: LocalizedText | null | undefined): string;
export function summarizeManifest(manifest: unknown): ManifestSummary;
export function validateBody(input: {source: string; format: TemplateSourceFormat}): {source: string; format: TemplateSourceFormat};
export function authoringBody(input: {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string}): {source: string; format: TemplateSourceFormat; scope: TemplateScope; bucket?: string};
export function formatValidationErrors(errors: readonly TemplateSourceError[]): string;
export function describePublishError(error: unknown): string;
```

- [ ] **Step 1: Write the failing model tests**

In `model.test.ts`, cover:
- `summarizeManifest(treeManifest())` → `schema: 3`, `kind: 'tree'`, `requiredCount: 2`, `optionalCount: 1`, placements in root-first order with depth, sectionTypes, roles capabilities.
- `summarizeManifest(documentManifest())` → `schema: 2`, `kind: 'document'`, sections, required/optional block counts, `checks`.
- `summarizeManifest(null)` → `schema: null`, `kind: 'unknown'`, empty arrays, empty strings.
- `authoringBody({source, format:'yaml', scope:'deployment', bucket:'acme'})` omits `bucket`; bucket scope includes it.
- `validateBody` returns only `source`/`format`.
- `formatValidationErrors([])` is `''`; one error is `'$.version: bad'`; `$` path returns just the message.
- `describePublishError` for 401, 403, 409 `TemplateVersionExists`, 409 `TemplateVersionConflict`, 422 with `errors`, and a generic `Error`.

Use a minimal tree fixture with a root placement, two required children and one optional child, one section type, and one role; a schema-2 fixture with two sections, two blocks, and one check.

- [ ] **Step 2: Run the model tests and verify they fail**

Run: `npm test -w flowdoc-template-authoring`
Expected: FAIL because the package and model do not exist.

- [ ] **Step 3: Scaffold the package and implement types/errors/model**

Create `package.json` with the exact metadata from the spec: name `flowdoc-template-authoring`, version `0.1.0`, `type: "module"`, `main`/`module`/`types` under `dist`, exports `.` (types/development/import) and `./styles.css` (development/import), `files: ["dist"]`, `sideEffects: ["*.css"]`, `publishConfig: {access: "public"}`, `peerDependencies: {react: ">=18"}`, scripts `build: "tsup"`, `prepack: "npm run build"`, `typecheck`, `test`, and devDependencies `@testing-library/dom`, `@testing-library/react`, `@types/react`, `@types/react-dom`, `jsdom`, `react`, `react-dom`, `tsup`, `typescript`, `vitest` at the versions used by `packages/react`.

Create `tsconfig.json` extending `../../tsconfig.base.json` with `include: ["src", "tsup.config.ts"]`. Create `tsup.config.ts` mirroring `packages/react/tsup.config.ts` with `entry: ['src/index.ts']` and `external: ['react']`.

Create `src/styles.css` with a placeholder comment (for example `/* flowdoc-template-authoring styles */`). In `src/index.ts`, add `import './styles.css';` before the exports so `tsup` emits `dist/index.css` from the first build. Task 5 fills the stylesheet.

Implement the types and errors exactly as above. In `model.ts`, implement `localizedText` (English first, then any non-blank string), `summarizeManifest` with safe readers, `validateBody`, `authoringBody` (omit `bucket` for deployment), `formatValidationErrors`, and `describePublishError` (401/403/409-code/422/error message). `describePublishError` must use `TemplateAuthoringHttpError` from `errors.ts`.

Create `src/index.ts` exporting the types, `TemplateAuthoringHttpError`, and the model helpers. The component/client exports are added in later tasks.

- [ ] **Step 4: Link the workspace and run the tests**

Run: `npm install` (from the repository root), then `npm test -w flowdoc-template-authoring`.
Expected: PASS.

- [ ] **Step 5: Build and inspect the package skeleton**

Run: `npm run build -w flowdoc-template-authoring`
Expected: PASS and `dist/index.js`, `dist/index.d.ts`, `dist/index.css` exist (the CSS may be empty until Task 5; the file must exist).

Run: `npm pack -w flowdoc-template-authoring --dry-run`
Expected: the tarball lists `package.json`, `README.md`, `LICENSE`, `dist/index.js`, `dist/index.d.ts`, `dist/index.css`; no `src/` or tests.

- [ ] **Step 6: Commit**

```bash
git add packages/template-authoring package-lock.json package.json
git commit -m "feat(template-authoring): add package scaffold and preview model"
```

---

### Task 4: Package HTTP client

**Files:**
- Create: `packages/template-authoring/src/httpClient.ts`
- Create: `packages/template-authoring/src/httpClient.test.ts`
- Modify: `packages/template-authoring/src/index.ts`

**Interfaces:**
- Consumes: Task 3 types and `TemplateAuthoringHttpError`.
- Produces:

```ts
export type HttpTemplateAuthoringOptions = {
  baseUrl?: string;
  headers?: () => Record<string, string>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
};
export function createHttpTemplateAuthoringClient(
  options?: HttpTemplateAuthoringOptions,
): TemplateAuthoringClient;
```

- [ ] **Step 1: Write the failing client tests**

Use an injected `fetch` mock and assert exact URLs, methods, headers, credentials, and bodies. Define local fixtures first:

```ts
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});

const published = () => ({
  templateId: 't', version: '1.0.0', scope: 'bucket', bucket: 'acme',
  status: 'published', label: 'T', manifestHash: 'h', schemaVersion: 1,
});

const fetchMock = vi.fn<typeof fetch>();
const client = createHttpTemplateAuthoringClient({
  fetch: fetchMock,
  headers: () => ({'X-Test': 'yes'}),
  credentials: 'include',
});

it('validates with the source and format', async () => {
  fetchMock.mockResolvedValueOnce(jsonResponse({valid: true, manifest: {}, manifestHash: 'h'}));
  const result = await client.validateTemplateSource({source: 'schema: 1', format: 'yaml'});
  expect(result.valid).toBe(true);
  expect(fetchMock).toHaveBeenCalledWith('/api/templates/validate', expect.objectContaining({
    method: 'POST',
    credentials: 'include',
    headers: expect.any(Headers),
    body: JSON.stringify({source: 'schema: 1', format: 'yaml'}),
  }));
});

it('returns valid:false instead of throwing for an invalid lint', async () => {
  fetchMock.mockResolvedValueOnce(jsonResponse({valid: false, errors: [{path: '$.version', message: 'bad'}]}));
  await expect(client.validateTemplateSource({source: 'x', format: 'json'})).resolves.toEqual({
    valid: false, errors: [{path: '$.version', message: 'bad'}],
  });
});

it('publishes and sends bucket only for bucket scope', async () => {
  fetchMock.mockResolvedValueOnce(jsonResponse(published(), 201));
  await client.publishTemplateSource({source: 'x', format: 'json', scope: 'bucket', bucket: 'acme'});
  expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
    source: 'x', format: 'json', scope: 'bucket', bucket: 'acme',
  });
});

it('throws a typed error with code and details.errors', async () => {
  fetchMock.mockResolvedValueOnce(jsonResponse({
    error: 'Template invalid', code: 'TemplateInvalid', details: {errors: [{path: '$.id', message: 'bad'}]},
  }, 422));
  await expect(client.publishTemplateSource({source: 'x', format: 'json', scope: 'deployment'}))
    .rejects.toMatchObject({status: 422, code: 'TemplateInvalid', errors: [{path: '$.id', message: 'bad'}]});
});
```

Also test `listBuckets`, `listTemplates` with and without a bucket query, and `getTemplate` path encoding.

- [ ] **Step 2: Run and verify failure**

Run: `npm test -w flowdoc-template-authoring -- src/httpClient.test.ts`
Expected: FAIL because `httpClient.ts` does not exist.

- [ ] **Step 3: Implement the client**

Use a private `requestJson<T>(path, init)` that:
- builds `${baseUrl}${path}` with `baseUrl` trailing slashes stripped;
- merges `headers?.()` with `Content-Type: application/json` when a body exists;
- calls `fetchImpl` with `credentials`;
- parses JSON text;
- throws `new TemplateAuthoringHttpError(response.status, body)` on non-2xx;
- returns the parsed body.

Implement the five client methods. `listTemplates` appends `?bucket=` only for a non-empty bucket. `validateTemplateSource` returns the parsed discriminated result; it must not throw for `valid: false`. `publishTemplateSource` uses `authoringBody` from `model.ts`. Extract `code` and `details.errors` in `TemplateAuthoringHttpError`; for a network failure throw `new TemplateAuthoringHttpError(0, undefined, message)`.

- [ ] **Step 4: Run the package tests**

Run: `npm test -w flowdoc-template-authoring`
Expected: PASS.

- [ ] **Step 5: Export the client and verify the build**

Add `export {createHttpTemplateAuthoringClient} from './httpClient';` and the option type to `src/index.ts`. Run `npm run build -w flowdoc-template-authoring`; expect PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/template-authoring/src/httpClient.ts packages/template-authoring/src/httpClient.test.ts \
  packages/template-authoring/src/index.ts
git commit -m "feat(template-authoring): add fetch-based client adapter"
```

---

### Task 5: Package component, preview, dialog, and styles

**Files:**
- Create: `packages/template-authoring/src/TemplateAuthoring.tsx`
- Create: `packages/template-authoring/src/ManifestPreview.tsx`
- Create: `packages/template-authoring/src/PublishDialog.tsx`
- Create: `packages/template-authoring/src/styles.css`
- Create: `packages/template-authoring/src/TemplateAuthoring.test.tsx`
- Modify: `packages/template-authoring/src/index.ts`

**Interfaces:**
- Consumes: Task 3 types/model, Task 4 client, `TemplateAuthoringHttpError`.
- Produces: `TemplateAuthoring` React component with `TemplateAuthoringProps`.

Accessible names the tests rely on: bucket select `Bucket`; scope select `Scope`; format select `Format`; textarea `Manifest source`; buttons `Validate`, `Publish`, `Load an existing template`; dialog `Publish template`; confirm `Confirm publish`; cancel `Cancel`.

- [ ] **Step 1: Write the failing component tests**

Use `// @vitest-environment jsdom` and a fake client. Import `TemplateAuthoring` from `./TemplateAuthoring` and `TemplateAuthoringHttpError` from `./errors`. Import `beforeEach`, `describe`, `expect`, `it`, `vi` from `vitest` and `cleanup`, `fireEvent`, `render`, `screen`, `waitFor`, `within` from `@testing-library/react`. Define the fixtures:

```tsx
const SOURCE = '{"schema":1,"id":"test-policy","version":"1.0.0"}';

const summary = (): TemplateSummary => ({
  id: 't', version: '1.0.0', scope: 'bucket', label: 'T',
  requiredCount: 1, optionalCount: 0,
});

const client = {
  listBuckets: vi.fn().mockResolvedValue([{name: 'default'}]),
  listTemplates: vi.fn().mockResolvedValue([]),
  getTemplate: vi.fn(),
  validateTemplateSource: vi.fn().mockResolvedValue({
    valid: true,
    manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
    manifestHash: 'abc123',
  }),
  publishTemplateSource: vi.fn().mockResolvedValue({
    templateId: 'test-policy', version: '1.0.0', scope: 'bucket', bucket: 'default',
    status: 'published', label: 'Test policy', manifestHash: 'abc123', schemaVersion: 1,
  }),
} satisfies TemplateAuthoringClient;

beforeEach(() => {
  vi.clearAllMocks();
  client.validateTemplateSource.mockResolvedValue({
    valid: true,
    manifest: {schema: 1, id: 'test-policy', version: '1.0.0', label: 'Test policy'},
    manifestHash: 'abc123',
  });
});
```

Cover:

```tsx
it('loads buckets and validates a manifest', async () => {
  render(<TemplateAuthoring client={client} />);
  expect(await screen.findByRole('option', {name: 'default'})).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  expect(await screen.findByText('test-policy')).toBeTruthy();
  expect(screen.getByText(/1\.0\.0/)).toBeTruthy();
  expect(screen.getByText('abc123')).toBeTruthy();
});

it('shows a path-qualified error and disables Publish', async () => {
  client.validateTemplateSource.mockResolvedValueOnce({valid: false, errors: [{path: '$.version', message: 'bad version'}]});
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  expect(await screen.findByText('$.version')).toBeTruthy();
  expect(await screen.findByText('bad version')).toBeTruthy();
  expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
});

it('clears the valid state when the source changes', async () => {
  render(<TemplateAuthoring client={client} />);
  const source = screen.getByLabelText('Manifest source');
  fireEvent.change(source, {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');
  expect(screen.getByRole('button', {name: 'Publish'})).not.toBeDisabled();
  fireEvent.change(source, {target: {value: `${SOURCE} `}});
  expect(screen.getByRole('button', {name: 'Publish'})).toBeDisabled();
});

it('loads an existing template as JSON', async () => {
  client.listTemplates.mockResolvedValueOnce([summary()]);
  client.getTemplate.mockResolvedValueOnce({templateId: 't', version: '1.0.0', scope: 'bucket', label: 'T', manifest: {schema: 2}});
  render(<TemplateAuthoring client={client} />);
  const option = await screen.findByRole('option', {name: /1\.0\.0/});
  fireEvent.change(screen.getByLabelText('Load an existing template'), {
    target: {value: option.getAttribute('value')},
  });
  await waitFor(() => expect((screen.getByLabelText('Manifest source') as HTMLTextAreaElement).value).toContain('"schema": 2'));
  expect((screen.getByLabelText('Format') as HTMLSelectElement).value).toBe('json');
});

it('confirms and publishes', async () => {
  const onPublished = vi.fn();
  render(<TemplateAuthoring client={client} onPublished={onPublished} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');
  fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
  const dialog = screen.getByRole('dialog', {name: 'Publish template'});
  fireEvent.click(within(dialog).getByRole('button', {name: 'Confirm publish'}));
  await screen.findByText(/Published/);
  expect(client.publishTemplateSource).toHaveBeenCalledWith({
    source: SOURCE,
    format: 'yaml',
    scope: 'bucket',
    bucket: 'default',
  });
  fireEvent.click(screen.getByRole('button', {name: 'Continue'}));
  expect(onPublished).toHaveBeenCalled();
});

it('shows 403 guidance and returns focus to Publish', async () => {
  client.publishTemplateSource.mockRejectedValueOnce(
    new TemplateAuthoringHttpError(403, {error: 'forbidden'}, 'forbidden'),
  );
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');
  fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
  fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
  expect(await screen.findByText(/owner grant|service token/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));
  expect(screen.getByRole('button', {name: 'Publish'})).toBe(document.activeElement);
});

it('shows 403 guidance and focus returns to the trigger', async () => {
  client.publishTemplateSource.mockRejectedValueOnce(new TemplateAuthoringHttpError(403, {error: 'forbidden'}, 'forbidden'));
  // publish, assert the guidance, assert focus is on the Publish button
});

it('shows distinct 409 guidance', async () => {
  client.publishTemplateSource.mockRejectedValueOnce(
    new TemplateAuthoringHttpError(409, {error: 'exists', code: 'TemplateVersionExists'}),
  );
  render(<TemplateAuthoring client={client} />);
  fireEvent.change(screen.getByLabelText('Manifest source'), {target: {value: SOURCE}});
  fireEvent.click(screen.getByRole('button', {name: 'Validate'}));
  await screen.findByText('test-policy');
  fireEvent.click(screen.getByRole('button', {name: 'Publish'}));
  fireEvent.click(screen.getByRole('button', {name: 'Confirm publish'}));
  expect(await screen.findByText(/new version/i)).toBeTruthy();
});
```

- [ ] **Step 2: Run and verify failure**

Run: `npm test -w flowdoc-template-authoring -- src/TemplateAuthoring.test.tsx`
Expected: FAIL because the component files do not exist.

- [ ] **Step 3: Implement the component**

`TemplateAuthoring` owns state: `buckets`, `bucket`, `scope`, `format`, `source`, `validation` (`idle | validating | valid | invalid`), `publish` (`idle | confirming | publishing | published`), `error`, `templates`, `loadKey`, `published`, `busy`. On mount, call `client.listBuckets()`, choose `initialBucket` or `default` or the first name. On bucket change, load `client.listTemplates(bucket)` and ignore failures; keep the select usable.

Behavior:
- Changing `source` or `format` clears `validation`, `error`, `published`, and any open dialog.
- `Validate` calls `client.validateTemplateSource(validateBody({source, format}))`; store valid/invalid; on transport error store `describePublishError`.
- `Publish` is enabled only when `validation === 'valid'`; it opens `PublishDialog` and resets error.
- Confirm calls `client.publishTemplateSource(authoringBody({source, format, scope, bucket: scope === 'bucket' ? bucket : undefined}))`; on success set `published`, render `Published <id>@<version>` plus a `Continue` button; clicking `Continue` calls `onPublished`; on failure store `describePublishError` and keep the dialog open.
- `Load an existing template` calls `client.getTemplate(id, version)`, sets `source` to `JSON.stringify(detail.manifest, null, 2)`, sets `format` to `'json'`, and resets validation. Pin the option value as `${id}@${version}`.
- Render the error region with `role="alert"` and a `<dl>`/`<ul>` containing `<code>{path}</code>` and the message. For a valid result, render `ManifestPreview`.
- `ManifestPreview` renders id, version, locale, schema/kind, hash, required/optional counts, sections, blocks, checks, section types, roles, and a nested placement list; a `<details>` contains the normalized JSON.
- `PublishDialog` renders `role="dialog" aria-modal="true" aria-labelledby`, focuses `Confirm publish` on mount, traps Tab between Cancel/Confirm, cancels on Escape when not busy, and calls `onCancel`/`onConfirm`. The parent focuses the Publish button after cancel/close.
- Add `src/styles.css` with `.fta-`-prefixed classes for layout, source textarea, error, preview, dialog backdrop, and focus-visible styles. Import `./styles.css` from `src/index.ts` so `tsup` extracts it and the banner re-adds it.

- [ ] **Step 4: Run the component and package tests**

Run: `npm test -w flowdoc-template-authoring`
Expected: PASS.

- [ ] **Step 5: Build and inspect CSS**

Run: `npm run build -w flowdoc-template-authoring`
Expected: PASS; `dist/index.css` is non-empty and `dist/index.js` begins with/contains `import "./index.css"` (the tsup banner).

- [ ] **Step 6: Commit**

```bash
git add packages/template-authoring/src/TemplateAuthoring.tsx \
  packages/template-authoring/src/ManifestPreview.tsx \
  packages/template-authoring/src/PublishDialog.tsx \
  packages/template-authoring/src/styles.css \
  packages/template-authoring/src/TemplateAuthoring.test.tsx \
  packages/template-authoring/src/index.ts
git commit -m "feat(template-authoring): add source editor, preview, and publish dialog"
```

---

### Task 6: Sandbox app integration

**Files:**
- Modify: `apps/web/package.json` (add `flowdoc-template-authoring`)
- Modify: `apps/web/src/main.tsx` (import package styles)
- Modify: `apps/web/src/App.tsx` (route)
- Modify: `apps/web/src/pages/TemplatesPage.tsx` (New template link)
- Create: `apps/web/src/pages/TemplateAuthoringPage.tsx`
- Create: `apps/web/src/pages/TemplateAuthoringPage.test.tsx`
- Create: `apps/web/src/pages/TemplatesPage.test.tsx`
- Modify: `package-lock.json` (run `npm install`)

**Interfaces:**
- Consumes: `TemplateAuthoring`, `createHttpTemplateAuthoringClient` from `flowdoc-template-authoring`; `getApiAccessToken` from `../api`.
- Produces route `/templates/new` and a link from `/templates`.

- [ ] **Step 1: Write the failing page tests**

`TemplateAuthoringPage.test.tsx`:

```tsx
import {render, screen} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createClient: vi.fn((_options?: unknown) => ({marker: true})),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));

vi.mock('flowdoc-template-authoring', () => ({
  TemplateAuthoring: () => <div data-testid="authoring" />,
  createHttpTemplateAuthoringClient: (...args: unknown[]) => mocks.createClient(...args),
}));

import {setApiAccessToken} from '../api';
import {TemplateAuthoringPage} from './TemplateAuthoringPage';

afterEach(() => {
  setApiAccessToken(null);
});

it('passes the bearer token to the client', () => {
  setApiAccessToken('test-token');
  render(<MemoryRouter><TemplateAuthoringPage /></MemoryRouter>);
  expect(mocks.createClient).toHaveBeenCalledWith(expect.objectContaining({
    headers: expect.any(Function),
  }));
  const options = mocks.createClient.mock.calls[0]?.[0] as {headers: () => Record<string, string>};
  expect(options.headers()).toEqual({Authorization: 'Bearer test-token'});
  expect(screen.getByTestId('authoring')).toBeTruthy();
});
```

`TemplatesPage.test.tsx`: mock `../api` so `listBuckets` resolves `[{name:'default'}]` and `listTemplates` resolves `[]`, render in `MemoryRouter`, and assert `screen.getByRole('link', {name: 'New template'})` has `href="/templates/new"`.

- [ ] **Step 2: Run and verify failure**

Run: `npm test -w @lexical-collab/web -- src/pages/TemplateAuthoringPage.test.tsx src/pages/TemplatesPage.test.tsx`
Expected: FAIL because the files/routes do not exist.

- [ ] **Step 3: Implement the app wiring**

- Add `"flowdoc-template-authoring": "0.1.0"` to `apps/web/package.json` dependencies; run `npm install` from the root.
- In `main.tsx`, add `import 'flowdoc-template-authoring/styles.css';` before `./styles.css`.
- In `App.tsx`, add `<Route path="/templates/new" element={<TemplateAuthoringPage />} />`.
- Create `TemplateAuthoringPage.tsx` with a module-level client created by `createHttpTemplateAuthoringClient({headers: () => { const token = getApiAccessToken(); return token === null ? {} : {Authorization: `Bearer ${token}`}; }})`; render `<TemplateAuthoring client={client} onBack={() => navigate('/templates')} onPublished={() => navigate('/templates')} />`.
- In `TemplatesPage.tsx`, add a `<Link className="button button-small" to="/templates/new">New template</Link>` in the page heading actions (next to the bucket select/count).

- [ ] **Step 4: Build the package, then run the app tests and typecheck**

Run: `npm run build -w flowdoc-template-authoring && npm test -w @lexical-collab/web -- src/pages/TemplateAuthoringPage.test.tsx src/pages/TemplatesPage.test.tsx`
Expected: PASS.

Run: `npm run typecheck -w @lexical-collab/web`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/web/package.json apps/web/src/main.tsx apps/web/src/App.tsx \
  apps/web/src/pages/TemplatesPage.tsx apps/web/src/pages/TemplateAuthoringPage.tsx \
  apps/web/src/pages/TemplateAuthoringPage.test.tsx apps/web/src/pages/TemplatesPage.test.tsx \
  package-lock.json
git commit -m "feat(web): add template authoring page"
```

---

### Task 7: Release wiring, package docs, and end-to-end verification

**Files:**
- Modify: `package.json` (`pretypecheck`, `pack:template-authoring`)
- Modify: `packages/template-authoring/README.md`
- Modify: `docs/runbooks/release-packages.md`
- Modify: `README.md` (package/scripts mention)
- Modify: `docs/API.md` and `docs/templates.md` only if Task 2 left gaps

**Interfaces:**
- Consumes: the package and app from Tasks 3–6.
- Produces: a buildable, packable, documented package and a clean-app install check.

- [ ] **Step 1: Write the package README**

Cover: install (`npm install flowdoc-template-authoring react react-dom`), quick start with `createHttpTemplateAuthoringClient`, the `TemplateAuthoringClient` contract, the five methods, the server endpoints, the optional `headers`/`credentials`/`baseUrl`, styling (`import 'flowdoc-template-authoring/styles.css'`), and the requirement that the host supply the adapter/auth. State ESM-only and the peer dependency.

- [ ] **Step 2: Update root scripts**

In `package.json`:
- `"pretypecheck": "npm run build -w flowdoc && npm run build -w flowdoc-template-authoring"`
- `"pack:template-authoring": "npm pack -w flowdoc-template-authoring --dry-run"`

Add a line near `pack:react` in `README.md` if that section exists.

- [ ] **Step 3: Add the release runbook section**

In `docs/runbooks/release-packages.md`, add a `flowdoc-template-authoring` section:
- Versioning independent of `flowdoc`; tag `template-authoring-v0.1.0`.
- Pre-release: `npm ci`, `npm run typecheck`, `npm test`, `npm run build -w flowdoc-template-authoring`.
- Inspect: `npm pack -w flowdoc-template-authoring --dry-run`; the tarball must contain `package.json`, `README.md`, `LICENSE`, `dist/index.js`, `dist/index.d.ts`, `dist/index.css`, and source maps; it must not contain `src/` or tests.
- Publish: `npm publish -w flowdoc-template-authoring` after `npm login`; verify with `npm view`.
- Clean-app verification: install the tarball in a temporary directory with React/ReactDOM and typecheck an import of the component and CSS.
- Note: the package has no dependency on the server's `@sesamecare-oss/redlock` gate and can publish independently.

- [ ] **Step 4: Run the repository verification**

Run in this order:
1. `npm run typecheck`
2. `npm test -w @lexical-collab/server -- src/templates/authoring-http.test.ts src/templates/routes.test.ts src/openapi.test.ts`
3. `npm test -w flowdoc-template-authoring`
4. `npm test -w @lexical-collab/web`
5. `npm run build -w flowdoc-template-authoring`
6. `npm run build -w @lexical-collab/web`
7. `npm pack -w flowdoc-template-authoring --dry-run`

Expected: all PASS; the tarball contents match the runbook list.

- [ ] **Step 5: Verify the package from a clean app**

```bash
tmp=$(mktemp -d)
npm pack -w flowdoc-template-authoring --pack-destination "$tmp" >/dev/null
cd "$tmp"
npm init -y >/dev/null
npm install ./flowdoc-template-authoring-0.1.0.tgz react react-dom typescript @types/react @types/react-dom >/dev/null
cat > css.d.ts <<'EOF'
declare module '*.css';
EOF
cat > index.tsx <<'EOF'
import {TemplateAuthoring, createHttpTemplateAuthoringClient} from 'flowdoc-template-authoring';
import 'flowdoc-template-authoring/styles.css';
void TemplateAuthoring;
void createHttpTemplateAuthoringClient;
EOF
npx tsc --noEmit --jsx react-jsx --module esnext --moduleResolution bundler --target es2022 --skipLibCheck index.tsx css.d.ts
```

Expected: exit 0. Do not run `npm publish`.

- [ ] **Step 6: Commit**

```bash
git add package.json README.md packages/template-authoring/README.md docs/runbooks/release-packages.md \
  docs/API.md docs/templates.md
git commit -m "docs(template-authoring): add package release and clean-app checks"
```

---

## Self-Review

- **Spec coverage:** server validate/publish, auth rule, package, sandbox app, release wiring, docs, and tests are each owned by a task. The Go showcase is intentionally the separate plan named in the spec.
- **Type consistency:** `TemplateSourceFormat`, `TemplateSourceError`, `TemplateValidationResult`, `PublishedTemplate`, and `TemplateAuthoringClient` are defined once in Task 3 and consumed by Tasks 4–6. Route codes match the client error extraction.
- **Error contract:** validate uses `200 {valid:false}`; publish uses `422 details.errors`; both 409 classes have distinct codes.
- **Review Focus tests:** hostile YAML (Task 1), 256 KiB (Task 1), auth matrix (Task 2), conflict mapping (Task 2), stale validation (Tasks 2 and 5).
- **No migration, no Go, no external dependency.** The only lockfile change is the workspace package and the sandbox dependency.
