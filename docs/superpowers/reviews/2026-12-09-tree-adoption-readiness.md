# Schema-3 tree adoption readiness (B2.0)

**Date:** 2026-12-09
**Base:** `ce91f7d` (docs-only plan commit on `feat/tree-adoption-b2`; `main` merge `aeab084`)
**Verified tree baseline:** 0578e5c (release review `2026-12-08-template-tree-blueprints-security.md`)
**Status:** in progress

## Baseline

- Branch: `feat/tree-adoption-b2`
- `git diff --name-only 0578e5c..HEAD` for tree paths: (empty)

No tree code changed since the verified baseline. The full `0578e5c..HEAD` diff is
the app-side encrypted image upload commit `8c4a73c` (merged to `main` in `aeab084`)
and the docs commits `9567307` and `ce91f7d`; no `packages/server/src/tree`,
`packages/server/src/collab.ts`, `packages/server/src/collab-config.test.ts`,
`packages/react/src`, or `migrations` path appears in it. Gates verified at
`0578e5c` therefore still apply unchanged.

## Migrations

- Command: `npm run db:migrate`, `npm run db:migrate:down -- 16`, then `npm run db:migrate`.
- Result: applied `0001`–`0017` (17 migrations, `Pending: 0`); reverted `0017_tree_lifecycle_security.sql` and `0016_template_tree_blueprints.sql` (latest applied `0015`, `Pending: 2`); re-applied `0016_template_tree_blueprints.sql` and `0017_tree_lifecycle_security.sql`; `Pending: 0`.

## Find bounds

- Constants: `packages/react/src/find/findMatches.ts:56:export const FIND_MAX_SCAN_BYTES = 2 * 1024 * 1024;` and `packages/react/src/find/findMatches.ts:62:export const FIND_MAX_MATCHES = 2_000;`.
- Command: `npm test -w flowdoc -- src/find`.
- Result: `Test Files 2 passed (2)`, `Tests 41 passed (41)`, 0 failed.

## Canonical CI

- Initial `mise run ci`: 1; this repo's local `lexical-redis-1` dependency (started by `npm run up`) held port 6379, so disposable Redis startup failed with `Bind for 0.0.0.0:6379 failed: port is already allocated`; no suites or migration idempotency ran.
- Authorized recovery: `docker stop lexical-redis-1` succeeded and `lsof -nP -iTCP:6379 -sTCP:LISTEN` produced no output. After the gates, `docker start lexical-redis-1` succeeded; `docker ps --filter name=lexical-redis-1` showed the container running and `lsof` confirmed `TCP *:6379 (LISTEN)`.
- `mise run ci` after the temporary stop: 0; totals across five workspaces were 207 test files passed (207) and 2,966 tests passed (2,966): MCP 2 files/37 tests, React 35/264, server 147/2,315, web 8/182, FlowDoc app 15/168. Built-server smoke: `FlowDoc smoke: all checks passed`. Migration idempotency rerun: `Database schema is up to date`, `Applied: 17`, `Pending: 0`; `ci database: migrate, status, tests, FlowDoc smoke, and idempotent rerun are clean`.
- `node scripts/tree-security-release-checks.mjs`: 0; `Result: PASS (manifests unchanged, 0 high/critical vulnerabilities, 0 blocking license violation(s), 2 accepted-risk exception(s), 1 license-file resolution(s))`.
