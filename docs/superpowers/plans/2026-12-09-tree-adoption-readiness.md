# Schema-3 Tree Adoption Readiness (B2.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Confirm the schema-3 tree feature already merged on `main` still passes its automated, migration, and live gates from the adoption base, and record the one post-merge load item before any Go BFF or app tree work starts.

**Architecture:** This is a verification plan, not a feature build. Each task runs one gate from the release review (`docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`) against the current `main`, captures the exact command and output, and appends the evidence to a readiness record. No tree code changes are expected; only app and docs commits have landed since the merged baseline.

**Tech Stack:** Node 22, npm workspaces, `mise` tasks, PostgreSQL 16 (Docker), Redis 7 (Docker), Playwright, Docker Compose (`docker-compose.yml`, `docker-compose.multi.yml`).

**Spec:** `docs/superpowers/specs/2026-12-09-tree-authoring-adoption-design.md`

## Global Constraints

- Adoption base is `main` at `aeab084` or later. Do not re-merge the old `feat/template-tree-authoring` branch.
- Never claim a gate passed without pasting the command and its actual result.
- If Docker cannot publish the ports a live proof needs, record the exact failure and cite the merged-baseline evidence from the release review; do not report a fresh pass.
- Do not modify tree security code, migrations, or live-proof scripts in this plan. A real defect found here stops the plan and becomes its own fix task.
- The only known open release item is the full-size Compose load/soak plus container-memory gate; it is run post-merge on a supported host and does not block B2.1. Record it, do not silently drop it.
- Use `mise` for project tasks where a task exists (`mise run ci`); run the raw command otherwise.
- Evidence lives in `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`. Each task appends its own section; do not rewrite earlier sections.

## Review Focus

1. **Wrong baseline or database.** A gate run on a stale checkout or the app's development database can look green while proving nothing about `main`. Every task records `git rev-parse --short HEAD` and, where a database is involved, the exact `DATABASE_URL`.
2. **Infrastructure failure reported as a pass.** The tree live proofs need published Docker ports. A setup failure must be recorded verbatim and cannot be counted as a passing run.
3. **Migrations that cannot actually revert.** Applying `0016`/`0017` is not enough; the down path must reach `0015` and re-apply cleanly without leftover objects.
4. **A proof that exits zero without exercising the claim.** Record the proof's marker lines (owner/restricted/scoped authoring, fences, SSE replay, read-only), not only the process exit code.
5. **The load/soak item disappearing.** The readiness record must carry it as an explicit open row with an owner and the revert condition.

---

### Task 1: Confirm the adoption baseline

**Files:**
- Create: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: `git` commands below (no code)

**Interfaces:**
- Consumes: nothing.
- Produces: the evidence record with the baseline commit, branch, and the "no tree code changed since the merged baseline" statement that every later task references.

- [ ] **Step 1: Confirm the branch and base**

Run:
```bash
git fetch github --prune
git rev-parse --short HEAD
git log --oneline -3
```
Expected: `HEAD` is `aeab084` or a later `main` commit; the top line is a merge or adoption commit, not a tree-feature commit.

- [ ] **Step 2: Prove no tree code changed since the verified baseline**

Run:
```bash
git diff --name-only 0578e5c..HEAD -- \
  packages/server/src/tree packages/server/src/collab.ts \
  packages/server/src/collab-config.test.ts packages/react/src \
  migrations
```
Expected: no output. If anything is listed, stop: that path changes the scope, and the affected gate (Task 2, 4, or 5) must be re-run and called out in the record.

- [ ] **Step 3: Create the evidence record**

Create `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md` with:

```markdown
# Schema-3 tree adoption readiness (B2.0)

**Date:** 2026-12-09
**Base:** <HEAD sha> (`main`)
**Verified tree baseline:** 0578e5c (release review `2026-12-08-template-tree-blueprints-security.md`)
**Status:** in progress

## Baseline

- Branch: <branch name>
- `git diff --name-only 0578e5c..HEAD` for tree paths: <empty or list>
```

- [ ] **Step 4: Commit the record**

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: start tree adoption readiness record"
```

---

### Task 2: Migration round-trip for 0016 and 0017

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: disposable PostgreSQL via Docker Compose

**Interfaces:**
- Consumes: the baseline row from Task 1.
- Produces: a `Migrations` evidence section proving `0001`–`0017` apply, `0017`/`0016` reverse to `0015`, and re-apply with zero pending.

- [ ] **Step 1: Start a disposable database**

Run:
```bash
docker compose -p lexical-ci -f docker-compose.yml --profile e2e up -d --wait db-e2e
export DATABASE_URL='postgres://lexical:lexical@127.0.0.1:5435/lexical'
```
Expected: `db-e2e` healthy on port 5435. Never point this at `.env`'s shared database.

- [ ] **Step 2: Apply from empty and confirm zero pending**

Run:
```bash
npm run db:migrate
npm run db:migrate:status
```
Expected: all migrations `0001`–`0017` applied; the final line is `Pending: 0`.

- [ ] **Step 3: Reverse 0017 and 0016**

Run:
```bash
npm run db:migrate:down -- 16
npm run db:migrate:status
```
Expected: `Reverted migrations:` lists `0017_tree_lifecycle_security.sql` and `0016_template_tree_blueprints.sql`; status shows `0015` as the latest applied and `Pending: 2`.

- [ ] **Step 4: Re-apply and confirm idempotency**

Run:
```bash
npm run db:migrate
npm run db:migrate:status
```
Expected: both migrations re-apply; `Pending: 0`.

- [ ] **Step 5: Tear down the disposable database**

Run:
```bash
docker compose -p lexical-ci -f docker-compose.yml --profile e2e down -v
```
Expected: containers and volume removed.

- [ ] **Step 6: Append the result and commit**

Add to the evidence record:

```markdown
## Migrations

- Command: `npm run db:migrate`, `npm run db:migrate:down -- 16`, then `npm run db:migrate`.
- Result: <apply result>; <revert result>; <re-apply result>; `Pending: 0`.
```

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: record tree migration round-trip"
```

---

### Task 3: Confirm the client find bounds

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: `packages/react/src/find/findMatches.test.ts`
- Test: `packages/react/src/find/FindReplace.test.tsx`

**Interfaces:**
- Consumes: nothing from earlier tasks (runs on the same checkout).
- Produces: a `Find bounds` evidence section with the test result and the two constants.

- [ ] **Step 1: Confirm the constants are the reviewed values**

Run:
```bash
grep -nE "FIND_MAX_SCAN_BYTES = 2 \\* 1024 \\* 1024|FIND_MAX_MATCHES = 2_000" \
  packages/react/src/find/findMatches.ts
```
Expected: both lines match (`2 * 1024 * 1024` and `2_000`). Any different value is a finding, not a pass.

- [ ] **Step 2: Run the focused find suite**

Run:
```bash
npm test -w flowdoc -- src/find
```
Expected: all find tests pass, `0 failed`; the run exercises the 2 MiB scan cap and the 2,000-match cap.

- [ ] **Step 3: Append the result and commit**

Add:

```markdown
## Find bounds

- Constants: <grep output>.
- Command: `npm test -w flowdoc -- src/find`.
- Result: <files/tests passed, 0 failed>.
```

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: record tree find-bound verification"
```

---

### Task 4: Run the canonical CI gate and release security checks

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: `mise run ci` (typecheck, build, empty-DB migrations, workspace tests, built-server smoke, idempotency)
- Test: `scripts/tree-security-release-checks.mjs`

**Interfaces:**
- Consumes: nothing from earlier tasks; uses its own disposable database on port 5435 and smoke ports 3199/1340.
- Produces: a `Canonical CI` evidence section with both exit codes and the test totals.

- [ ] **Step 1: Ensure the CI ports are free**

Run:
```bash
lsof -nP -iTCP:5435 -iTCP:3199 -iTCP:1340 -sTCP:LISTEN
```
Expected: no output. If a process holds one, stop it before continuing; the plan's Task 2 database must also be down.

- [ ] **Step 2: Run the canonical gate**

Run:
```bash
mise run ci
```
Expected: exit 0. The task installs from the lockfile, checks docs, validates templates, typechecks, builds, packs the React workspace, then runs the empty-database migration check, the full workspace suite, the built-server FlowDoc smoke, and migration idempotency. Record the final test totals and `Pending: 0`.

- [ ] **Step 3: Run the release security checks**

Run:
```bash
node scripts/tree-security-release-checks.mjs
```
Expected: exit 0; manifests unchanged, audits clean, dependencies allowlisted (or the documented scoped exceptions), and required third-party notices present.

- [ ] **Step 4: Append the result and commit**

Add:

```markdown
## Canonical CI

- `mise run ci`: <exit code>; <suite totals>; migration idempotency <result>.
- `node scripts/tree-security-release-checks.mjs`: <exit code>; <summary line>.
```

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: record tree canonical CI and security checks"
```

---

### Task 5: Run the live tree proofs

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: `scripts/tree-authoring-e2e.mjs`
- Test: `scripts/tree-collaboration-security-e2e.mjs`
- Test: `scripts/tree-multi-instance-e2e.mjs`

**Interfaces:**
- Consumes: Docker and free ports in the ranges `43000`–`43199` and `44000`–`44199`.
- Produces: a `Live proofs` evidence section with each exit code and its key marker lines.

- [ ] **Step 1: Run the authoring proof**

Run:
```bash
node scripts/tree-authoring-e2e.mjs
```
Expected: exit 0 and markers for owner, restricted, and scoped authoring; XSS-safe labels; keyboard move parity; stale-write rejection; migration grant preview/approve; expiry/re-mint; independent erasure; two-tab 128-node stability.

- [ ] **Step 2: Run the collaboration security proof**

Run:
```bash
node scripts/tree-collaboration-security-e2e.mjs
```
Expected: exit 0 and the two-instance markers: mutation fences, legacy migration/grant fences, dropped LISTEN/Redis/Postgres recovery, stale stores, 64 KiB/256 KiB boundaries, 16 MiB resulting-state rejection, concurrent origins, remote-merge isolation, token-free logs.

- [ ] **Step 3: Run the multi-instance SSE proof**

Run:
```bash
npm run test:tree-multi
```
Expected: exit 0 and the three-instance markers: two-document SSE multiplexing, hidden-event silence/replay, instance termination/failover, missed-publish catch-up, cross-instance restore.

- [ ] **Step 4: Record any infrastructure failure verbatim**

If a proof fails during setup (for example `docker compose` cannot publish a port on this host), capture the failing command and its stderr in the record, mark that gate **not re-run**, and cite the passing merged-baseline entry in the release review. Do not mark it passed.

- [ ] **Step 5: Append the result and commit**

Add:

```markdown
## Live proofs

| Proof | Command | Result | Key markers |
| --- | --- | --- | --- |
| Authoring | `node scripts/tree-authoring-e2e.mjs` | <pass/fail/setup-failure> | <markers or error> |
| Collaboration security | `node scripts/tree-collaboration-security-e2e.mjs` | ... | ... |
| Multi-instance SSE | `npm run test:tree-multi` | ... | ... |
```

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: record live tree proof results"
```

---

### Task 6: Run the viewer read-only proof

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: `scripts/tree-local-seed.mjs`, then `scripts/tree-viewer-readonly.mjs`

**Interfaces:**
- Consumes: a running sandbox stack (`mise run dev`: web `5173`, API `3000`, collab `1234`) and the same `DATABASE_URL` that stack uses (read it from `.env`; it must have migrations `0016`/`0017`).
- Produces: a `Viewer read-only` evidence section with the seed URL and the proof markers.

- [ ] **Step 1: Start the sandbox stack if it is not already running**

Run:
```bash
mise run dev
```
Expected: web on `http://localhost:5173`, API on `3000`, collab on `1234`. If the app's stack is also running, it uses different ports and can stay up.

- [ ] **Step 2: Seed a canonical viewer URL**

Run:
```bash
DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | cut -d= -f2-)" \
  node scripts/tree-local-seed.mjs
```
Expected: prints `url:` and `viewer:` lines; copy the exported `TREE_VIEWER_URL` value.

- [ ] **Step 3: Run the proof**

Run:
```bash
TREE_VIEWER_URL='<the printed viewer URL>' node scripts/tree-viewer-readonly.mjs
```
Expected: exit 0; three bound sections mount and connect, every `.lce-content` has `contenteditable="false"`, the typed marker leaves each section's text unchanged, and the status reaches `connected`.

- [ ] **Step 4: Record a stack failure instead of a pass**

If the sandbox stack or seed cannot run here, record the exact failure and cite the canonical-seed pass in the release review. Do not mark it re-run.

- [ ] **Step 5: Append the result and commit**

Add:

```markdown
## Viewer read-only

- Seed: <url/viewer printed or failure>.
- Command: `TREE_VIEWER_URL=... node scripts/tree-viewer-readonly.mjs`.
- Result: <pass/fail/setup-failure>; <markers>.
```

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: record viewer read-only proof"
```

---

### Task 7: Close the readiness record

**Files:**
- Modify: `docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md`
- Test: the record's own checklist and a fresh read against the design

**Interfaces:**
- Consumes: every evidence section from Tasks 1–6.
- Produces: a final `Disposition` section that says whether B2.1 may start, and the explicit load/soak follow-up row.

- [ ] **Step 1: Complete the disposition**

Add:

```markdown
## Disposition

- Automated, migration, find-bound, canonical CI, and security gates: <pass/fail>.
- Live proofs: <all re-run and passed / some cited from the merged baseline with the reason>.
- Tree code changed since 0578e5c: <no / list and re-run gates>.
- B2.1 may start: <yes/no>.

## Open release follow-up

| Item | Owner | Trigger | Revert condition |
| --- | --- | --- | --- |
| Full-size Compose load/soak + container-memory growth | <owner> | Post-merge, supported host with container-memory measurement | Revert the tree merge if the gate regresses |

This item does not gate B2.1.
```

- [ ] **Step 2: Self-check the record against the design**

Re-read `docs/superpowers/specs/2026-12-09-tree-authoring-adoption-design.md` "Readiness gate (B2.0)". Confirm every numbered requirement has a section in the record, with a command and a result. Fix the record if any is missing.

- [ ] **Step 3: Commit the closed record**

```bash
git add docs/superpowers/reviews/2026-12-09-tree-adoption-readiness.md
git commit -m "docs: close tree adoption readiness"
```

- [ ] **Step 4: Request a fresh review of the record**

Hand the record and the design to a reviewer who did not run the commands. The review checks: every claim has evidence, no setup failure is called a pass, and the load item is present. Fix findings in one commit; then B2.1 may start.

---

## Self-Review

- **Spec coverage:** design B2.0 items 1–7 map to Tasks 1 (base), 2 (migrations), 3 (find), 4 (suite/security), 5–6 (live proofs), 7 (load follow-up/disposition).
- **Step scan:** each step has one command or one record edit with a checkable result.
- **Type consistency:** the evidence record path and section names are repeated identically across tasks.
- **Review Focus:** wrong baseline/DB (Tasks 1, 2), infrastructure-as-pass (Tasks 5, 6), migration reversibility (Task 2), proof markers (Tasks 5, 6), load item (Task 7).
- **Proportion:** verification only; no production code is written.
