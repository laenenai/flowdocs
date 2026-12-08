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
