# ADR 0021: CI and executable verification

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** ADR 0015, ADR 0019

## Context

The failure modes that matter are cross-process and cross-client. A clean
checkout must prove the MCP reference is current, the React package builds
before dependent typechecks, and the workspace passes typecheck, tests, and
build without a local `.env`.

## Decision

Use GitHub Actions with mise:

- `mise.toml` pins Node 22 and exposes `install`, `docs-check`, `typecheck`,
  `test`, `build`, `ci`, and `e2e` tasks.
- `.github/workflows/ci.yml` runs `mise run ci` on pushes to `main` and pull
  requests.
- `mise run ci` is
  `npm ci && npm run docs:mcp:check && npm run typecheck && npm run test && npm run build`.
- CI sets `NODE_ENV=test`, `AUTH_MODE=dev`, local encryption/storage, and the
  mock translation provider. The database CI script supplies the same safe
  defaults itself, so `mise run ci` works from a clean worktree with no local
  `.env`. Tests that exercise JWT mode set their own variables before
  importing the module.
- The root `pretypecheck` script builds `@lexical-collab/react` so the web
  workspace can resolve its types on a clean checkout.
- Unit CI does not run Docker-backed E2E; `npm run e2e` remains the local and
  Docker-enabled runner path.

## Development topology

Default development runs Postgres in Docker and the Node/Vite processes on the
host. A root `Dockerfile` and a `full` Compose profile build the server image
for deployability checks. This keeps hot reload fast without making every
frontend change wait on an image build.

## Consequences

- A clean checkout catches MCP docs drift, missing package builds, and workspace
  type errors.
- `mise run ci` reinstalls `node_modules`, which can interrupt a running dev
  server.
- The GitHub action versions still emit a Node 20 deprecation warning; it is
  non-blocking.
- Cross-client Playwright coverage remains a separate, heavier gate.

## References

- `mise.toml`
- `.github/workflows/ci.yml`
- `docs/DECISION_LOG.md` D14, D15
