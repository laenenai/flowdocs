# In-app template authoring: validation API and published React package

**Status:** draft for approval
**Date:** 2026-12-09
**Base:** `feat/template-tree-authoring` (schema-3 tree blueprints already implemented there)
**Related:** [`2026-12-08-template-tree-blueprints-design.md`](2026-12-08-template-tree-blueprints-design.md), [`../plans/2026-12-08-template-tree-blueprints.md`](../plans/2026-12-08-template-tree-blueprints.md), [`../../templates.md`](../../templates.md), [`../../runbooks/release-packages.md`](../../runbooks/release-packages.md)

## Intent

Today templates enter the system only through the publish CLI or the
built-in/default seeders. The HTTP surface is read-only, and both web apps can
only preview and instantiate. Engineers and ops who author templates must leave
the app, edit a file, and run a command.

This change adds the smallest useful in-app authoring loop: paste or write a
YAML/JSON manifest, validate it against the same parser the CLI uses, inspect a
normalized preview, and publish it as an immutable version.

The authoring UI ships as a **real, publishable React package**
(`flowdoc-template-authoring`) with an injected API client and its own CSS. Both
the sandbox (`apps/web`) and the Go showcase (`apps/flowdoc-app/web`) consume it
from the workspace with no copying. Any other app can install it from npm and
supply an adapter. The first authors are engineers/ops comfortable with YAML, so
the surface is a source editor, not a guided form builder.

## Goals

- One validation API that never touches the database and returns either the
  normalized manifest + hash, or a path-qualified error.
- One publish API that re-validates the source, applies the existing
  immutability rules, and records the caller as `created_by`.
- Publish the authoring component as a reusable package with a documented
  client contract, exports, types, CSS, tests, and a release path.
- Use that package from both apps with a thin adapter each; no duplicated
  component source.
- Make the Go showcase work without changing any Go code: its proxy already
  mints a bucket-wide owner token for `/api/*`.
- Reuse the schema-1/2/3 parser, loader, hash, and publish code exactly as they
  are. No second validation path.
- Ship on the v3 branch without colliding with the other agent's worktree.

## Non-goals

- A structured/guided form builder. It can be added later on top of the same
  validation and publish APIs.
- Server-side drafts or collaborative editing of drafts. Publish is atomic;
  unpublished source stays in the browser.
- Editing, deleting, deprecating, or re-publishing an existing version. The
  registry stays immutable; authors publish a new version.
- Resolving nested document-template references or host configuration during
  validation. Those remain instantiation-time concerns.
- Authoring host-backed section types. The generic parser uses the deny-all
  host registry, so host sections fail validation just as they do in the CLI.
- Deployment-scoped publishing from a browser token, including the Go showcase.
- Client-side parsing or validation as the authority. The original
  parser/emitter/editor ban is superseded: the browser now runs a small
  internal YAML emitter for loading and conversion
  ([`2026-12-09-template-authoring-yaml-design.md`](2026-12-09-template-authoring-yaml-design.md))
  and a CodeMirror 6 source editor whose syntax/schema tooling parses locally
  for highlighting and advisory diagnostics
  ([`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).
  Server-side parsing, normalization, and validation remain authoritative and
  are the only publish gate.
- Reviving the sandbox app's production auth story. Its authoring page works in
  dev mode and shows a clear 401/403 when a collection token is missing.

## Anti-goals

- Client-side validation as the authority. The server always re-validates.
- Publishing a client-supplied normalized manifest or hash.
- Treating validation as a database read, or publish as a non-atomic step.
- Auto-substituting `latest`, a default template, or a repaired manifest.
- Silently accepting unknown fields, custom YAML tags, aliases, or unquoted
  versions.
- Exposing service credentials to either browser.
- Widening the Go BFF's authority for deployment-scoped templates.
- Shipping an unbuildable, unpublished package that only works inside this
  monorepo.

## Constraints found in the current code

- `loadTemplateSource(text, filename)` owns YAML/JSON loading and portable-YAML
  rules; it throws `TemplateValidationError` with a `path`.
- `parseTemplateManifest(input)` owns schema selection and normalization and
  throws the same error type. Schema 3 goes through
  `parseTreeTemplateManifest` with `DENY_ALL_TREE_HOSTS`.
- The parser is fail-fast: it reports the first error, not a collected list.
- `templateManifestHash(manifest)` is the canonical SHA-256.
- `publishTemplate({manifest, scope, bucket, createdBy})` is idempotent for the
  same hash and throws `TemplateVersionExists` / `TemplateVersionConflict`.
- `resolveScopeAccess(req)` returns the verified caller's bucket, prefix, role,
  and admin/service flags; it rejects document-scoped tokens for collection
  routes. `requireBucketAdmin(req)` accepts only the service token or the dev
  wildcard.
- The Go BFF proxy forwards `/api/*` with a **bucket-wide** token: configured
  bucket, empty prefix, configured role (default `owner`), no document claim.
  The browser never carries an API bearer token.
- Both `apps/web` and `apps/flowdoc-app/web` depend on the published `flowdoc`
  package and are npm workspaces. Their API clients and styles are separate.
- `flowdoc` is the packaging precedent: ESM, `tsup`, declarations, a CSS export,
  `files: ["dist"]`, `prepack`, and `publishConfig.access: public`.
- v3 is merged to `github/main` at `0578e5c` (PR #13), so `main` now contains
  both schema 3 and the Go showcase (`apps/flowdoc-app`). This feature branch is
  based on that `main`.
- `POST /api/templates/validate` and `POST /api/templates` will be discovered
  by `openapi.test.ts`, so `docs/openapi.json` must document both.
- The global `/api` limiter is 600 capacity / 100 per second. YAML parsing is
  CPU-bound, so the new routes get a tighter dedicated bucket.
- No migrations are required. The `templates` table already supports the
  fields used by publish.

## Approaches considered

### A. Source editor + validate + preview (chosen)

Serve the existing parser through two small HTTP routes and give authors a
monospace YAML/JSON editor with an error list and a normalized preview.

- **Pros:** one validation path; covers schemas 1, 2, and 3; survives schema
  changes; no new runtime dependency (later superseded — the CodeMirror
  source editor added runtime dependencies, see
  [`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md));
  fastest safe delivery; the API is the stable seam for a future form builder.
- **Cons:** assumes the author can read a manifest; less discoverable than a
  form.

### B. Structured form builder

Model every field, including recursive placements and policy overrides, as form
controls.

- **Pros:** best for non-technical authors.
- **Cons:** large; would lag schema 3; can generate combinations the parser
  rejects anyway; needs continuous maintenance as v3 evolves.

### C. Hybrid

Form for top-level metadata and document templates, source editor for tree
templates.

- **Pros:** some guidance for simple templates.
- **Cons:** two authoring models to test and keep consistent; little benefit for
  the confirmed engineer/ops audience. Rejected for v1.

### D. How to share the editor between apps

1. **Publish a dedicated package (chosen).** `packages/template-authoring`
   (`flowdoc-template-authoring`) owns the component, model helpers, styles,
   types, and tests. Both apps depend on it. No source is copied.
2. **Copy the component into both apps.** Fast but rejected: two copies rot, and
   the user explicitly requires a reusable published component.
3. **Put it in `flowdoc`.** Rejected: that package is the collaborative editor;
   admin authoring UI does not belong in it and would bloat every editor
   consumer.

The package is intentionally headless about transport: it takes a
`TemplateAuthoringClient`. It also ships an optional fetch-based HTTP adapter
for external consumers.

## Delivery sequencing

The component and the server API are the stable seams, so the work is split
into two plans that execute **in the same main-based worktree**:

1. **Core.** The two server routes, the published `flowdoc-template-authoring`
   package, sandbox integration, OpenAPI/docs, packaging, and release wiring.
   This is working, testable software on its own.
2. **Go showcase.** Add `/templates/new` and the Documents-page entry to
   `apps/flowdoc-app/web`, consuming the package, then add the Playwright
   proof. It needs no Go code and runs after the core package exists in the
   workspace.

Both plans touch the same branch and run sequentially. The second is small and
independent, but it no longer needs a separate worktree: `main` already contains
the Go app alongside v3.

## Design

### 1. Source parsing helper

Add a small server helper (in `packages/server/src/templates/authoring.ts` or a
new `source.ts`) so both routes share one path:

```ts
export type TemplateSourceFormat = 'yaml' | 'json';

export function parseTemplateSource(
  source: string,
  format: TemplateSourceFormat,
): TemplateManifest {
  return parseTemplateManifest(
    loadTemplateSource(source, format === 'json' ? 'template.json' : 'template.yaml'),
  );
}
```

Rules:

- The body carries `source` and `format`; the client never sends a filename.
- `format` is exactly `yaml` or `json`; anything else is a `422` request error.
- The raw source is capped at 256 KiB (normalized manifest budgets are enforced
  by the parser). Exceeding the cap is a `422` with `code: "SourceTooLarge"`.
- `TemplateValidationError` is caught and mapped to its `path` and a message
  with the leading `path: ` prefix stripped, so the client can render the path
  separately.
- Because the parser is fail-fast, `errors` has **at most one** element in v1.
  The array shape is a stable contract for a future collecting parser.
- No stack traces or internal file paths are returned.

### 2. `POST /api/templates/validate`

Purpose: check source without touching the database. It is a linter, so a
completed check returns `200` even when the manifest is invalid.

Request:

```json
{"source": "schema: 3\nkind: tree\n...", "format": "yaml"}
```

Response, valid:

```json
{
  "valid": true,
  "manifest": { "...": "normalized manifest" },
  "manifestHash": "…64 hex chars…"
}
```

Response, invalid:

```json
{
  "valid": false,
  "errors": [
    {"path": "$.sections[0].key", "message": "section key must be a slug"}
  ]
}
```

- Auth: `resolveScopeAccess(req)`. Any collection-scope caller (service token,
  dev wildcard, or non-document JWT) may validate. Document-scoped tokens are
  rejected by the existing helper.
- Rate limit: a dedicated in-process token bucket (capacity 20, refill 2/s) on
  top of the global `/api` limiter.
- `Cache-Control: no-store`; the response is the author's own input.
- No database import on this path, matching the CLI's `--validate`.

### 3. `POST /api/templates`

Purpose: publish an immutable version. The source is re-validated here; the
client cannot publish a normalized manifest directly.

Request:

```json
{"source": "…", "format": "yaml", "scope": "bucket", "bucket": "acme"}
```

Rules:

- `scope` is `bucket` or `deployment`.
- `bucket` is required exactly when `scope` is `bucket`, and must pass
  `validateBucketName`. It is rejected when `scope` is `deployment`.
- Re-run `parseTemplateSource`; invalid source is `422` with
  `code: "TemplateInvalid"` and `details.errors` in the same
  `{path, message}` shape. The error middleware already serializes
  `{error, code, details}`, so no new envelope is invented.
- Call `publishTemplate({manifest, scope, bucket, createdBy})` unchanged.
- Map `TemplateVersionExists` and `TemplateVersionConflict` to `409` with
  distinct codes so the client can give accurate guidance:
  - `TemplateVersionExists`: same id/version, different manifest hash.
  - `TemplateVersionConflict`: same id/version under another scope/bucket, or
    the row is not currently published.
- `createdBy` is the verified actor id.
- Rate limit: the same dedicated bucket.
- Success returns `201` with:

```json
{
  "templateId": "acme/project-brief",
  "version": "1.0.0",
  "scope": "bucket",
  "bucket": "acme",
  "status": "published",
  "label": {"en": "Project brief"},
  "manifestHash": "…",
  "schemaVersion": 3
}
```

Republishing the identical manifest is an idempotent success; the body carries
the existing row.

#### Publish authorization (deliberate, narrow extension)

Publish accepts either:

1. the existing administrator path: service token or dev wildcard
   (`requestScope.admin === true`), or
2. for **bucket-scoped** publishes only, a verified JWT whose role is `owner`
   and whose prefix is empty (a whole-bucket owner token), for that same
   bucket.

Deployment-scoped publishes remain administrator-only. A prefix-scoped owner,
a document-scoped owner, a viewer/editor/commenter/reviewer, or an owner naming
another bucket is denied with `403`.

Rationale: the Go BFF mints exactly a bucket-wide owner token for every logged-in
demo user, so the showcase can publish without Go changes or a service token in
the browser. A bucket-wide owner token already grants owner across documents in
that bucket, so allowing it to publish a bucket-scoped template does not widen
its reach beyond the bucket. The rule is still narrower than "any owner":
prefix- and document-scoped owners cannot publish bucket-wide templates. The
demo role remains configurable; setting `FLOWDOC_DEMO_ROLE` below `owner` makes
publishing a clear 403 by design.

### 4. The published package

Create `packages/template-authoring`:

```
package.json
tsconfig.json
tsup.config.ts
README.md
LICENSE
src/index.ts
src/TemplateAuthoring.tsx
src/model.ts
src/httpClient.ts
src/styles.css
src/*.test.ts(x)
```

Package metadata:

```json
{
  "name": "flowdoc-template-authoring",
  "version": "0.1.0",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "development": "./src/index.ts",
      "import": "./dist/index.js"
    },
    "./styles.css": {
      "development": "./src/styles.css",
      "import": "./dist/index.css"
    }
  },
  "files": ["dist"],
  "sideEffects": ["*.css"],
  "publishConfig": {"access": "public"},
  "peerDependencies": {"react": ">=18"},
  "scripts": {
    "build": "tsup",
    "prepack": "npm run build",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run --passWithNoTests"
  }
}
```

- The name is checked available on npm (`flowdoc-template-authoring` is free as
  of this design).
- ESM only, `tsup`, declarations, CSS extracted to `dist/index.css`, MIT, same
  release conventions as `flowdoc`. Mirror `flowdoc`'s `tsup` CSS banner so
  importing the package also loads its styles; the explicit `./styles.css`
  export remains for bundlers that need it.
- The `development` export condition lets both Vite apps run against source
  during `dev`; production builds use `dist` and must build the package first.
- Runtime dependencies: the editor ships CodeMirror 6 and its JSON-Schema
  extension (see
  [`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md));
  React remains a peer, and testing libraries stay dev-only.
- `README.md` documents installation, the `TemplateAuthoringClient` contract,
  the optional HTTP adapter, and the server endpoints.

Public API:

```ts
export {TemplateAuthoring} from './TemplateAuthoring';
export {createHttpTemplateAuthoringClient} from './httpClient';
export {
  authoringBody,
  summarizeManifest,
  formatValidationErrors,
  describePublishError,
} from './model';
export type {
  AuthoringManifest,
  BucketSummary,
  PublishedTemplate,
  TemplateAuthoringClient,
  TemplateAuthoringProps,
  TemplateDetail,
  TemplateScope,
  TemplateSourceError,
  TemplateSourceFormat,
  TemplateSummary,
  TemplateValidationResult,
} from './types';
```

Client contract:

```ts
export type TemplateAuthoringClient = {
  listBuckets(): Promise<BucketSummary[]>;
  listTemplates(bucket?: string): Promise<TemplateSummary[]>;
  getTemplate(id: string, version: string): Promise<TemplateDetail>;
  validateTemplateSource(input: {
    source: string;
    format: TemplateSourceFormat;
  }): Promise<TemplateValidationResult>;
  publishTemplateSource(input: {
    source: string;
    format: TemplateSourceFormat;
    scope: TemplateScope;
    bucket?: string;
  }): Promise<PublishedTemplate>;
};
```

Optional HTTP adapter for external consumers:

```ts
export function createHttpTemplateAuthoringClient(options?: {
  baseUrl?: string;                 // default ''
  headers?: () => Record<string, string>;
  credentials?: RequestCredentials; // default 'same-origin'
  fetch?: typeof fetch;
}): TemplateAuthoringClient;
```

It calls `/api/templates` and `/api/templates/validate`, throws an
`TemplateAuthoringHttpError` carrying `status`, `code`, `body`, and
`details.errors`, and is covered by tests with an injected fetch.

The component is presentational and transport-free: no router, no global
token, no app-specific imports. `TemplateAuthoringProps`:

```ts
export type TemplateAuthoringProps = {
  client: TemplateAuthoringClient;
  initialBucket?: string;
  onPublished?: (published: PublishedTemplate) => void;
  onBack?: () => void;
};
```

### 5. Preview model

The package uses a deliberately narrow manifest view rather than duplicating the
full server schema:

```ts
type AuthoringManifest = {
  schema: 1 | 2 | 3;
  id: string;
  version: string;
  defaultLocale?: string;
  label: LocalizedText;
  blocks?: Array<{key: string; type: string; label: LocalizedText; required: boolean}>;
  sections?: Array<{key: string; label: LocalizedText}>;
  checks?: unknown[];
  sectionTypes?: Record<string, {label: LocalizedText}>;
  acl?: Record<string, {label: LocalizedText; capabilities?: string[]; sections?: unknown}>;
  tree?: {root: {key: string; type: string; label: LocalizedText; children?: unknown[]}};
};
```

Schema 3 is summarized as an indented placement outline, section-type list, and
ACL role matrix; schemas 1/2 as sections, required/optional block counts, and
checks. `summarizeManifest` accepts `unknown` and degrades to
id/version/label when the shape is unfamiliar. All rendered values are text
nodes; no HTML injection.

### 6. Component layout

Top to bottom:

1. **Header** — title, description, and a back action (`onBack`, or a plain
   link/button).
2. **Scope** — bucket select (from `listBuckets`) and scope select
   (`bucket` / `deployment`). Deployment disables the bucket field. The
   sandbox defaults to the first bucket; the showcase passes the BFF's
   configured demo bucket as `initialBucket`.
3. **Source** — format toggle (YAML / JSON) and a CodeMirror 6 source editor
   (superseding the original plain textarea; see
   [`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).
   The editor adds YAML/JSON highlighting, line numbers, folding, search,
   bracket matching, undo/redo, and advisory schema-aware completion and
   inline checks. A visible label, the character count, and the 256 KiB hint
   stay; inline assistance switches off above 128 KiB. Editing still
   invalidates validation exactly as before.
4. **Load an existing template** — options from
   `listTemplates(selectedBucket)`; selecting one fetches `getTemplate`, inserts
   its manifest in the currently selected format (YAML by default). It also
   shows a hint to change `id` and `version` before publishing. This is the
   clone-from-default workflow without server changes. Scope is left as the
   author chose.
5. **Actions** — “Validate” and “Publish”. Publish is disabled until the
   current source has a successful validation; editing the source clears that
   state. Publish also re-validates on the server. A “Convert to YAML/JSON”
   action rewrites the validated source in the other format and re-validates
   it; it is enabled only after a successful validation.
6. **Result** — an `aria-live` region. Invalid: an error row `path — message`
   (at most one in v1). Valid: the preview.
7. **Preview** — schema/kind, id/version/defaultLocale, label, manifest hash,
   and the schema-specific summary above. A “Show normalized JSON” disclosure
   renders `JSON.stringify(manifest, null, 2)`.
8. **Publish confirmation** — a focus-trapped dialog: “Publish
   `<id>@<version>` as `<scope>`? Published versions are immutable.” Escape
   cancels; focus returns to the trigger.
9. **Publish result** — success banner with id/version/scope/hash and a
   `onPublished` callback/link; 401/403 explains the credential requirement;
   409 branches on `code` (new version vs scope conflict); 422 shows the parser
   error.

Pure helpers live in `src/model.ts` and are tested without a DOM:
`authoringBody`, `summarizeManifest`, `formatValidationErrors`, and
`describePublishError` (including the two 409 codes).

### 7. App wiring

**Sandbox (`apps/web`)**
- Add `flowdoc-template-authoring` as a workspace dependency.
- Add `/templates/new` to `App.tsx`.
- Add a secondary “New template” action on `TemplatesPage`.
- Use `createHttpTemplateAuthoringClient` with the app's token header (or an
  adapter over `api.ts`). Works with the dev wildcard; in JWT mode without a
  collection token it shows the server's 401/403. The sandbox is the
  development surface; the Go showcase is the product-like one.
- Import `flowdoc-template-authoring/styles.css` from `main.tsx`.

**Go showcase (`apps/flowdoc-app/web`)**
- Add the same workspace dependency.
- Add `/templates/new` inside the authenticated `Shell` in `App.tsx`.
- Add a “New template” button next to “New from template” on `DocumentsPage`;
  the existing `TemplateGallery` continues to list and instantiate templates.
- Use `createHttpTemplateAuthoringClient` with `credentials: 'same-origin'` and
  no Authorization header. The BFF proxy supplies the token.
- Import the package stylesheet from `main.tsx`.
- No Go changes. The BFF proxy already forwards the two routes and mints the
  bucket-wide owner token the publish rule accepts. Add a showcase e2e proof
  instead of new Go code.

### 8. Build and release wiring

- Root `pretypecheck` builds both `flowdoc` and `flowdoc-template-authoring`
  before app typechecks.
- `scripts/app-build.mjs` builds `flowdoc-template-authoring` before
  `@flowdoc/app-web`, alongside the existing `flowdoc` build.
- Root `build` continues to build all workspaces; the new package has its own
  `build` script.
- Add `pack:template-authoring` (`npm pack -w flowdoc-template-authoring
  --dry-run`) and document the real publish in
  `docs/runbooks/release-packages.md` under a new
  `flowdoc-template-authoring` section: versioning, `npm pack` inspection, a
  clean-app install check, `npm publish -w flowdoc-template-authoring`, and tag
  `template-authoring-v0.1.0`.
- The package tarball must contain `package.json`, `README.md`, `LICENSE`,
  `dist/index.js`, `dist/index.d.ts`, `dist/index.css`, and source maps; it
  must not contain `src/` or tests.
- Actual `npm publish` remains a release action after approval and npm
  authentication; implementation verifies with `npm pack` and a clean-app
  install, not by pushing to the registry unasked.
- Mirror the editor package's release posture. `flowdoc` is packaged,
  runbook-documented, and public-intent, but it is **not currently on npm**
  (`npm view flowdoc` returns 404); the runbook's first-publish blockers are the
  npm login, the canonical repository URL, and license metadata. The new
  package follows the same path and can publish independently. Neither React
  package is affected by the server's `@sesamecare-oss/redlock` license gate.

### 9. Server module layout

- Add the two routes to `packages/server/src/templates/routes.ts` (so
  `mountTemplateRoutes` and the OpenAPI route scan keep working).
- Put body parsing/validation, the publish-authorization predicate, and error
  mapping in a small helper such as
  `packages/server/src/templates/authoring-http.ts`, unit-tested directly.
- Add `publishTemplate` to the existing `vi.mock('./db.js')` in
  `routes.test.ts`; unit tests do not need a database. The existing
  `postgres.integration.test.ts` covers `publishTemplate` itself.
- No migration. No index change.

### 10. Security and limits

- Validation never reads the database.
- Publish re-validates and never accepts a client-normalized manifest.
- Raw source ≤ 256 KiB; JSON body already capped at 1 MiB by Express.
- Dedicated per-process rate bucket; the ingress remains the distributed
  limiter, consistent with the rest of the API.
- Auth, bucket, prefix, and `createdBy` come from verified claims, never the
  body.
- The bucket-wide-owner publish rule is explicit and tested; deployment scope
  and cross-bucket publishes stay administrator-only.
- Errors echo only the author's own manifest values and the parser's path;
  no stack, environment, or database detail.
- `Cache-Control: no-store` on both responses.
- The package ships the CodeMirror editor's runtime dependencies (see
  [`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md));
  React remains a peer, and there is no Go code change.

## Testing

- **Server helper tests:** YAML and JSON valid sources, format rejection, size
  rejection, path preservation, schema-1/2/3 normalization, unknown fields,
  aliases, duplicate keys, unquoted version, at-most-one error.
- **Server route tests:** 401 unauthenticated; dev wildcard allowed; document
  token rejected; validate 200 valid/invalid; publish admin allowed; bucket-wide
  owner JWT allowed for its own bucket; prefix-scoped owner, document owner,
  viewer, cross-bucket, and deployment scope denied; bucket/deployment body
  rules; `createdBy` from the actor; both 409 codes; invalid source 422 with
  `details.errors`; OpenAPI coverage.
- **Package model tests:** body construction, tree/document summaries, error
  formatting, publish error guidance for 401/403/409/422, HTTP adapter request
  shapes and error extraction.
- **Package component tests:** initial state, validate success/preview, validate
  failure, editing clears valid state, load-existing inserts the manifest in the
  selected format (YAML by default), the convert action rewrites and re-validates
  the source, publish confirmation/success, 403/409 guidance, focus return,
  `aria-live`.
- **Sandbox app tests:** route renders with the package; adapter calls the right
  endpoints; Templates page links to the new route.
- **Showcase app tests:** route renders inside the authenticated shell; adapter
  uses relative `/api` with no Authorization header; Documents page entry.
- **Showcase e2e:** sign in, open the authoring page, validate, publish a
  bucket-scoped template, then instantiate a document from it. Extends
  `scripts/app-e2e.mjs`.
- **Packaging:** `npm pack -w flowdoc-template-authoring --dry-run` tarball
  assertions, plus a clean temporary app that installs the tarball, imports the
  component and CSS, and typechecks.
- **Regression:** existing template gallery, instantiation, publish CLI, Go BFF
  proxy/token tests, and OpenAPI tests stay green.

## Decisions made in this design

- Approach A (source editor) is chosen; a form builder is a later layer.
- The UI is a published workspace package, not a copy in each app.
- Validation returns `200` with `valid: false` for a completed lint, so the UI
  treats expected invalid input as data, not a transport error.
- `errors` is an array with at most one element until the parser collects
  multiple errors.
- Publish-time validation failures use the existing `{error, code, details}`
  envelope with `details.errors`.
- The two 409 classes have distinct codes and distinct UI copy.
- Bucket-wide owner JWTs may publish bucket-scoped templates; deployment
  publishes stay administrator-only.
- The package is transport-injected and also ships an optional fetch adapter.
- No server-side drafts; publishing is atomic and immutable.
- Host-backed section types remain unavailable until a trusted host registry is
  wired into the authoring path.
- Work happens in one isolated worktree branched from `github/main` at
  `0578e5c`, after v3 was merged. The core and Go-showcase plans execute
  sequentially in that worktree.

## Size

This is a multi-part project delivered as two plans in the same v3 worktree:
(1) two server routes and their auth rule, a new published React package with
build/pack/release wiring and tests, sandbox integration, and docs, and (2) a
small Go-showcase integration that consumes the package. It adds one workspace
package and lockfile entries, but no migration or Go code. The package's
original zero-runtime-dependency posture was later reversed by the CodeMirror
editor design
([`2026-12-09-template-authoring-codemirror-design.md`](2026-12-09-template-authoring-codemirror-design.md)).

## Left to the builder

- Exact dialog markup and focus-trap implementation.
- Copy and visual styling within the package and each app's design system.
- Whether validation is also triggered on blur or only by the button (the
  design requires at least the explicit button).
- Whether to persist the draft in `localStorage`; not required.
- The exact `scripts/app-e2e.mjs` fixture and how it reuses the existing Dex
  login flow.
