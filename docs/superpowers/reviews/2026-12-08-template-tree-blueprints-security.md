# Template tree blueprint release verification

**Date:** 2026-12-09  
**Baseline:** `e05e6eda568a7cc4618e9f6e904dc262f819bc08` (`feat/template-tree-authoring`)  
**Status:** **BLOCKED — no release approval**

This is repeatable verification evidence, not an approval decision. The separately landed development-token fix on `main` is not included in this baseline. Manifests were unchanged throughout, and no production or test code was changed by this task.

## Open gates

1. **Dependency/license gate (resolved during evidence review).** `@sesamecare-oss/redlock@1.4.0`, transitive through `@hocuspocus/extension-redis@4.9.0`, declares `UNLICENSED` in `package.json` but ships `LICENSE.md` granting MIT (Copyright © 2015 Mike Marcacci). The checker now reads conventional license files for missing/`UNLICENSED` metadata, reports the mismatch as a warning, and requires attribution in `THIRD_PARTY_NOTICES.md`. The blocked-package rule was removed and the gate passes. This is a metadata correction, not a license exception; no dependency replacement is needed.
2. **Search abuse bounds (red, new finding):** the direct client-find saturation probes did not enforce either the planned 2,000-match cap or the 2 MiB scan cap. Details are below; these bounds must not be claimed as passing.
3. **Live Docker proof gap:** `tree-collaboration-security-e2e.mjs` and `test:tree-multi` could reach healthy, internally ready services but could not reach those services through this host's published ports. They stopped during setup, before their assertions. Their live checks are **not** marked passed and mocks were not substituted.
4. **Independent review and remaining load gates:** the controller owns the whole-branch review, so this task did not perform it. The practical local load run could not evaluate its container-memory gate; the full-size Compose load/soak remains outstanding on a supported host.

Two installed optional `@img/sharp` packages remain visible, scoped, non-blocking `LGPL-3.0-or-later` exceptions pending legal confirmation. The Vite build retains its non-blocking large-chunk advisory.

## Reproducible automated gates

Local verification used Node `22.23.5`, npm `10.9.9`, PostgreSQL `16.16`, and the existing real Redis service. Commands below abbreviate the loopback test database URL as `$TEST_DATABASE_URL`; it was explicitly supplied, along with `AUTH_MODE=dev`, wherever live integration tests required it.

| Command | Result |
| --- | --- |
| `AUTH_MODE=dev TEST_DATABASE_URL=$TEST_DATABASE_URL npm test -w @lexical-collab/server -- <19 focused security-negative files>` | **PASS:** 19 files, **278/278** tests, zero skipped. Coverage includes canonical grants, exact ACLs, route/move coverage, migration/grants/retry/recovery, recipient events, two-authority privacy, real database roles, distributed limits, lifecycle, redaction, and input budgets. |
| `git diff --exit-code -- package.json package-lock.json && npm ci` | **PASS:** clean install; 448 packages added and 453 audited. Neither manifest changed. |
| `npm audit --json` | **PASS:** 0 total vulnerabilities (0 critical/high/moderate/low/info). |
| `node scripts/tree-security-release-checks.mjs` | **PASS:** exit 0; manifests unchanged, audit clean, 439 installed packages checked, 437 strictly allowlisted, 2 scoped non-blocking exceptions, and 1 license-file resolution (redlock `LICENSE.md` grants MIT; package.json says `UNLICENSED`). Four workspace links were skipped. Required third-party notices are present. |
| `AUTH_MODE=dev TEST_DATABASE_URL=$TEST_DATABASE_URL npm test` | **PASS:** **2,694/2,694 tests in 187 files, zero skipped**. Server 146/2,262; React 32/221; MCP 2/37; web 7/174 (files/tests respectively). |
| `npm run typecheck` | **PASS:** all four workspaces. |
| `npm run build` | **PASS:** server, React, MCP, and web. Only the existing Vite chunk-size advisory. |
| `npm test -w flowdoc -- src/` | **PASS:** 32 files, **221/221** tests. |
| `npm test -w @lexical-collab/web -- src/` | **PASS:** 7 files, **174/174** tests. |
| `AUTH_MODE=dev TEST_DATABASE_URL=$TEST_DATABASE_URL npm test -w @lexical-collab/server -- src/openapi.test.ts` | **PASS:** 1 file, **6/6** tests. Route and response-contract coverage is current; `docs/openapi.json` was therefore left unchanged. |
| `node --check scripts/tree-security-release-checks.mjs` plus allowlist JSON parse | **PASS.** The live run resolved redlock from its shipped `LICENSE.md` (MIT) and failed closed for unknown license text; only the two sharp exceptions remain. |

An initial focused-suite invocation without `AUTH_MODE=dev` stopped during environment initialization. Supplying the documented development auth mode resolved that runner setup issue; the final results above are complete reruns, not selected passing cases.

## Clean migration, rollback, and retention

No `db:reset` or destructive operation against the shared development database was run. A new `flowdoc_release_test` database was created on the existing disposable-test PostgreSQL server, used, and dropped.

```sh
export DATABASE_URL=<fresh-disposable-database-url>
export TEST_DATABASE_URL="$DATABASE_URL"
export AUTH_MODE=dev
npm run db:migrate
npm run db:migrate:status
npm run db:migrate:down -- 16
npm run db:migrate:status   # expected nonzero here: two pending migrations
npm run db:migrate
npm run db:migrate:status
./node_modules/.bin/tsx scripts/tree-retention-worker.ts --dry-run
```

- Fresh apply reached **17 applied / 0 pending**, including 0016 and 0017.
- Pre-cutover down migration reverted 0017 then 0016: **15 applied / 2 pending**.
- Reapply returned to **17 applied / 0 pending**.
- The focused real-Postgres migration suite additionally passed equivalent/restricted migration, non-widening privacy, affirmative grant review, explicit unrepresentable repair, partial-cutover rollback, and idempotent failed/running retry coverage.
- Retention completed in **dry-run** mode: 0 candidates, 0 batches, **6 receipts** (one per lifecycle class). No destructive execution flag or purge authorization was supplied.
- The disposable database count after cleanup was zero.

## Live proofs

| Command | Result |
| --- | --- |
| `AUTH_MODE=dev node scripts/tree-authoring-e2e.mjs` | **PASS:** all nine completion markers. Real Chromium/API/WebSocket/Postgres/Redis coverage passed owner/restricted/scoped flows, XSS-safe labels, keyboard-equivalent moves, stale-write rejection, exact migration grant review and explicit recovery, expiry/re-mint, independent erasure/no-restore, and two-tab **128-node** updates with stable editor identity and scroll. |
| `AUTH_MODE=dev node scripts/tree-collaboration-security-e2e.mjs` | **UNAVAILABLE / exit 1 during setup.** Containers became healthy, but host API readiness failed. A separate diagnostic observed HTTP 200 inside the server container while the published host connection reset. No expiry, dropped-bus, stale-store, replacement, or byte-limit assertion from this script ran. |
| `AUTH_MODE=dev npm run test:tree-multi` | **UNAVAILABLE / exit 1 during setup.** The same host readiness failure occurred before the SSE assertions. No cross-instance browser-wire result is claimed. |
| `./node_modules/.bin/tsx scripts/tree-retention-worker.ts --dry-run` | **PASS:** output and disposal are recorded above. |

Both failed Compose runs removed their containers and volumes in cleanup. The successful browser proof and both failed scripts left no proof containers running. Existing local services were not wiped.

## Load and abuse evidence

Focused runnable abuse suites were also executed rather than relying only on the full-suite total:

- Server: **5 files, 38/38 tests passed**, including real 51-thread/101-reply cursor pagination (50/100 page boundaries), genuine PostgreSQL query cancellation, bounded generic/rate-limit outcomes, replacement budgets, and exact resulting-document limits.
- React: **3 files, 32/32 tests passed**, including repeated-character queries, replacement plans and preflights. Full web coverage separately passed late-result/generation and 128-row identity cases.
- The focused security suite and full real-database suite passed migration/tombstone/backup recovery and no-hidden-count/request-side-effect assertions.

### Practical three-instance load (measured gates pass; memory unevaluated)

The supported external-instance mode of the existing load script targeted three **real local API/WebSocket processes** on one fresh disposable database and the existing real Redis service. Each process had a stable, distinct `INSTANCE_ID`; no mock transport was used. The two-minute ramp respected the shared 10-dev-mints/minute/peer limit instead of disabling it.

```sh
AUTH_MODE=dev LOAD_BASE_URLS=<three-real-local-instances> \
LOAD_CLIENTS=18 LOAD_HOT_DOC_CLIENTS=9 \
LOAD_RAMP_SECONDS=120 LOAD_STEADY_SECONDS=15 npm run test:load
```

**Exit 2 — done with an unevaluated gate, not a full load pass.** One generator worker reported completely; **18/18 clients connected/synced**, with 0 connect failures, drops, authentication failures, maximum-attempt failures, or abnormal close frames. There were **424 edits** and 2,350 steady-window propagation samples: overall p95 **6 ms** / p99 **8 ms**; 1,764 cross-instance samples had p95 **6 ms** / p99 **9 ms**. API latency p95 and p99 were both **12 ms** across the three instances. All seven evaluated SLO gates passed. Container-memory growth was **not evaluated** in external-instance mode and is not claimed as passing.

An earlier local run incorrectly reused the host-default instance identity across all three processes and failed the cross-sample gate with zero cross-instance observations. Giving every process its required distinct identity corrected the runner, then produced the real cross-instance samples above. The initial local launcher also used an invalid zero drain value and was corrected before this measured run. Its final disposable database was dropped and its six listeners were explicitly stopped. This practical 18-client result does not replace the full-size Compose load, memory-growth check, or long soak.

### Direct search saturation probes (red)

The existing lower-size unit cases did not prove the Step 3 search limits, so the actual `findMatches` implementation was invoked with bounded synthetic ASCII input (no application content):

| Probe | Observed result | Gate |
| --- | --- | --- |
| 2 MiB repeated-character input, repeated-character query | **1,048,576 matches**, 151 ms | Two-second elapsed bound held in this run; **2,000-match cap failed**. |
| 2 MiB + 1 input, absent query | Returned normally with 0 matches in 1 ms | **2 MiB scan cap did not reject over-limit input**. |

These are algorithm-level probes of the client find implementation, not a claim that the independent server search route's 100-result response cap failed. They nevertheless falsify the planned release claim for 2,000-match/2 MiB bounds. No source fix was made in this evidence-only task.

## Disposition and follow-up

- The full automated suites, focused integration coverage, clean migration down/up, dry-run retention, and real Chromium authoring proof are positive evidence only for the scopes actually executed.
- The redlock license finding is resolved as a metadata correction: the shipped `LICENSE.md` grants MIT, the checker now honors it with a warning, and `THIRD_PARTY_NOTICES.md` carries the attribution. The failed search bounds and the two unexecuted live scripts independently prevent release approval.
- The two host-unavailable live scripts must be rerun on a host with working published-port forwarding (or after that infrastructure is repaired). Their assertions remain unexecuted here.
- The whole-branch security/accessibility review remains controller-owned and pending. This document does not substitute for that review or declare approval.
