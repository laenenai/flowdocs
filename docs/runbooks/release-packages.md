# Releasing the packages

This runbook covers publishing `flowdoc` (and, separately,
`flowdoc-template-authoring`, `@lexical-collab/server`, and
`@lexical-collab/mcp`) so another project can install them from npm.

## Current state (2026-12-09)

- `flowdoc@0.1.0` is the first public release; publish it with the `plaenen`
  npm account.
- `flowdoc-template-authoring@0.1.0` is packaged for its first independent
  public release and is unaffected by the server's Redlock release gate.
- The package is unscoped and the name `flowdoc` is available on npm.
- The package has `exports`, `files`, ESM output, declarations, CSS, and peer
  dependencies. It is packaged for publication.
- The package is **MIT** (`LICENSE` at the repository root and in the package).

## Blockers to settle before the first publish

1. **Authenticate.** The package is unscoped (`flowdoc`), owned by the
   `plaenen` npm account. Run `npm login` on any machine that publishes.
2. **Choose the canonical repository URL.** GitHub (`laenenai/flowdocs`) and
   GitLab (`gitlab.ecouncil.ae`) both exist. Add `repository`, `homepage`, and
   `bugs` for the one that will be public.
3. **Keep the license current.** The package is MIT; keep the root `LICENSE`
   and `packages/react/LICENSE` in sync if the copyright holder changes.
4. **Settle the `@sesamecare-oss/redlock` license before publishing
   `@lexical-collab/server` or shipping its container image (review I10 —
   RELEASE GATE).** The server tree pulls in
   `@sesamecare-oss/redlock@1.4.0` transitively through
   `@hocuspocus/extension-redis@4.9.0`, and that package's metadata
   declares `"license": "UNLICENSED"` — no rights to copy, modify, or
   redistribute — even though the published tarball also carries an MIT
   `LICENSE.md` (copyright 2015 Mike Marcacci; it is a fork of
   `node-redlock`). Publishing a package whose dependency graph contains
   an UNLICENSED dependency, or shipping a container image that bundles
   it, needs a counsel decision that the shipped MIT text actually grants
   the redistribution rights the metadata denies. **Until that
   disposition is recorded, or the dependency is replaced/removed**
   (an npm `override` to a properly licensed fork, an upstream fix, or
   patching the extension), publishing `@lexical-collab/server` and
   building release images is **blocked**. The React package (`flowdoc`)
   does not depend on it and is unaffected.

   Runtime posture (why this is a shipping question, not a correctness
   one): the extension is configured with `lockTimeout: 0`, which
   disables the Redlock path entirely — Postgres owns all locking — so
   the code is dead weight at runtime; only bundling/distribution needs
   the grant.

   **Hard gate — and what it does NOT block.** This is a
   **release/publication** gate, not a development gate. It blocks, with
   no workaround short of the two named exits (a recorded legal
   disposition, or replacing/removing the dependency):

   - `npm publish` of `@lexical-collab/server`;
   - building, exporting, or distributing any release/container image
     whose filesystem contains `node_modules/@sesamecare-oss/redlock`;
   - handing either to any party outside the organization.

   It does **not** block, and must not be used to hold up: merging this
   branch, running CI, or building and running internal/dev images on
   internal infrastructure — the license question is about
   *distribution*, which internal execution is not. (Only counsel can
   rule whether a specific internal artifact crosses that line — e.g.
   an image handed to a contractor or installed in a customer lab; route
   such cases through the same gate.) The merge can proceed while the
   gate stays open on the release path; the pre-release gate below
   enforces it mechanically at publish time (`npm ls
   @sesamecare-oss/redlock` must come back empty or carry the recorded
   disposition).

## One-time setup

```bash
npm login
npm whoami
```

For CI, create a granular npm token that can publish `flowdoc`. Store it as the
`NPM_TOKEN` repository secret. Do not put it in `.env`, a commit, or a shell
history file.

## Versioning

- The package follows SemVer. While major is `0`, a minor may break.
- The React package, server, and MCP package version independently. Tag releases
  per package: `react-v0.1.0`, `server-v0.2.0`, `mcp-v0.1.0`.
- Bump without creating a workspace-wide tag:

```bash
npm version patch -w flowdoc --no-git-tag-version
git add packages/react/package.json package-lock.json
git commit -m "release(react): v0.1.1"
git tag react-v0.1.1
```

- Update `packages/react/README.md` and the changelog/release notes for any
  public API or peer-dependency change.

## Pre-release gate

Run from the repository root:

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run smoke:collab
npm run templates:validate
```

For `@lexical-collab/server` (and any image containing it), the gate
also includes the license blocker above: verify the dependency graph
still contains no package whose metadata denies redistribution —
`npm ls @sesamecare-oss/redlock` must come back empty (removed/replaced)
or carry a recorded legal disposition before the publish step.

Then inspect exactly what would be published:

```bash
npm pack -w flowdoc --dry-run
npm pack -w flowdoc
tar -tf lexical-collab-react-0.1.0.tgz
```

The tarball must contain `package/package.json`, `package/README.md`,
`package/dist/index.js`, `package/dist/index.d.ts`, and
`package/dist/index.css` (plus source maps). It must not contain `src/`,
tests, `.env`, or repository-only files. `files: ["dist"]` plus the package
README and metadata produce that result.

`prepack` builds the package automatically, so a `npm pack` from a clean
checkout cannot ship stale output. CI still builds explicitly for a clear
failure.

## Publish

```bash
npm publish -w flowdoc
```

`flowdoc` is unscoped, so the package is public by default; `publishConfig`
still records the intent.
If the account has 2FA enabled, pass `--otp <code>` or use a CI token with the
right policy.

Immediately verify:

```bash
npm view flowdoc version dist-tags
npm view flowdoc peerDependencies
```

## Verify in a clean app

Do this in a temporary directory, not in the monorepo (a workspace install can
hide missing files):

```bash
tmp=$(mktemp -d)
cd "$tmp"
npm init -y
npm install flowdoc@0.1.0 react react-dom
npm install -D vite @vitejs/plugin-react
# create index.html + src/main.tsx that renders <CollaborativeEditor>
# pointing at a running FlowDoc server, then: npm run dev
```

Check that the editor loads, the styles apply, a document opens over the
WebSocket, and a comment can be created through the HTTP adapter. If the host
app cannot resolve `lexical`, it has a duplicate copy; the package depends on
Lexical 0.54 and the host must not install a second incompatible copy.

## `flowdoc-template-authoring`

The template-authoring React toolkit is a second independently published
package. It follows the `flowdoc` pattern above with the differences below.

### Versioning

- The package versions independently of `flowdoc`, the server, and the MCP
  package. While major is `0`, a minor release may break.
- Tag releases `template-authoring-v0.1.0` (per package, never
  workspace-wide):

```bash
npm version patch -w flowdoc-template-authoring --no-git-tag-version
git add packages/template-authoring/package.json package-lock.json
git commit -m "release(template-authoring): v0.1.1"
git tag template-authoring-v0.1.1
```

- Update `packages/template-authoring/README.md` and the changelog/release
  notes for any public API or peer-dependency change.

### Pre-release gate

Run from the repository root:

```bash
npm ci
npm run typecheck
npm test
npm run build -w flowdoc-template-authoring
```

### Inspect the tarball

```bash
npm pack -w flowdoc-template-authoring --dry-run
```

The tarball must contain `package/package.json`, `package/README.md`,
`package/LICENSE`, `package/dist/index.js`, `package/dist/index.d.ts`,
`package/dist/index.css`, and the dist source maps. It must not contain
`src/`, tests, `.env`, or repository-only files. `files: ["dist"]` plus the
package README and metadata produce that result, and `prepack` rebuilds so a
pack from a clean checkout cannot ship stale output.

### Publish

```bash
npm login
npm publish -w flowdoc-template-authoring
```

Immediately verify:

```bash
npm view flowdoc-template-authoring version dist-tags
npm view flowdoc-template-authoring peerDependencies
```

### Verify in a clean app

Do this in a temporary directory, not in the monorepo (a workspace install
can hide missing files). The package now ships runtime dependencies —
CodeMirror 6 and its JSON-Schema extension — declared in the tarball's
`package.json`, so the clean-app `npm install` below installs the tarball
**plus its dependencies**. That is deliberate: the check also proves the real
dependency graph resolves outside the workspace. The `css.d.ts` shim stands
in for the host's CSS handling; a real app gets that from its bundler:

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

The command must exit `0`. Do not run `npm publish` as part of this check.

### No dependency on the Redlock gate

The package is a browser toolkit over the template registry routes. It has no
dependency on `@lexical-collab/server` and nothing in its graph pulls in
`@sesamecare-oss/redlock`, so the license gate above does not apply:
`flowdoc-template-authoring` publishes independently of that decision.

## CI release workflow (recommended)

Publish on a package tag after CI is green:

```yaml
name: Release React package
on:
  push:
    tags: ['react-v*']
permissions:
  contents: read
  id-token: write
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          registry-url: https://registry.npmjs.org
      - run: npm ci
      - run: npm run build -w flowdoc
      - run: npm publish -w flowdoc --provenance --access public
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

`--provenance` needs `id-token: write` and a public source repository.

## Server and MCP packages

The React package is only the editor. A host also needs the collaboration/API
server and, if agents are used, the MCP client.

- `@lexical-collab/server`: publish the built package or ship the container
  image. The host supplies Postgres, storage, encryption keys, and the JWT
  signer. Do not publish `.env` or migration credentials.
- `@lexical-collab/mcp`: a thin stdio client over the HTTP API; publish it only
  if hosts want agents. It needs no database credentials of its own.

Version the server and React package together in release notes even though
they publish separately.

## Rollback

- Prefer `npm deprecate flowdoc@x.y.z "reason"` and publish a
  fixed version.
- Unpublishing is only possible for a short window and breaks consumers; do not
  rely on it.
- If a bad release escapes, deprecate it, publish the fix, and update the
  README/release notes. Never move a published version tag.
