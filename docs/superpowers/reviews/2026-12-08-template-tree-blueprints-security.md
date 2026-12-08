# Template tree blueprint release verification

**Date:** 2026-12-09
**Baseline:** `dd0bc80` (`feat/template-tree-authoring`), merged with `github/main` `c10c380` in `66d79ed`
**Status:** **LOCAL GATES PASS — merge approved; one post-merge load item**

This is repeatable verification evidence. All automated, migration, review, and live-proof gates below passed on the merged baseline. The only outstanding item is the full-size Compose load/soak with the container-memory gate, agreed to run after merge on a supported host.

## Review outcome

The whole-branch security review and the UX/accessibility review were both run against the branch. Every finding was fixed and re-reviewed; the follow-up live round then found three integration regressions, also fixed and re-proven.

| Area | Finding | Resolution |
| --- | --- | --- |
| Client integrity | Branch deleted `EditablePlugin`, so `readOnly` no longer called `editor.setEditable` | Restored, with viewer/commenter/revoked transition tests |
| Provider lifecycle | Failed shared-socket attach leaked the provider; lifecycle tests removed | Provider destroyed on failure; StrictMode/attachment coverage restored |
| Client errors | Raw server messages rendered in find-replace and authoring fallbacks | Closed actionable copy only |
| Dialog/a11y | Duplicate modal announcements; stale removal permission; stuck preview busy; post-removal focus; invalid `aria-selected` | Fixed with regression tests |
| Privacy | FlowDoc backup could restore erased comment threads | `comment` tombstones checked before staging; unit + real-Postgres regressions |
| Retention | Normal detached content could never be destroyed (internal artifacts blocked it) | Internal copies shred with content; external copies still block; holds preserved |
| Readiness | `beforeHandleMessage`, `onStateless`, `onTokenSync` missing from certification | Inventoried with behavioral probes; the fix exposed and closed a real auth bypass (clients were marked internal — now an unforgeable WeakSet identity) |
| Search | Server search ignored its declared budgets | 512 B query / 2 MiB scan / 1 MiB result / 2 s deadline enforced and tested |
| Release gate | Manifest check missed base-revision and workspace changes; `legal-pending` passed | Base-revision diff; `legal-pending` blocks; explicit `accepted-risk` with approver/date |
| Routes | Migration/template routes accepted undocumented body fields | Closed validation with 422 tests |

## Live-round regressions fixed before merge

1. **Grant approval 422.** The dialog echoed the preview pin (`manifestHash`) into the closed approve body. It now sends the exact `{id, version}`; the server recomputes the pin under the lock.
2. **Collaboration process crash.** `onChange` rejected for a claim-free server-origin change; Hocuspocus does not await the hook, so it became an unhandled rejection that killed the process. A live server now closes the room and denies; probe payloads still reject so readiness keeps certifying the hook.
3. **Viewer sync denied as a write.** A read-only connection's handshake was revalidated as `write` and the viewer closed. Read-only traffic is authorized as `read` (expiry and tree generation still enforced) and skipped by the write measurement path; writable connections still require `write`.
4. **Server-owned direct work denied.** `withLiveDocument` passed an unbranded `{skipHistory, user}` context. It now uses `internalOperationContext(actor, {skipHistory})`; the identity marker still cannot be copied or forged.
5. **Schema-scoped migration failure.** `0017`'s `LANGUAGE sql` ledger wrapper validated its body against the pinned `search_path` at creation. Converted to `plpgsql`, like the rest of the migration.

## Automated gates

| Command | Result |
| --- | --- |
| `AUTH_MODE=dev TEST_DATABASE_URL=$TEST_DATABASE_URL npm test -w @lexical-collab/server` | **PASS:** 147 files, **2,315/2,315**, zero skipped |
| `npm test -w flowdoc` | **PASS:** 35 files, **264/264** |
| `npm test -w @lexical-collab/web` | **PASS:** **182/182** |
| `npm test -w @lexical-collab/mcp` | **PASS:** **37/37** |
| `npm run typecheck` | **PASS:** all four workspaces |
| `npm run build` | **PASS:** only the existing Vite chunk-size advisory |
| `npm run docs:mcp:check` / `docs:html:check` / `templates:validate -- templates/vendor-policy/1.0.0.yaml` | **PASS** |
| `node scripts/tree-security-release-checks.mjs` | **PASS:** manifests unchanged, 0 high/critical vulnerabilities, 0 blocking licenses, 2 explicit accepted-risk, 1 license-file resolution |
| `src/tree/route-coverage.integration.test.ts` | **PASS:** every mutation/auth hook branded, capability-checked, and behaviorally probed |
| `src/migrations.test.ts` | **PASS:** fresh schema apply/reapply including `0016`/`0017`; checksum drift, advisory lock, down/up |

The release checker accepts exactly two `@img/sharp` LGPL packages as `accepted-risk` (approved by product owner 2026-12-09; legal follow-up remains open). `@sesamecare-oss/redlock` is resolved as MIT from its shipped `LICENSE.md` with a metadata warning; `THIRD_PARTY_NOTICES.md` carries the attribution. The Vite large-chunk advisory is non-blocking.

Redis rate-limit keys must be cleared before suite runs (`flowdoc:rate:v1:*`); a concurrent or repeated run inside the fixed window otherwise produces a false 429. This is test-environment state, not a production behavior.

## Migration and retention

- Fresh database applied `0001`–`0017`, then re-applied idempotently.
- Pre-cutover down migration reversed `0017` and `0016`, then re-applied to 17 applied / 0 pending.
- Retention dry run produced 0 candidates, 0 batches, and 6 receipts (one per class); no purge flag or sign-off was supplied. Automatic purge remains off by default.

## Live proofs (merged baseline)

| Command | Result |
| --- | --- |
| `node scripts/tree-authoring-e2e.mjs` | **PASS:** all nine markers — owner/restricted/scoped authoring, XSS-safe labels, keyboard move parity, stale-write rejection, exact migration grant preview/approve and recovery, expiry/re-mint, independent erasure, two-tab **128-node** stability with stable outer editor and scroll |
| `node scripts/tree-collaboration-security-e2e.mjs` | **PASS:** full two-instance suite — mutation fences, legacy migration/grant fences, dropped LISTEN/Redis/Postgres recovery, stale stores, exact 64 KiB and 256 KiB boundaries, 16 MiB resulting state, concurrent origins, remote-merge isolation, token-free logs. A post-chaos stability window absorbs the Redis restart's delayed bus flaps |
| `node scripts/tree-viewer-readonly.mjs` (canonical seed) | **PASS:** three bound sections connected, `contenteditable="false"`, typed marker left every section's text unchanged, status connected |
| `npm run test:tree-multi` | **PASS:** three instances, two-document SSE multiplexing, hidden-event silence/replay, instance termination/failover, missed-publish catch-up, cross-instance restore delivery |

## Load and abuse

- Practical three-instance load: 18/18 clients connected/synced, 424 edits, 2,350 steady-window samples (p95 6 ms / p99 8 ms), cross-instance p95 6 ms / p99 9 ms, API p95/p99 12 ms. All seven evaluated SLO gates passed.
- Server search bounds, 64 KiB replacement, 256 KiB update, and 16 MiB document limits are covered by unit and real-instance tests.
- **Not evaluated:** full-size Compose load/soak and container-memory growth. This host cannot measure container memory; agreed to run it post-merge on a supported host.

## Disposition

- All code, review, migration, automated, and live-proof gates pass on `dd0bc80`.
- Approved for merge to `main` via Pull Request with a merge commit.
- Post-merge: run the full-size Compose load/soak with the memory gate on a supported host and revert if it regresses.
