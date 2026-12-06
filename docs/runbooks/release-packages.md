# Releasing the packages

This runbook covers publishing `@lexical-collab/react` (and, separately,
`@lexical-collab/server` and `@lexical-collab/mcp`) so another project can
install them from npm.

## Current state (2026-12-06)

- `@lexical-collab/react@0.1.0` is **not published**. `npm view` returns 404.
- This machine is **not authenticated** to npm (`npm whoami` fails).
- The package has `exports`, `files`, ESM output, declarations, CSS, and peer
  dependencies. It is packaged for publication.
- The package has **no license** yet. That is a decision for the owner, not a
  build detail. Do not publish without it.

## Blockers to settle before the first publish

1. **Own the scope.** The package is `@lexical-collab/react`; the npm scope
   `@lexical-collab` must exist and the publisher must be a member. Create the
   org/user on npmjs.com, then `npm login`.
2. **Choose a license.** Add `license` to `packages/react/package.json` and a
   root `LICENSE` file. Public open source (for example MIT or Apache-2.0) and
   a proprietary `UNLICENSED` package are different npm access models.
3. **Choose the canonical repository URL.** GitHub (`laenenai/flowdocs`) and
   GitLab (`gitlab.ecouncil.ae`) both exist. Add `repository`, `homepage`, and
   `bugs` for the one that will be public.
4. **Decide the release channel.** Public npm (`access: public`, already set in
   `publishConfig`) or a private registry. A private scoped package needs a paid
   npm org and `access: restricted`.

## One-time setup

```bash
npm login
npm whoami
npm access ls-packages @lexical-collab
```

For CI, create a granular npm token that can publish the scope. Store it as the
`NPM_TOKEN` repository secret. Do not put it in `.env`, a commit, or a shell
history file.

## Versioning

- The package follows SemVer. While major is `0`, a minor may break.
- The React package, server, and MCP package version independently. Tag releases
  per package: `react-v0.1.0`, `server-v0.2.0`, `mcp-v0.1.0`.
- Bump without creating a workspace-wide tag:

```bash
npm version patch -w @lexical-collab/react --no-git-tag-version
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
npm run smoke:flowdoc
```

Then inspect exactly what would be published:

```bash
npm pack -w @lexical-collab/react --dry-run
npm pack -w @lexical-collab/react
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
npm publish -w @lexical-collab/react --access public
```

`publishConfig.access` is already `public`; the flag is explicit and harmless.
If the account has 2FA enabled, pass `--otp <code>` or use a CI token with the
right policy.

Immediately verify:

```bash
npm view @lexical-collab/react version dist-tags
npm view @lexical-collab/react peerDependencies
```

## Verify in a clean app

Do this in a temporary directory, not in the monorepo (a workspace install can
hide missing files):

```bash
tmp=$(mktemp -d)
cd "$tmp"
npm init -y
npm install @lexical-collab/react@0.1.0 react react-dom
npm install -D vite @vitejs/plugin-react
# create index.html + src/main.tsx that renders <CollaborativeEditor>
# pointing at a running FlowDoc server, then: npm run dev
```

Check that the editor loads, the styles apply, a document opens over the
WebSocket, and a comment can be created through the HTTP adapter. If the host
app cannot resolve `lexical`, it has a duplicate copy; the package depends on
Lexical 0.54 and the host must not install a second incompatible copy.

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
      - run: npm run build -w @lexical-collab/react
      - run: npm publish -w @lexical-collab/react --provenance --access public
        env:
          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}
```

`--provenance` needs `id-token: write` and a public source repository. Drop it
for a private registry.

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

- Prefer `npm deprecate @lexical-collab/react@x.y.z "reason"` and publish a
  fixed version.
- Unpublishing is only possible for a short window and breaks consumers; do not
  rely on it.
- If a bad release escapes, deprecate it, publish the fix, and update the
  README/release notes. Never move a published version tag.
