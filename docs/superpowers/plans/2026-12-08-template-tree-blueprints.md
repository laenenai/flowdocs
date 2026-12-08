# Standalone Template Tree Blueprints and Authoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship schema-3 standalone tree templates, exact per-node ACLs with independent signed tree grants, policy-driven authoring and upgrades, current-pin history/restore, accessible outline authoring, and a fail-closed non-widening migration to the default or owner-only standalone template as proven per tree.

**Architecture:** Validate a discriminated document/tree manifest union, compile selected placements once into ordinary flat Postgres nodes and retained content-document bonds, and load the exact pinned manifest to derive complete ACL maps and effective policy on every read or mutation. All structural writes share the row lock, `If-Match`, event, schema-2 audit snapshot, and post-commit refresh/re-admission paths; the web outline renders server-computed capabilities/actions rather than duplicating policy. Schema-1/2 document templates keep their existing parser and policy behavior, and schema-1 history remains owner-readable audit evidence only.

**Tech Stack:** TypeScript, Express 5, Postgres/`pg`, existing JWT/dev-token auth, Hocuspocus 4.9, Yjs/Lexical, Vitest, React 19, native browser events, SSE, and the existing Playwright/Docker proof scripts. No new package.

**Spec:** `docs/superpowers/specs/2026-12-08-template-tree-blueprints-design.md`; history baseline: `docs/superpowers/specs/2026-12-08-tree-history-time-travel-design.md`

## Global Constraints

- **Standalone only/no inheritance:** “every schema-3 tree template is a complete standalone manifest”; cloning is “a one-time authoring copy” with “no source pointer, source hash, lineage, subscription, or merge behavior.” No runtime lookup of another tree template.
- **Fully explicit ACLs with deny-on-omission:** “an omitted role receives no capabilities and an omitted capability is false.” Select exactly one complete map by placement override → section-type override → template default; never merge maps.
- **Canonical capabilities only:** schema-3 tree ACLs contain exactly `read`, `comment`, `edit`, `review`, `manage_tree`; tree `write` is a path-qualified publish error directing the author to `edit`.
- **Owner all + non-owner `manage_tree` rejected:** every default/override map explicitly grants owner `[read, comment, edit, review, manage_tree]`; publication rejects non-owner `manage_tree`. The runtime reserved-owner guard still returns all capabilities and repairs no non-owner grant.
- **Exact-version pins:** resolve exact immutable ID, SemVer, scope, and canonical manifest hash; existing pins may be `published` or `deprecated`. Never resolve `latest`, a range, a wildcard, a snapshot, or the configured default as a substitute for a pin.
- **No manual per-node ACL overrides:** no `PUT /acl`, client-supplied ACL/policy/content descriptor, legacy stored-node-ACL authority, or persistent clone/source lineage. Manifest upgrades are same-ID preview/apply operations only.
- **Built-in identities:** exactly `flowdoc/default-tree@1.0.0` for the configured-fallback `FLOWDOC_DEFAULT_TREE_TEMPLATE = {"id":"flowdoc/default-tree","version":"1.0.0"}` and exactly `flowdoc/owner-only-migration-tree@1.0.0` for non-equivalent legacy trees. Both are standalone published artifacts with compatible legacy mapping; neither is selected from the configurable creation default during migration.
- **Independent tree grants:** production tree authority comes only from a verified `treeGrants` entry matching tree ID, bucket, and current prefix; content-document `role: owner`, document ownership, another tree’s `nodeRoles`, and opaque IDs never enter the schema-3 resolver. Select exactly one grant; duplicate conflicting grants fail verification, missing grants deny, top-level legacy `nodeRoles` is pre-cutover only. Production tokens require valid `exp`/`nbf`/`iat` and a maximum 15-minute lifetime; weak credentials never fall back to dev authority.
- **History boundary:** restore changes structure, order, labels, IDs/provenance, and content bonds only under the **current** pin. “Restore never replays policy or ACLs”; it never restores section content, host state, historical template identity, or historical policy. Old schema-1 snapshots are readable but return `409 TreeRestoreProvenanceRequired` as restore targets.
- **Non-goal — host-rendered sections:** this plan does **not** implement tasks/inbox/insights/events renderers, host data fetching/proxying, host completion, or host authorization. Schema/storage may carry trusted-validator-approved host descriptors with `contentDocumentId: null`; the default registry is empty/deny-all until deployment code explicitly supplies validators. The web displays a node-local label-only unavailable body and makes no provider/host call. That work is a separate follow-up plan.
- **Fixed budgets:** `MAX_TREE_DEPTH = 16`, `MAX_TREE_SECTION_TYPES = 32`, `MAX_TREE_PLACEMENTS = 128`, `MAX_TREE_NODES = 128` including root, and `MAX_TREE_ACL_ROLES = 50`. These are constants, not deployment policy. Every resulting add/apply/restore graph is bounded.
- **Validation limits:** raw YAML and normalized manifest JSON are each ≤256 KiB; YAML aliases are disabled/depth ≤64; locales remain only `en`/`ar`; node/role/placement labels are ≤256 normalized UTF-8 bytes and instructions ≤4 KiB per locale; reject C0/C1/DEL controls. Host config is ≤16 KiB JSON/depth 8, opaque refs ≤64 base64url characters, and passes a trusted validator; no credential fields or target-derived stored labels. Rendering uses React text, never HTML interpolation. Existing host-anchor validation bounds still apply. All limits run before materialization/recursion/hashing where possible and use byte length after normalization.
- **Trusted security boundaries:** the browser and all bodies/claims/manifest data are untrusted; REST, Hocuspocus, and DB helpers independently fail closed; host renderers/configuration are trusted deployment code but host data remains outside FlowDoc authorization. Never log tokens, claims, labels, host configs/responses, secrets, raw errors/stacks, arbitrary URLs, or document contents. Audit rows may store authorized actor/template identity/hash/diff evidence; operational structured logs allow only timestamp, region, bounded route/status/latency/result/error enums. Metrics forbid document/tree/node/actor/template/plan/principal IDs, token IDs, tenant IDs, hostnames, and user labels, including hash labels.
- **Central authorization everywhere:** integrate `requireTreeContentAccess` into `requireDocumentAccess` itself; block/comment/template helpers consume that result rather than reauthorize independently. Every protected Express/Hocuspocus route is in a versioned coverage inventory, with `TreeAuthorizerCoverageIncomplete` readiness failure or default-deny for omissions. Document and selected-tree capabilities are independently required through every visible ancestor. Detached content denies, owner-only history/errors are the only unfiltered views, retained documents leave ordinary listings, and no ID/history/search/error/cache reveals hidden nodes.
- **Recipient-bound responses and browser invalidation:** protected projections use `Cache-Control: private, no-store`; no shared/CDN cache carries tree content. Role fallback is UX-only while credentials load. Visibility resets clear filtered projections/providers/resolved links but are only defense in depth behind REST and socket denial.
- **Mutation contract:** every authoring/restore/apply writer authenticates first, requires owner `manage_tree`, validates `If-Match: "tree-N"`, locks `document_trees`, re-resolves the current pin and policy, and writes node/content changes plus exactly one event/snapshot atomically. Every audit row records actor and current template identity/version/hash; this is an append-only transactional activity log, not a hash chain or non-repudiation proof. No-op commands still check policy and write nothing new.
- **Live-session invalidation:** close every authenticated room at `min(exp, admission + 15 minutes)`, verify expiry/generation on admission and updates, and reauthorize a fresh provider on reconnect. Every committed tree mutation closes all that tree’s rooms on every instance; durable event cursors reconcile every 30 seconds and after bus reconnect/gap. Cursor uncertainty closes rooms and pauses admission until caught up—no stale read-only fallback.
- **Non-widening migration:** before writing, compare old implied versus proposed exact capabilities across every node and the finite owner/four base-role/all legacy-named-role grid plus verified external actor-specific assignments. Only exact equivalence may select the broad default; all other representable trees select the owner-only artifact without residual `gained` cells. Preserve `diffHash` audit evidence; broader adoption needs explicit owner diff preview/affirmative approval. Malformed/incomplete evidence leaves `unrepresentable` trees blocked.
- **Migration fail closed:** `pending`, `running`, or `failed` trees return `503 TreeMigrationRequired` with `Retry-After: 30` after normal scope authentication on tree/history/mutation/content/SSE paths; `unrepresentable` returns `503 TreeMigrationUnrepresentable` without a retry guarantee. Only `complete` reopens traffic with the actual selected map. Backfill is resumable/idempotent and never partially publishes descriptors, pins, principal diffs, or ACLs.
- **Finite retention:** defaults/maxima are detached content 90/365 days, tree activity 365/3650, operational logs 30/90, aggregated metrics 90/365, encrypted backups 35/90, and support bundles 7/30 days. Detachment/closure starts the original clock; retained snapshots cannot extend content body lifetime or be restore targets after activity expiry. A legal hold has scope/reason/requesting authority and `reviewAfter <= now+90 days`, blocks deletion only in scope, and release resumes—not restarts—deadlines.
- **Erasure and recovery:** owner request + independently authenticated privacy/service approval is required. Tombstones contain only bounded target kind, pseudonymous lookup, timestamp/reason/request/approver IDs and receipt hash; generic direct denial, owner-only “Content erased,” `409 TreeRestoreContentErased`, hot/cache/index/export cleanup, fixed-resolution host notification, and backup tombstone-ledger checks are mandatory. Keep tombstones until last referencing backup expiry +30 days; no erased body/identity is fabricated or revived.
- **Storage-enforced activity:** runtime DB role has `SELECT`/`INSERT` only on snapshots/events/tombstones/corrections/receipts; direct `UPDATE`/`DELETE`/`TRUNCATE`/DDL fails. Only a separate retention role’s SECURITY DEFINER bounded, expected-state functions destruct/redact with an atomic receipt. No hash-chain/non-repudiation claim; backup restore replays current retention/ledger checks before opening content.
- **Opaque host refs and untrusted text:** user-authored inline anchors accept only host-issued opaque 1–64 base64url refs with at least 128 bits generated by the host, never `tree:`/node paths/ancestry, target-derived stored labels, URL/route/host/IP/redirect forms. Resolution uses fixed trusted host definitions and allowlisted HTTPS origins (loopback HTTP only in dev), with generic “Linked section”/“Unavailable link” before authorization and on failure. Resolved target metadata clears on provider teardown, expiry, and each tree generation; React renders text only, never raw markup.
- **Recipient-minimal delivery:** non-owner tree/SSE responses contain no global versions, migration/upgrade diff IDs, raw event cursors, hidden counts or per-node history errors. Recompute visible projections and emit nothing for hidden-only changes; use opaque recipient-bound cursors, 250 ms coalescing, `private, no-store`, and 0–500 ms initial fan-out jitter. Clear cursor/cache state on expiry/grant change.
- **Dev containment:** dev auth binds/accepts loopback only unless exact `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true`; production refuses dev regardless. Production has no dev-token route, wrong/expired credentials never fall back to wildcard, and peer-socket checks—not forwarding headers—establish locality.
- **Abuse controls:** use existing cross-instance rate-limit state: collaborative/expensive writes 60/minute/principal/document, comments 30/minute, search 60/minute, Replace All 5/minute, dev minting 10/minute/peer with a 16 KiB body. Keys are short-lived and never metric labels. Enforce bounded inputs/results and the fixed tree/graph/claim limits before expensive work; hidden work cannot alter visible counts.
- **No new dependency/package change:** use Node’s `structuredClone`, existing crypto/canonical JSON, `pg`, Redis, React, and Playwright. `package.json` and `package-lock.json` remain untouched; CI uses `npm ci` and release blocks dependency policy/vulnerability/license violations. Do not restructure unrelated modules.

## Security & Privacy

**Threat model.** Assets are tree structure/labels, child content documents and their histories, ACLs/policy, verified tokens/claims, retained content bonds, and audit snapshots/events. Actors are owner, editor, viewer, commenter, reviewer, named-node-role holder, unauthenticated caller, host, and malicious or mistaken template author. Trust transitions are browser → REST/SSE, browser → Hocuspocus, REST/collaboration → Postgres, registry → exact pinned manifest, and visible descriptor → host renderer. Postgres and immutable verified registry rows are authoritative; snapshots are audit data, not authority. FlowDoc section grants never grant host records.

| Read or mutation | Mandatory authorization and disclosure rule |
| --- | --- |
| Create document tree | Bucket/prefix write plus exact selected/default published tree manifest; owner receives placement map, others receive no provenance map. |
| `GET /tree` | Central document scope plus the matching independent tree grant; schema-3 exact node `read` through ancestors. Omit hidden subtree/IDs/policy/config/counts; non-owner gets capabilities only, owner also gets action hints. |
| Section REST content/block/comment/history/export | Existing narrowed/scoped document authorization **and** the matching independent tree grant plus current section `read`/`comment`/`edit`/`review`, then nested document policy. Document ownership/owner role never substitutes. Detached/migrating/unknown descriptors deny generically. |
| Hocuspocus | Fresh token signature, `doc`/scope/expiry/15-minute deadline and matching independent grant, current visible owning node `read`; no `edit` forces `readOnly`; every tree mutation invalidates all tree rooms fleet-wide and reconnect reauthorizes. |
| Add/rename/move/remove/apply | Document scope plus independent owner tree grant/reserved `manage_tree`, current `If-Match`, then operation-specific pinned policy under row lock. Unknown IDs become `404 TreeNotFound` only after this check; non-owners always get `403 TreeForbidden`. |
| History/version/restore | Independent owner tree grant only. History is unfiltered audit data and never reaches non-owner SSE/search/list responses. Restore additionally validates current provenance/policy and exact content bonds. |
| SSE | Container `read` plus matching independent tree grant; owner detailed activity or recipient-only changed-projection `tree.invalidated` with opaque cursors. Non-owner payloads have no versions/IDs/raw sequences; hidden-only activity emits nothing. Expiry/grant changes discard cursor/cache state. |
| Host outline/body | Node `read` may reveal validated non-secret descriptor metadata; no host call is made in this plan. Hidden nodes cause no renderer, backend request, or placeholder. |

Security-negative tests live with each owner: publication rejection in Task 1; clone/default substitution in Task 2; ACL/owner roles in Task 4; claim/REST IDOR in Task 5; expiry/revocation in Task 6; forged policy and rate-limit cases in Tasks 7–8; changed-template/restore escalation in Tasks 9–10; migration gates/grant review in Task 11; recipient/privacy/dev/rate containment in Task 12; retention/erasure/DB privilege boundaries in Task 13; XSS/permission UI plus forged requests in Task 14. Task 15 adds a fresh whole-branch security review as a merge gate.

## UX Acceptance

- Only `manage_tree` owners see structural controls. Every disabled state is policy-driven and exposes the exact reason token: required/root/forbidden/required-or-forbidden-descendant/child-count/invalid-promotion. Add, drag, and keyboard targets use normalized `addChildren`; only `addOptions` creates new nodes.
- Rename supports Enter/Escape; drag has Move up/down, Indent, Outdent, and parent-picker keyboard equivalents. Controls have accessible names and visible focus; apply/remove/conflict announcements use a live region. Remove uses a focus-trapped confirmation dialog with exact subtree descendant or direct-child promotion count, content-retention copy (configured window, default 90 days), Escape/cancel, and focus return/next-row selection. Recovery is explicit within retention: restore structure from history to reattach retained content, but expired/erased content shows an unavailable explanation and cannot be restored. This is never presented as content undo.
- TreePage has actionable loading, empty, denied, offline/error, `TreeVersionConflict`, `TreeMigrationRequired`, and `TreeMigrationUnrepresentable` states. Conflict refreshes before retry; retryable migration copy says 30 seconds, unrepresentable copy requests reviewed repair without retry promises, and neither suggests a legacy ACL fallback. `manage_tree`/capabilities—not document role or a UX role fallback—controls structure/history. Restricted and non-owner views remain readable only when their independent grant permits them.
- Owner-only migration shows a clear non-public state. Grant review names the exact target and all gained/lost role capability cells to that owner only, requires visible affirmative confirmation, handles drift as a fresh-preview error, and never presents approval as undoable via old ACL replay; history restore remains current-pin only.
- The 128-node outline and editors are bounded; SSE refetch preserves selection and scroll where IDs survive, reuses stable editor keys/tokens, unmounts vanished/detached editors, and never blindly applies unfiltered event payloads. Browser proof includes a large tree and verifies no editor remount/scroll jump.

## Review Focus

1. **A grant silently widens access** through whole-map override merging, capability implication, clone metadata, an upgrade, or restore: expected result is exact deny-on-omission with no privilege escalation. Tasks 1, 2, 4, 9, and 10 test default/type/placement maps, clone independence, current ACL derivation, and reviewed upgrade ACL diffs.
2. **An ID, token, or hidden-node error bypasses document/node authorization**: expected result is base + ancestor capability on tree, REST, SSE, and Hocuspocus, strict bounded claims, and no hidden IDs/labels/configs in responses or logs. Task 5 tests independent-grant/scope/document-narrowed IDOR, document-owner no-substitution, detached content, foreign roles, route omissions and every negative boundary; Task 6 pins hard expiry/fleet-wide reconnect; Task 4 pins hidden-subtree omission; Task 12 pins version/cursor/timing/cache minimization and log redaction.
3. **An authoring action or owner-lockout defect bypasses policy**: expected result is reserved-owner administration without structural bypass, rejection of non-owner `manage_tree`, and distinct server errors for add/rename/move/remove. Tasks 1, 4, 7, and 8 test malformed owner maps, every denied action, stale/no-op behavior, transaction rollback, rate limiting, and forged requests.
4. **Restore under a changed template revives old policy or an incompatible content bond**: expected result is current-pin structure/labels only, or an atomic explicit conflict. Tasks 9 and 10 test missing provenance/type/placement, current-pin unavailability, required/removal/count rules, every descriptor/hash mismatch, retained content, and no historical ACL replay. Task 13 adds expired activity, erased content, tombstone-led backup recovery, and actual-role update/delete/truncate rejection.
5. **Legacy migration silently widens access or strands users in mixed ACL modes**: expected result is stable IDs/content, default only on exact principal-grid equivalence, otherwise indefinite owner-only access until affirmative diff review, and `503`/unrepresentable cutover rather than partial authority. The migration task tests gained/lost cells, no-content-owner shortcut, grant-review drift, all states, out-of-scope 404s, repeated/interrupted runs, fleet-wide connection closure, and old-history compatibility.

---

## File Structure

### Created server modules and migrations

- `migrations/0016_template_tree_blueprints.sql` / `.down.sql`: additive pins, migration state, nullable content pointers/descriptors/provenance, retained `document_tree_content` markers, uniqueness/check constraints, indexes, and expanded snapshot-source vocabulary. The down migration is for pre-cutover rollback/test fixtures, not a live-acl downgrade.
- `migrations/0017_tree_lifecycle_security.sql` / `.down.sql`: finite deadlines, legal holds, pseudonymous tombstones, corrections/receipts, reverse-reference helpers, and actual-role privileges/triggers/controlled administrative functions.
- `packages/server/src/observability.ts`: one allowlisted structured-log sanitizer, bounded generic errors, redaction tests, and safe support/analytics output.
- `packages/server/src/distributed-rate-limit.ts`: short-lived HMAC principal/document rate keys over existing Redis state with static result enums.
- `packages/server/src/input-budgets.ts`: early normalized-byte, body/result, pagination, response, work-budget, and cancellation limits.
- `packages/server/src/tree/recipient-events.ts`: owner/non-owner projection minimization, visible-change suppression, opaque expiring subscription cursors, and 250 ms coalescing.
- `packages/server/src/tree/lifecycle.ts`: finite schedule parsing, reverse-reference GC/dry-run bounded batches, legal-hold/deadline evaluation, and receipt orchestration.
- `packages/server/src/tree/privacy.ts`, `privacy-routes.ts`, `activity-store.ts`: two-authority erasure, pseudonymous tombstones, actual-role storage enforcement, backup ledger readiness, and controlled correction/redaction/receipt paths.
- `packages/server/src/templates/tree-manifest.ts`: schema-3 types, fixed limits, strict parser/graph/policy/ACL/content validation; no document-template normalization.
- `packages/server/src/templates/default-tree.ts`: complete default and owner-only migration manifests, strict default-config parser, built-in publication/readiness verification.
- `packages/server/src/templates/clone.ts`: deep, reparsed standalone clone constructor with new ID/SemVer and no lineage fields.
- `packages/server/src/templates/tree-loader.ts`: exact visible/pinned loader, canonical hash verification, published-versus-deprecated rules, schema-3 assertion.
- `packages/server/src/templates/tree-compile.ts`: include/exclude normalization and deterministic pure placement-to-flat-node compilation with allocated IDs and resolved nested-content bonds.
- `packages/server/src/templates/exact-acl.ts`: complete ACL-map selection and literal capability resolution; no implication expansion.
- `packages/server/src/templates/tree-policy.ts`: pure effective-policy, graph, add-option/action, and final-mutation validation shared by hints, commands, apply, and restore.
- `packages/server/src/tree/instantiate.ts`: tree-create request parsing and one-transaction container/content/node/history/version-1 instantiation.
- `packages/server/src/auth-request.ts`: base REST bearer/location/scope verification factored out of `auth.ts`, with no tree authority.
- `packages/server/src/tree/claims.ts`: strict independently signed `treeGrants` parsing/limits/lifetime and matching-grant `AccessClaims` → `TreeClaims` selection; top-level legacy node roles never enter schema 3.
- `packages/server/src/tree/content-access.ts`: attached/detached/tree-location lookup, matching grant and ancestor checks, and the central guard behind `requireDocumentAccess`.
- `packages/server/src/tree/route-coverage.ts`: versioned Express/API action inventory, readiness coverage comparison, default-deny behavior, and safe cache policy.
- `packages/server/src/tree/connection-invalidator.ts`: per-connection hard expiry/generation, local/remote all-tree room invalidation, durable 30-second reconciliation, and cursor-uncertainty admission pause.
- `packages/server/src/tree/authoring.ts`: transactional add/rename/remove implementations and response mapping.
- `packages/server/src/tree/authoring-routes.ts`: strict add/rename/delete bodies, move extension, optimistic concurrency, mutation rate bucket, and safe error responses.
- `packages/server/src/tree/template-upgrade.ts`: deterministic same-ID reconciliation, ACL/policy diffs, plan hash, and final graph planner.
- `packages/server/src/tree/upgrade.ts`: preview/apply transactions, pin change, audit event/snapshot, and Task 6 post-commit all-tree connection invalidation.
- `packages/server/src/tree/migration-policy.ts`: finite effective-principal old/new grid, equivalent-default versus owner-only target choice, canonical diff/hash, and no private-diff logging.
- `packages/server/src/tree/migration-gate.ts`: current pin/migration-state loading and authenticated retryable/unrepresentable gates on every inventoried path.
- `packages/server/src/tree/migration.ts`: resumable per-tree evidence validation, non-widening pin selection, and migration audit point.
- `packages/server/src/tree/migration-grants.ts`: owner-only target diff preview, affirmative drift-checked grant adoption, and audit/invalidation.
- `scripts/flowdoc-tree-template-clone.ts`: standalone clone-to-YAML/JSON authoring command, reusing the existing publish path.
- `scripts/migrate-tree-templates.ts`: operational cutover/retry runner with safe counts and exit status; no manifest/config/token logging.
- `scripts/tree-retention-worker.ts`: bounded dry-run/commit retention/erasure worker with safe alarms and current tombstone-ledger backup-recovery gate.

### Modified server modules

- `packages/server/src/templates/types.ts`: `DocumentTemplateManifest` union + `TreeTemplateManifest` re-export/summary type while keeping registry/canonical hash contracts.
- `packages/server/src/templates/validate.ts`: branch by schema before document/tree fields; extract shared helpers without changing schema-1/2 normalized output.
- `packages/server/src/templates/instantiate.ts`, `policy.ts`, `checks.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `lock.ts`, `access.ts`, `routes.ts`: document-only inputs become `DocumentTemplateManifest`; registry summaries branch to placement counts and `kind`.
- `packages/server/src/templates/db.ts`: exact pinned/deprecated lookup with injectable query client; document creation remains document-only.
- `packages/server/src/api.ts`: exact create-reference/default selection, schema-3 dispatch, transactional child creation dependencies, and tree-aware content-route wiring; no tree manifest reaches `buildTemplateState`.
- `packages/server/src/db.ts`, `history.ts`, `history-db.ts`: transaction-client document insertion and creation-history variants used by atomic tree instantiation; existing wrappers retain behavior.
- `packages/server/src/bucket-listing.ts`: exclude every retained internal tree-content marker from ordinary listings/key allocation.
- `packages/server/src/auth-types.ts`, `auth-jwt.ts`, `api.ts` dev-token parser: strict independent `treeGrants` + legacy-only `nodeRoles` storage, parsing, duplicate/lifetime/expiry verification; no production request-body grants. `host-anchor-node.ts` and `packages/react/src/anchors/types.ts` enforce opaque 1–64 base64url host-issued refs at the existing inline-anchor boundary.
- `packages/server/src/collab.ts`, `document-persistence.ts`: intersect independent document/tree admission, enforce hard expiry/generation on authenticate/update, close and recreate providers on re-admission.
- `packages/server/src/tree/types.ts`: nullable content ID, descriptor/provenance/pin/capability/action DTOs, new event types/payloads, while retaining the legacy implied resolver helper for pre-cutover fixtures only.
- `packages/server/src/tree/visibility.ts`, `tree-db.ts`: explicit exact/implied mode, selected template ACL loading, complete capability projection, and author-safe row mapping.
- `packages/server/src/tree/routes.ts`, `event-stream.ts`, `event-hub.ts`: shared claims/gates, owner authoring projection mounting, safe events, and no hidden policy/provenance leakage.
- `packages/server/src/tree/move.ts`: reuse graph/policy checks, same-parent versus reparent rules, normalized errors/no-op contract, and common snapshot writer.
- `packages/server/src/tree/snapshot.ts`, `version-writer.ts`, `history.ts`, `restore.ts`: schema-1 dual-read, schema-2 template/policy/content-bond audit, extended diff/summaries, and current-pin restore validation.
- `packages/server/src/tree/delete-policy.ts`: retained marker lookup replaces attachment-only deletion protection.
- `packages/server/src/env.ts`, `readiness.ts`, `index.ts`: `defaultTreeTemplate` config, both built-ins’ startup publication, custom-default + `treeAuthorizerCoverage` readiness probes, revoker/reconciliation lifecycle, and migration operation wiring.
- `packages/server/src/metrics.ts`: low-cardinality operation/outcome/migration counters only; no IDs, labels, claims, or manifest values.
- `docs/openapi.json`, `README.md`, `.env.example`: exact tree/create/authoring/upgrade/error contracts, configuration and rollout/retry commands, clone and browser-proof scripts. Package manifests and lockfile remain untouched.

### Created/modified web and proof files

- `apps/web/src/treeAuthoring/model.ts`: pure outline/action adapters, keyboard/drop target calculation, SSE selection preservation, and nullable-document token filtering.
- `apps/web/src/treeAuthoring/TreeOutline.tsx`: memoized accessible rows, add options, inline rename, drag and keyboard move controls, policy-driven reasons.
- `apps/web/src/treeAuthoring/useTreeAuthoring.ts`: versioned add/rename/move/delete mutations, conflict refresh, focus/selection state, and live announcements.
- `apps/web/src/treeAuthoring/RemoveNodeDialog.tsx`: accessible removal confirmation and content-retention/recovery copy.
- `apps/web/src/treeAuthoring/GrantReviewDialog.tsx`: owner-only migration target/gain/loss review, explicit affirmative approval, drift/focus handling, and non-public explanation.
- `apps/web/src/api.ts`: content/capability/action/schema-2 DTOs and add/rename/move/delete API functions with `If-Match`.
- `apps/web/src/tree.ts`: document-node filtering, read-only by effective `capabilities.edit`, stable token planning, and extended history types.
- `apps/web/src/pages/TreePage.tsx`, `TreeHistoryPanel.tsx`: outline integration, unavailable host body without fetch, state copy, SSE focus/scroll preservation, local `authorizationGeneration` propagation, schema-2/retention-aware preview and current-template restore copy.
- `packages/react/src/CollaborativeEditor.tsx`, `anchors/HostAnchorContext.tsx`, `HostAnchorNode.tsx`, `HostAnchorPlugin.tsx`: generation-bound resolved-ref cache/fallback and stale-create cancellation without outer-editor remount.
- `apps/web/src/styles.css`: focus, disabled/reason, drag/keyboard, dialog, live-region, and large-outline layout styles.
- `apps/web/src/treeAuthoring/model.test.ts`, `TreeOutline.test.tsx`: pure action/move/SSE tests plus `react-dom/server` component/XSS/reason/copy tests; interaction proof stays in existing Playwright so no DOM test dependency is added.
- `scripts/tree-authoring-e2e.mjs`: two-tab owner allowed/restricted/non-owner browser proofs, forged server checks, keyboard/focus/SSE/stale/migration states, 128-node scroll/remount assertions.
- `scripts/tree-mutation-revocation-e2e.mjs`: two-instance mutation, hard-expiry, dropped-wake-up, 30-second reconciliation, and paused-admission proof.
- `scripts/tree-multi-instance-e2e.mjs`: adapt fixtures to completed default/owner-only templates with independent signed grants and retain cross-instance filtered-event/history proof.
- `docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`: final whole-branch security/accessibility verification evidence and resolved findings.

---

### Task 1: Schema-3 manifest model and publish security boundary

**Files:**
- Create: `packages/server/src/templates/tree-manifest.ts`, `packages/server/src/templates/tree-manifest.test.ts`
- Modify: `packages/server/src/templates/types.ts`, `validate.ts`, `instantiate.ts`, `policy.ts`, `checks.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `lock.ts`, `access.ts`, `routes.ts`, `collab.ts`
- Modify: `packages/server/src/templates/authoring.ts`, `authoring.test.ts`, `validate.test.ts`, `routes.test.ts`, `instantiate.test.ts`, `policy.test.ts`; `packages/server/src/collab-config.test.ts`

**Interfaces:**
- Produces: `DocumentTemplateManifest = Schema1DocumentTemplateManifest | Schema2DocumentTemplateManifest`; `TemplateManifest = DocumentTemplateManifest | TreeTemplateManifest`; all block/workflow/document-policy functions consume `DocumentTemplateManifest`.
- Produces:

```typescript
export type TreeAuthoringPolicy = {
  presence: 'required' | 'optional';
  removal: 'subtree' | 'promote' | 'forbid';
  addChildren: 'any' | 'none' | string[];
  minChildren: number;
  maxChildren: number | null;
  renamable: boolean;
  movable: {reorder: boolean; reparent: boolean};
};
export type TreeContentDescriptor =
  | {kind: 'document'; template?: {id: string; version: string}}
  | {kind: 'host'; hostType: string; hostConfig: Record<string, unknown>;
     hostRoleExpectations?: {read?: string[]; edit?: string[]}};
export type TreePlacement = {
  key: string; type: string; label: LocalizedText;
  instructions?: LocalizedText; content?: TreeContentDescriptor;
  authoring?: Partial<TreeAuthoringPolicy> & {initial?: 'included' | 'omitted'};
  acl?: Record<string, TreeCapability[]>; children: TreePlacement[];
};
export type TreeSectionType = {
  label: LocalizedText; instructions?: LocalizedText;
  content: TreeContentDescriptor; authoring?: Partial<TreeAuthoringPolicy>;
  acl?: Record<string, TreeCapability[]>; hostTypes?: string[];
};
export type TreeTemplateManifest = {
  schema: 3; kind: 'tree'; id: string; version: string;
  defaultLocale: string; label: LocalizedText; instructions?: LocalizedText;
  acl: Record<string, {label: LocalizedText; capabilities: TreeCapability[]}>;
  authoring: TreeAuthoringPolicy; sectionTypes: Record<string, TreeSectionType>;
  legacyMigration?: {rootPlacement: string; sectionType: string};
  tree: {root: TreePlacement};
};
export function parseTreeTemplateManifest(input: unknown): TreeTemplateManifest;
export type TreeHostRegistry = {
  has(hostType: string): boolean;
  validateConfig(hostType: string, config: unknown): void;
};
export const DENY_ALL_TREE_HOSTS: TreeHostRegistry;
export function validateTreeHostDescriptors(
  manifest: TreeTemplateManifest,
  registry: TreeHostRegistry = DENY_ALL_TREE_HOSTS,
): void;
```

- Consumes: existing `TemplateValidationError`, `LocalizedText`, `TreeCapability`, canonical JSON/hash, and the existing document authoring/publish path.

- [ ] **Step 1: Write the failing discriminated-union and hostile-manifest tests**

Cover valid root/type/nested-document/host fixtures; schema 3 without `kind`, `kind: tree` on 1/2, and schema-3 summary required/optional **placement** counts. Table-test every mandatory omission; unknown fields/roles/capabilities/`write`; missing or incomplete owner at default/type/placement; non-owner `manage_tree`; unknown override role; duplicate placement/type IDs; missing/multiple roots; cyclic object graph; unknown placement type; unreachable type; missing optional `initial`/forbidden required `initial`; required child under optional parent; invalid removal/add/movable/min/max/root flags; impossible include selections; invalid legacy mapping; nested schema-3 content; missing host allowlist/config and disallowed host config. Prove budgets at 16/32/128/50 and rejection just above each; reject raw/normalized manifests >256 KiB, YAML aliases/depth 65, instructions >4 KiB, labels >256 normalized bytes, unknown locales, host opaque refs >64 base64url characters, and echoing a rejected value in a schema-3 error. Assert path-qualified `TemplateValidationError` and unchanged schema-1/2 parse/hash fixtures. Include template/role/type/placement labels with controls, over-256-byte text (including multibyte characters), and `<img onerror=...>` retained only as text.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/authoring.test.ts src/templates/validate.test.ts src/templates/routes.test.ts`

Expected: FAIL because schema 3 and document/tree branches do not exist; schema-1/2 baseline failures are regressions to fix, not tests to rewrite.

- [ ] **Step 3: Implement strict parsing and consumer narrowing**

Branch `parseTemplateManifest` on schema before reading blocks/tree fields. Enforce normalized-byte/body/YAML depth and alias limits in `authoring.ts` before recursive materialization; schema-3 owner/publisher error paths name fields without echoing rejected values. Parse normalized tree capabilities in fixed `TREE_CAPABILITIES` order without implication. Enforce complete root/top policy, explicit optional placement `initial`, whole-map owner rules, duplicate keys, graph reachability through static and `addChildren` edges, initial include combinations, root protections, fixed budgets, and validated document/host descriptors before ACL/policy authority is consumed. Keep trusted host validation injectable and make publication invoke it without calling a host backend. Change registry `summarize` to emit `kind: 'document' | 'tree'`, and narrow every block/workflow/document-policy consumer to `DocumentTemplateManifest`; schema-3 input to `buildTemplateState` is a compile-time exclusion plus runtime guard.

- [ ] **Step 4: Run focused and legacy tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/authoring.test.ts src/templates/validate.test.ts src/templates/routes.test.ts src/templates/instantiate.test.ts src/templates/policy.test.ts src/collab-config.test.ts`

Expected: PASS, including byte-identical schema-1/2 normalized manifests and existing document summaries.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates packages/server/src/collab.ts packages/server/src/collab-config.test.ts
git commit -m "feat(templates): validate standalone schema-3 tree manifests"
```

---

### Task 2: Built-in default, exact configuration, pinned loader, and clone-from-default

**Files:**
- Create: `packages/server/src/templates/default-tree.ts`, `default-tree.test.ts`, `clone.ts`, `clone.test.ts`, `tree-loader.ts`, `tree-loader.test.ts`, `scripts/flowdoc-tree-template-clone.ts`
- Modify: `packages/server/src/templates/db.ts`, `db.test.ts`, `packages/server/src/env.ts`, `readiness.ts`, `readiness.test.ts`, `index.ts`, `.env.example`

**Interfaces:**
- Produces:

```typescript
export const BUILT_IN_DEFAULT_TREE = {id: 'flowdoc/default-tree', version: '1.0.0'} as const;
export const OWNER_ONLY_MIGRATION_TREE = {
  id: 'flowdoc/owner-only-migration-tree', version: '1.0.0',
} as const;
export const DEFAULT_TREE_MANIFEST: TreeTemplateManifest;
export const OWNER_ONLY_MIGRATION_TREE_MANIFEST: TreeTemplateManifest;
export type TreeTemplateRef = {id: string; version: string};
export type TreeTemplatePin = TreeTemplateRef & {manifestHash: string};
export function readDefaultTreeTemplate(value: string | undefined): TreeTemplateRef;
export function cloneTreeManifest(
  source: TreeTemplateManifest,
  identity: TreeTemplateRef,
): TreeTemplateManifest;
export async function ensureBuiltInTreeTemplates(): Promise<{
  defaultTree: TemplateRecord; ownerOnlyMigrationTree: TemplateRecord;
}>;
export async function loadExactTreeTemplate(input: {
  pin: TreeTemplatePin; bucket: string; db?: Queryable;
  allowDeprecated?: boolean;
}): Promise<{record: TemplateRecord; manifest: TreeTemplateManifest}>;
```

- Produces: `env.defaultTreeTemplate: TreeTemplateRef`; readiness check name `defaultTreeTemplate`; CLI `./node_modules/.bin/tsx scripts/flowdoc-tree-template-clone.ts --id acme/project-brief --version 1.0.0 --output <path>` creates a standalone draft for the existing publish command.
- Consumes: Task 1 parser/validator and existing `publishTemplate`, canonical `templateManifestHash`, registry visibility rules.

- [ ] **Step 1: Write the failing default, loader, and independence tests**

Assert the default’s full five-role map and the owner-only migration artifact’s exactly-one reserved-owner ACL (no other role), both with optional document type/add-any/rename/move/subtree baseline, required immovable/undeletable root, matching `legacyMigration: {rootPlacement: 'root', sectionType: 'document'}`, and successful independent self-parse/hash. Config tests accept only exact two-key JSON; reject malformed/extra/missing/blank/range/`latest`/wildcard values; unset returns `1.0.0`; an invalid configured, missing, deprecated, wrong-kind, or wrong-hash default fails readiness with no fallback. Loader tests accept exact published/deprecated existing pins as requested and reject hash/scope/kind drift. Clone tests mutate a clone and sibling/default and prove deep independence, deterministic self-hash, new identity, and rejection of `source`, `sourceHash`, `lineage`, or `extends` fields by Task 1 unknown-field validation. Publishing a newer default changes neither clones nor existing pins.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/default-tree.test.ts src/templates/clone.test.ts src/templates/tree-loader.test.ts src/templates/db.test.ts src/readiness.test.ts`

Expected: FAIL because the built-in, clone, exact loader, and readiness check are absent.

- [ ] **Step 3: Implement built-in selection and standalone cloning**

Define both complete normalized built-ins without runtime policy defaults. Publish them idempotently as distinct deployment-scoped artifacts after migrations and before accepting creation/migration traffic; readiness verifies the owner-only artifact exists with its own hash even when creation uses a custom default. Validate a configured custom creation default separately as an exact `published` standalone schema-3 row and canonical hash. Extend registry load with an injectable client and optional deprecated acceptance, always verifying ID/version/scope/hash. Implement clone with `structuredClone` followed by `parseTreeTemplateManifest`, with no source metadata; the CLI emits parsed manifest data and delegates publication to the existing immutable publisher.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/templates/default-tree.test.ts src/templates/clone.test.ts src/templates/tree-loader.test.ts src/templates/db.test.ts src/readiness.test.ts src/templates/tree-manifest.test.ts`

Expected: PASS; no readiness or loader test performs a latest/default substitution.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/default-tree.ts packages/server/src/templates/default-tree.test.ts \
  packages/server/src/templates/clone.ts packages/server/src/templates/clone.test.ts \
  packages/server/src/templates/tree-loader.ts packages/server/src/templates/tree-loader.test.ts \
  packages/server/src/templates/db.ts packages/server/src/templates/db.test.ts \
  packages/server/src/env.ts packages/server/src/readiness.ts packages/server/src/readiness.test.ts \
  packages/server/src/index.ts scripts/flowdoc-tree-template-clone.ts .env.example
git commit -m "feat(templates): add default tree template and standalone cloning"
```

---

### Task 3: Additive storage, compiler, and transactional instantiation

**Files:**
- Create: `migrations/0016_template_tree_blueprints.sql`, `.down.sql`; `packages/server/src/templates/tree-compile.ts`, `tree-compile.test.ts`; `packages/server/src/tree/instantiate.ts`, `instantiate.test.ts`, `instantiate.integration.test.ts`
- Modify: `packages/server/src/tree/types.ts`, `tree-db.ts`, `test-fixtures.ts`, `version-writer.ts`, `snapshot.ts`; `packages/server/src/api.ts`, `db.ts`, `history.ts`, `history-db.ts`, `bucket-listing.ts`; `packages/server/src/templates/create-http.test.ts`, `create.test.ts`; `packages/server/src/bucket-listing.test.ts`
- Test: `packages/server/src/tree/schema.integration.test.ts`, `packages/server/src/migrations.test.ts`

**Interfaces:**
- Produces DB columns `document_trees(template_id, template_version, template_manifest_hash, migration_state)` and `document_nodes(content jsonb, placement_key, section_type_key)`; `content_document_id` is nullable; `document_tree_content(content_document_id, tree_document_id, created_at)` survives detachment. `migration_state` is null only for pre-cutover legacy, otherwise `pending | running | complete | failed | unrepresentable` (the final state is exercised in Task 11).
- Produces:

```typescript
export type TreeContentBond =
  | {kind: 'document'; template: TreeTemplatePin | null}
  | {kind: 'host'; hostType: string; hostConfig: Record<string, unknown>;
     hostRoleExpectations?: {read?: string[]; edit?: string[]}};
export type CompiledTreeNode = {
  id: string; parentId: string | null; position: number; kind: 'section';
  label: string; contentDocumentId: string | null; content: TreeContentBond;
  placementKey: string | null; sectionTypeKey: string;
};
export function compileTreeTemplate(input: {
  manifest: TreeTemplateManifest;
  includePlacements?: string[]; excludePlacements?: string[];
  locale?: string; nestedTemplates: ReadonlyMap<string, TreeTemplatePin>;
  createId(kind: 'node' | 'document'): string;
}): {rootId: string; nodes: CompiledTreeNode[]; placementMap: Record<string, string>};
export async function instantiateTree(input: {
  id: string; bucket: string; key: string; title: string;
  owner: Actor; actor: Actor; template: TemplateRecord;
  includePlacements?: string[]; excludePlacements?: string[]; locale?: string;
  hostRegistry?: TreeHostRegistry; // defaults to DENY_ALL_TREE_HOSTS
  bus: TreeEventBus;
}): Promise<{document: DocumentSummary; treeVersion: 1; rootId: string;
  template: TreeTemplatePin; placementMap: Record<string, string>}>;
```

- Create bodies produce `TreeTemplateVersionRequired` for an ID without exact version, and `TreeTemplateReferenceInvalid` for version without ID, range/`latest`, wrong kind, unknown fields, or tree-only lists on document templates.

- [ ] **Step 1: Write failing compiler, schema, and transaction tests**

Compile a mixed required/optional subtree and assert root-first order, contiguous manifest-array positions, random collision-checked node/document IDs independent of placement keys, placement map, localized labels, nested `{id,version,manifestHash}` or intentional `null`, host null ID, omitted descendants, and deterministic output with seeded ID allocation. Selection tests cover required/unknown/duplicate-both-list errors and idempotent include/exclude. Integration tests assert all columns/indexes/FKs/source values; document↔ID and host↔null invariants; unique live content and optional placement; exact create-reference errors; configured/default selection affecting only later creates; one content document per included document node owned by tree owner with `.flowdoc-tree/<tree>/<node>` key, initial localized label as content title, actual caller as history actor, nested seed, hidden bucket listing, complete v1 pin/provenance; and `tree.instantiated` + `source: instantiate` snapshot at version 1 (storage-compatible schema 1 until Task 9 upgrades all new templated snapshots to schema 2). Inject each store/history/event/snapshot failure and assert zero container/docs/nodes/keys/history/audit rows.

- [ ] **Step 2: Run tests and migration to verify they fail**

Run: `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate && TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-compile.test.ts src/tree/instantiate.test.ts src/tree/instantiate.integration.test.ts src/tree/schema.integration.test.ts src/templates/create-http.test.ts`

Expected: migration/test FAIL because `0016`, compiler, and tree creation do not exist.

- [ ] **Step 3: Implement additive schema and one-transaction creation**

Write forward/down migrations without modifying prior migrations or dropping legacy ACL/history data. Factor DB insert/history helpers into client-accepting variants, keeping existing wrappers transactional. Normalize selections before any write; resolve all nested document refs exactly in bucket scope and reject schema 3; revalidate host descriptors; then allocate/create the tree container and each included content document, reserved key, content history, retained marker, flat nodes, pin, event, and initial snapshot in one client transaction. Compile root-first and publish only after commit. Branch API creation before `buildTemplateState`; preserve ordinary no-kind/no-template creation and schema-1/2 compilation/normalization, but enforce exact explicit pins for **every** named template as the design requires. Only the configured default tree path may select its exact ID/version without request fields.

- [ ] **Step 4: Run compiler, migration, creation, and rollback tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-compile.test.ts src/tree/instantiate.test.ts src/tree/instantiate.integration.test.ts src/tree/schema.integration.test.ts src/templates/create-http.test.ts src/templates/create.test.ts src/bucket-listing.test.ts src/migrations.test.ts`

Expected: PASS; induced failures leave no orphan rows and previous document-template behavior remains green.

- [ ] **Step 5: Commit**

```bash
git add migrations/0016_template_tree_blueprints.sql migrations/0016_template_tree_blueprints.down.sql \
  packages/server/src/templates/tree-compile.ts packages/server/src/templates/tree-compile.test.ts \
  packages/server/src/tree/instantiate.ts packages/server/src/tree/instantiate.test.ts \
  packages/server/src/tree/instantiate.integration.test.ts packages/server/src/tree/types.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/test-fixtures.ts \
  packages/server/src/tree/version-writer.ts packages/server/src/tree/snapshot.ts \
  packages/server/src/tree/schema.integration.test.ts packages/server/src/api.ts \
  packages/server/src/db.ts packages/server/src/history.ts packages/server/src/history-db.ts \
  packages/server/src/bucket-listing.ts packages/server/src/bucket-listing.test.ts \
  packages/server/src/templates/create-http.test.ts packages/server/src/templates/create.test.ts \
  packages/server/src/migrations.test.ts
git commit -m "feat(tree): compile template blueprints into transactional trees"
```

---

### Task 4: Exact ACL resolver and filtered tree projection

**Files:**
- Create: `packages/server/src/templates/exact-acl.ts`, `exact-acl.test.ts`
- Modify: `packages/server/src/tree/types.ts`, `visibility.ts`, `visibility.test.ts`, `tree-db.ts`, `tree-db.integration.test.ts`, `routes.ts`, `routes.test.ts`, `event-hub.ts`, `event-hub.test.ts`

**Interfaces:**
- Produces:

```typescript
export function selectExactNodeAcl(
  manifest: TreeTemplateManifest,
  node: {sectionTypeKey: string; placementKey: string | null},
): NodeAcl;
export function resolveExactTemplateNodeCapabilities(input: {
  claims: TreeClaims; nodeId: string; nodeAcl: NodeAcl;
  parentCapabilities: ReadonlySet<TreeCapability>;
}): Set<TreeCapability>;
export type TreeAclMode = 'legacy-implied' | 'template-exact';
// filterTree now requires capabilityMode and returns capability/provenance fields.
export function filterTree(input: {
  documentId: string; treeVersion: number; rows: readonly TreeNodeRow[];
  claims: TreeClaims; capabilityMode: TreeAclMode;
}): TreeSnapshot;
```

- `loadFilteredTree` loads the exact current template and replaces storage ACL input with `selectExactNodeAcl` before projection; a missing/wrong-hash pin fails `409 TreeTemplateUnavailable`. Pre-cutover fixtures explicitly use `legacy-implied`; no caller infers mode from request data or snapshot schema.

- [ ] **Step 1: Write the failing deny/projection property tests**

Property-test combinations of base/named node roles and all three ACL levels: a placement override replaces the entire type/default map, omitted type/placement selects the next map, omitted role/capability denies, and parent intersection never widens. Pin exact `[edit]` → only edit/no outline, `[read,edit]` → no comment, `[comment]`/`[review]` alone → no read, and owner → all; parallel legacy fixtures retain edit/comment/review implications. Verify owner-only rows never depend on stored ACL corruption, non-owner manage-tree publication remains impossible, unknown verified roles are inert, hidden subtrees/positions/provenance/config/policy never leak, visible positions reindex, and every recursive caller uses one mode.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/exact-acl.test.ts src/tree/visibility.test.ts src/tree/routes.test.ts src/tree/event-hub.test.ts`

Expected: FAIL because exact selection/mode and enriched visible rows are absent.

- [ ] **Step 3: Implement complete-map selection and explicit projection mode**

Use own-property lookups for roles. Exact mode unions only literal grants from base + verified `nodeRoles`, applies parent intersection, and never calls `expandCapabilities`; reserved owner returns all. `filterTree` requires a mode and propagates it recursively. `tree-db` derives selected maps and per-node canonical boolean capabilities from the current pin; storage `document_nodes.acl` becomes inert post-migration. Return content/provenance only for visible nodes and only the fields allowed by the owner/non-owner projection contract.

- [ ] **Step 4: Run paired and integration tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/exact-acl.test.ts src/tree/visibility.test.ts src/tree/tree-db.integration.test.ts src/tree/routes.test.ts src/tree/event-hub.test.ts`

Expected: PASS, including parent-bounded exact ACLs and unchanged pre-cutover implied fixtures.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/exact-acl.ts packages/server/src/templates/exact-acl.test.ts \
  packages/server/src/tree/types.ts packages/server/src/tree/visibility.ts \
  packages/server/src/tree/visibility.test.ts packages/server/src/tree/tree-db.ts \
  packages/server/src/tree/tree-db.integration.test.ts packages/server/src/tree/routes.ts \
  packages/server/src/tree/routes.test.ts packages/server/src/tree/event-hub.ts \
  packages/server/src/tree/event-hub.test.ts
git commit -m "feat(tree): enforce exact template ACL projection"
```

---

### Task 5: Independent `treeGrants`, centralized REST authorization, and coverage gate

**Files:**
- Create: `packages/server/src/auth-request.ts`, `packages/server/src/tree/claims.ts`, `claims.test.ts`, `content-access.ts`, `content-access.test.ts`, `content-access.integration.test.ts`, `route-coverage.ts`, `route-coverage.test.ts`, `route-coverage.integration.test.ts`
- Modify: `packages/server/src/auth-types.ts`, `auth-jwt.ts`, `auth.ts`, `auth.test.ts`, `packages/server/src/api.ts` dev-token parser and content routes, `packages/server/src/templates/access.ts`, `routes.ts`, `packages/server/src/flowdoc-routes.ts`, `packages/server/src/tree/routes.ts`, `event-stream.ts`, `event-hub.ts`, `packages/server/src/readiness.ts`, `index.ts`, `packages/server/src/host-anchor-node.ts`, `host-anchor-node.test.ts`; `packages/react/src/anchors/types.ts`, `HostAnchorNode.test.tsx`

**Interfaces:**
- Produces:

```typescript
export type SignedTreeGrant = {
  treeId: string; bucket: string; prefix: string; role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
};
export const TREE_GRANT_CLAIM_LIMITS = {
  grants: 8, grantsBytes: 64 * 1024,
  nodes: 64, rolesPerNode: 32, nodeIdLength: 200, nodeRolesBytes: 16 * 1024,
} as const;
export function parseTreeGrants(value: unknown): SignedTreeGrant[] | undefined;
export function parseNodeRoleGrants(value: unknown): Record<string, string[]> | undefined;
export function toTreeClaims(
  claims: AccessClaims,
  tree: {id: string; bucket: string; key: string},
): TreeClaims | null; // exactly one matching independent grant, or deny
export async function authorizeCurrentTreeContent(input: {
  claims: AccessClaims; documentId: string;
  location: {id: string; bucket: string; key: string}; capability: Capability;
}): Promise<null | {
  treeId: string; treeClaims: TreeClaims;
  capabilities: ReadonlySet<TreeCapability>; eventSeq: number;
}>;
export async function requireTreeContentAccess(
  req: Request, documentId: string, capability: Capability,
): Promise<AccessClaims>;
export type TreeRouteCoverageEntry = {
  method: string; path: string; documentIdFrom: 'id' | 'body' | 'room';
  capability: Capability | 'public' | 'collection' | 'tree-control';
};
export function assertTreeAuthorizerCoverage(
  actual: readonly TreeRouteCoverageEntry[],
): void; // TreeAuthorizerCoverageIncomplete on any omission/mismatch
```

- `AccessClaims.treeGrants?: SignedTreeGrant[]` is production tree authority; optional top-level `nodeRoles` is accepted only for pre-cutover legacy fixtures. Content mapping remains independent document `read→read`, `comment→comment`, `write→edit`, `review→review`, `owner→manage_tree`, followed by existing nested policy. `auth-request.ts` contains base REST bearer/location/scope verification so `auth.ts` can delegate `requireDocumentAccess` to the central guard without a circular authority bypass.

- [ ] **Step 1: Write the failing grants, token-lifetime, IDOR, and route-inventory tests**

At every boundary test non-object/array/wrong types, prototype keys, UUID/tree IDs, existing bucket/prefix validation, unknown/duplicate roles, controls/bad slugs, 8/9 grants, 64/65 nodes, 32/33 roles, 200/201-code-unit IDs, canonical `nodeRoles` ≤/>16 KiB and `treeGrants` ≤/>64 KiB. Reject duplicate grants for one tree/bucket instead of unioning. Require valid `exp`, `nbf`/`iat` types/order and lifetime ≤15 minutes with no production-dev fallback; loopback dev minting uses the same shapes but is production-disabled. Test exact tree/bucket/current-prefix selection after a key move, foreign roles/tree IDs, missing grants with document role owner, and top-level legacy roles rejected by schema 3. Build a route matrix over every actual metadata/comment/asset/block/workflow/history/export/debug/staging/search-like route: known IDs from errors/comments/anchors/storage/stale caches never bypass; scope and document narrowing both work; detached/cross-bucket/cross-attachment access fails generically; hidden labels/counts/skip reasons never leak; caches are `private, no-store`. Start a second server with each wrapper or inventory row removed and require `TreeAuthorizerCoverageIncomplete` or total denial, not a source-string assertion. Extend server and React host-anchor tests for controls, length, `tree:`/ancestry paths, `javascript:`/`data:`/URL/redirect/IP/DNS/credential and metadata URLs, all degrading to generic inert text with no fetch; accept only host-issued 1–64 base64url refs and assert host creation obtains ≥128 bits without FlowDoc generating an address. Spy that tokens, grants, hidden data, and configs never enter logs/metrics.

- [ ] **Step 2: Run tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/claims.test.ts src/tree/content-access.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.test.ts src/tree/route-coverage.integration.test.ts src/auth.test.ts`

Expected: FAIL because independent grants, centralized authorization, lifetime bounds, and inventory enforcement are absent.

- [ ] **Step 3: Implement strict grants and a single guarded REST entry point**

Parse claims with own-property iteration/null-prototype-safe output and canonical size/lifetime limits. Move only base REST verification into `auth-request.ts`; make `requireDocumentAccess` delegate to `requireTreeContentAccess`, which loads current attachment/tree location/migration/pin, verifies the independent grant and ancestor capabilities, then runs existing nested policy. Helpers consume its result and content-narrowed tokens skip only the redundant container base-scope lookup, never the tree grant. Enumerate every actual route with its required action and compare at readiness; unlisted protected paths default deny and development-only paths are wrapped or production-disabled. Use generic denials and recipient-bound `Vary: Authorization` + `private, no-store`, retaining safe ETag only as a validator, not a shared cache. Tighten both server and React host-anchor payload validators to opaque base64url refs; no ref becomes a URL/filename/route, and no target-derived stored label becomes authorization or fallback content.

- [ ] **Step 4: Run inventory, direct REST, and legacy-policy tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/claims.test.ts src/tree/content-access.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.test.ts src/tree/route-coverage.integration.test.ts src/auth.test.ts src/templates/access.test.ts src/flowdoc-routes.test.ts src/tree/event-stream.test.ts src/host-anchor-node.test.ts`

Expected: PASS for every inventory row; document ownership, owner role, foreign grants, missing routes, stale caches, or URL-like host refs cannot bypass exact node admission. Also run `npm test -w flowdoc -- src/anchors/HostAnchorNode.test.tsx`; expect opaque-ref accept/reject fixtures and generic fallback PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-request.ts packages/server/src/auth-types.ts \
  packages/server/src/auth-jwt.ts packages/server/src/auth.ts packages/server/src/auth.test.ts \
  packages/server/src/api.ts packages/server/src/templates/access.ts \
  packages/server/src/templates/access.test.ts packages/server/src/templates/routes.ts \
  packages/server/src/flowdoc-routes.ts packages/server/src/flowdoc-routes.test.ts \
  packages/server/src/readiness.ts packages/server/src/index.ts \
  packages/server/src/tree/claims.ts packages/server/src/tree/claims.test.ts \
  packages/server/src/tree/content-access.ts packages/server/src/tree/content-access.test.ts \
  packages/server/src/tree/content-access.integration.test.ts \
  packages/server/src/tree/route-coverage.ts packages/server/src/tree/route-coverage.test.ts \
  packages/server/src/tree/route-coverage.integration.test.ts \
  packages/server/src/tree/routes.ts packages/server/src/tree/event-stream.ts \
  packages/server/src/tree/event-stream.test.ts packages/server/src/tree/event-hub.ts \
  packages/server/src/host-anchor-node.ts packages/server/src/host-anchor-node.test.ts \
  packages/react/src/anchors/types.ts packages/react/src/anchors/HostAnchorNode.test.tsx
git commit -m "feat(auth): require independent tree grants on all content routes"
```

---

### Task 6: Hard session expiry and fleet-wide mutation invalidation

**Files:**
- Create: `packages/server/src/tree/connection-invalidator.ts`, `connection-invalidator.test.ts`, `connection-invalidator.integration.test.ts`, `scripts/tree-mutation-revocation-e2e.mjs`
- Modify: `packages/server/src/collab.ts`, `collab-config.test.ts`, `auth-jwt-mode.test.ts`, `document-persistence.ts`, `document-persistence.test.ts`, `tree/event-bus.ts`, `event-hub.ts`, `event-hub.test.ts`, `tree-db.ts`, `instantiate.ts`, `instantiate.integration.test.ts`, `index.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeRoomInvalidator = {
  trackAdmission(input: {
    treeId: string; documentId: string; connectionId: string;
    expiresAt: number; eventSeq: number;
  }): void;
  assertUpdateAllowed(connectionId: string, now?: number): void;
  invalidateTree(treeId: string, eventSeq: number): Promise<void>;
  reconcileNow(): Promise<void>;
  close(): void;
};
export function createTreeRoomInvalidator(deps: {
  closeConnections(documentId: string): void;
  listTreeContentDocumentIds(treeId: string): Promise<string[]>;
  loadTreeEventHead(treeId: string): Promise<number>;
  now(): number;
  reconciliationMs?: number; // production default 30_000; tests use a fake clock
}): TreeRoomInvalidator;
```

- Consumes Task 5 `authorizeCurrentTreeContent` for the same selected grant, exact ancestor set and durable head during admission/reauthentication; only transport deadline/generation lifecycle is new here.
- This task adds `invalidateTree(treeId, eventSeq)` to instantiation and every later writer consumes it after commit for every real create/add/rename/move/remove/restore/apply/grant approval/migration/content-bond mutation; no-op writes produce no event/invalidation. Local and remote instances resolve all current + retained content room IDs from DB and close them; bus data is only a hint verified against the durable head.

- [ ] **Step 1: Write the failing deadline and missed-invalidation tests**

Use fake clock/connections for distinct connections sharing one token: each hard-closes at `min(exp, admission + 15 minutes)`, one disconnect does not cancel another timer, and admission/update at expiry fails with no grace. Tests cover long-timer rescheduling, current event generation on every update, refresh/new-provider reauthorization, and `contentDocumentId: null` never registering a provider. Two-instance tests mutate from either side for rename/reparent-hidden/subtree detach/restore/template/grant/migration/bond changes and require all tree rooms on both instances to close. Drop Redis notifications and induce stale/gapped cursors: affected rooms close immediately, admission pauses, and a 30-second DB reconciliation/Redis reconnect recovers; loader failures never leave a room merely read-only. Ensure stale pre-revocation updates cannot commit after the generation closes.

- [ ] **Step 2: Run unit tests and the live proof to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts src/tree/connection-invalidator.integration.test.ts src/collab-config.test.ts src/auth-jwt-mode.test.ts`

Expected: FAIL because hard deadlines and mutation generations do not exist.

Run: `node scripts/tree-mutation-revocation-e2e.mjs`

Expected: FAIL because the remote instance retains rooms after dropped wake-ups.

- [ ] **Step 3: Implement authenticated deadlines and durable reconciliation**

Track per-connection expiry/generation independently and schedule hard close on every authenticated Hocuspocus session, checking again on authenticate and update/persistence hooks. On every durable tree event sequence advance, invalidate all tree rooms locally, publish the normal wake-up, and have remote listeners verify the DB head before closing and advancing their cursor. Reconcile active trees every 30 seconds and immediately after reconnect/gap/suspected stale floor. On DB/cursor uncertainty close affected rooms and pause their admission until the exact current head is established; reconnection reruns Task 5 authorization and creates fresh providers rather than trusting old socket identity.

- [ ] **Step 4: Run deadline, regression, and two-instance tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts src/tree/connection-invalidator.integration.test.ts src/collab-config.test.ts src/auth-jwt-mode.test.ts src/document-persistence.test.ts src/tree/event-hub.test.ts`

Expected: PASS.

Run: `node scripts/tree-mutation-revocation-e2e.mjs`

Expected: PASS for every mutation class and dropped-notification recovery within 30 seconds, with clean stack teardown and no grants/tokens in logs.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/connection-invalidator.ts \
  packages/server/src/tree/connection-invalidator.test.ts \
  packages/server/src/tree/connection-invalidator.integration.test.ts \
  packages/server/src/collab.ts packages/server/src/collab-config.test.ts \
  packages/server/src/auth-jwt-mode.test.ts packages/server/src/document-persistence.ts \
  packages/server/src/document-persistence.test.ts packages/server/src/tree/event-bus.ts \
  packages/server/src/tree/event-hub.ts packages/server/src/tree/event-hub.test.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/instantiate.ts \
  packages/server/src/tree/instantiate.integration.test.ts packages/server/src/index.ts \
  scripts/tree-mutation-revocation-e2e.mjs
git commit -m "feat(tree): revoke live sessions on expiry and every mutation"
```

---

### Task 7: Effective authoring policy and graph validation

**Files:**
- Create: `packages/server/src/templates/tree-policy.ts`, `tree-policy.test.ts`
- Modify: `packages/server/src/tree/types.ts`

**Interfaces:**
- Produces:

```typescript
export type TreePolicyNode = Pick<CompiledTreeNode,
  'id' | 'parentId' | 'position' | 'placementKey' | 'sectionTypeKey' | 'content'>;
export type TreeAddOption = {
  sectionTypeKey: string; placementKey: string | null; label: LocalizedText;
};
export type RemoveReason = 'root' | 'required' | 'policy-forbidden'
  | 'required-descendant' | 'forbidden-descendant' | 'child-count'
  | 'invalid-promotion' | 'not-owner';
export type TreeNodeActions = {
  addChild: boolean; rename: boolean; reorder: boolean; reparent: boolean;
  remove: boolean; removeReason: RemoveReason | null;
};
export type TreeMutationCommand =
  | {type: 'add'; parentId: string; sectionTypeKey: string;
     placementKey: string | null; position: number; label?: string}
  | {type: 'rename'; nodeId: string; label: string}
  | {type: 'move'; nodeId: string; parentId: string; position: number}
  | {type: 'remove'; nodeId: string}
  | {type: 'restore'; nodes: readonly TreePolicyNode[]};
export type ResolvedTreeAuthoringPolicy = TreeAuthoringPolicy;
export type TreeAuthoringHint = Omit<TreeAuthoringPolicy, 'addChildren'> & {
  addChildren: {mode: 'any' | 'types' | 'none'; sectionTypeKeys: string[]};
  addOptions: TreeAddOption[]; actions: TreeNodeActions;
};
export function resolveTreeAuthoring(
  manifest: TreeTemplateManifest, node: TreePolicyNode,
): ResolvedTreeAuthoringPolicy;
export function getTreeAuthoringHint(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[], nodeId: string,
): TreeAuthoringHint;
export function getTreeAddOptions(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[], parentId: string,
): TreeAddOption[];
export function describeTreeNodeActions(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[], nodeId: string,
): TreeNodeActions;
export function validateTreeMutation(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[],
  command: TreeMutationCommand,
): {removal?: 'subtree' | 'promote'; normalizedPosition?: number};
export function assertValidTreeGraph(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[],
): void;
```

- `TreeMutationCommand` covers add-type/add-placement/rename/move/remove/final-restore; policy errors carry an owner-safe code/path/reason, never ACL maps or labels. Root protections are enforced independently of manifest values.

- [ ] **Step 1: Write the failing policy-matrix tests**

Table-test field precedence, add `any`/IDs/`none`, optional/required/static eligibility, omitted optional placement uniqueness, static existing-node reparent without add options, rename/move combinations, no-op still policy checked, root invariants, required presence, min/max and global depth/node bounds. Removal tests cover subtree descendants protected as required/forbidden, promote order/content preservation and parent/depth/count checks, and exact closed `removeReason` tokens. Final-graph tests cover static/type provenance, non-blueprint parent admission, required exactly once, optional uniqueness, cycles/required forbid, and legal existing children under `addChildren: none`. Add malformed labels/positions and adversarial forged-policy input tests proving caller fields cannot select policy.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-policy.test.ts`

Expected: FAIL because the policy resolver/planner does not exist.

- [ ] **Step 3: Implement pure policy and graph checks**

Apply template baseline → type fields → placement fields, then immutable root rules. Keep admission separate from new add options. Validate the complete resulting graph for every command, using current siblings and depth including moving/promoted subtree height. `subtree` must inspect every descendant; `promote` ignores child movable flags only for that declared consequence. Positions clamp only the high end; negative/fractional/cycle/depth errors use their specified codes. Derive owner action/remove hints from the same checks used by later server writes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-policy.test.ts src/templates/tree-manifest.test.ts`

Expected: PASS, with every allowed and denied matrix cell and remove reason covered.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/tree-policy.ts packages/server/src/templates/tree-policy.test.ts \
  packages/server/src/tree/types.ts
git commit -m "feat(tree): derive and enforce template authoring policy"
```

---

### Task 8: Transactional authoring API and extended move

**Files:**
- Create: `packages/server/src/tree/authoring.ts`, `authoring.integration.test.ts`, `authoring-routes.ts`, `authoring-routes.test.ts`
- Modify: `packages/server/src/tree/move.ts`, `move.integration.test.ts`, `routes.ts`, `routes.test.ts`, `types.ts`, `version-writer.ts`, `snapshot.ts`, `delete-policy.ts`, `delete-policy.test.ts`, `tree-db.ts`
- Modify: `packages/server/src/api.ts`, `metrics.ts`, `metrics.test.ts`

**Interfaces:**
- Produces:

```typescript
export type AuthoringInput = {
  documentId: string; baseVersion: number; actor: Actor; claims: TreeClaims;
  bus: TreeEventBus; invalidateTree(treeId: string, eventSeq: number): Promise<void>;
  hostRegistry?: TreeHostRegistry; // defaults to DENY_ALL_TREE_HOSTS
};
export async function addTreeNode(input: AuthoringInput & {
  parentId: string; sectionTypeKey: string; placementKey: string | null;
  position: number; label?: string;
}): Promise<{treeVersion: number; node: VisibleTreeNode; nodes: VisibleTreeNode[];
  placementMap?: Record<string, string>}>;
export async function renameTreeNode(input: AuthoringInput & {
  nodeId: string; label: string;
}): Promise<{treeVersion: number; node: VisibleTreeNode}>;
export async function removeTreeNode(input: AuthoringInput & {
  nodeId: string;
}): Promise<{treeVersion: number; removal: 'subtree' | 'promote';
  removedNodeIds: string[]; promotedNodeIds: string[];
  retainedContentDocumentIds: string[]}>;
// moveNode returns {treeVersion, node, from, to}; all share AuthoringInput's
// documentId/baseVersion/actor/claims/bus/invalidateTree transaction contract.
```

- Routes: `POST /tree/nodes`, `PATCH /tree/nodes/:nodeId`, `DELETE /tree/nodes/:nodeId` (empty body), existing `POST /tree/move`. Add uses only parent/type-or-placement/position/optional label; client cannot send content, config, ACL, policy, role claims, or removal mode.
- Errors exactly include `TreeVersionRequired`, `TreeVersionConflict`, `TreeForbidden`, `TreeRootMutation`, `TreeRequiredPlacementViolation`, `TreeRenameDenied`, `TreeMoveDenied`, `TreeRemoveDenied`, `TreeChildTypeDenied`, `TreeAddDenied`, `TreeChildBoundsViolation`, `TreePlacementConflict`, `TreeTemplateReferenceInvalid`, `TreeNotFound`, `TreeCycle`, `TreeDepth`, `TreeInvalidPosition`, and `TreeTemplateUnavailable`.

- [ ] **Step 1: Write failing command, security, and rollback integration tests**

Exercise all allowed add/rename/reorder/reparent/subtree/promote paths with normalized contiguous positions, stable content IDs/keys/titles/history across rename/move, actor/pin audit, one event/snapshot/version, and static-subtree placement maps. Every denied cell asserts its distinct code and zero changes; include required-vs-present placement conflict, unknown/mismatched reference, add disabled vs parent admission, required or destructive-descendant protection, root move/delete, protected no-op, stale/missing ETag, non-owner 403 before sensitive placement details, and malformed unknown-body fields. Assert missing/duplicate content seeding failures roll back nodes/documents/history/events/snapshots, internal documents remain unlisted, removal retains and denies content and closes providers, delete protection uses retained markers, and the 61st rapid structural request receives 429 without sensitive logs. Verify same-label/no-op move writes no new event and current version only after policy passes.

- [ ] **Step 2: Run tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/authoring-routes.test.ts src/tree/authoring.integration.test.ts src/tree/move.integration.test.ts src/tree/delete-policy.test.ts`

Expected: FAIL because add/rename/delete and policy-aware move are not implemented.

- [ ] **Step 3: Implement strict routes and shared mutation transactions**

Authenticate and owner-check before decoding sensitive references, apply the structural token bucket, require exact ETags, lock and recheck version/migration/pin under the same client, and load the full current graph. Resolve content/descriptors only from the manifest, reuse instantiation’s client-based content creation for add subtrees, normalize siblings atomically, and call `writeTreeVersion` once. Extend move to skip target admission for same-parent reorder but enforce source reparent plus target admission/count/depth cross-parent. Remove retains all document markers/rows and derives its mode server-side. After every non-no-op commit, call Task 6 `invalidateTree(treeId, eventSeq)` so every content room closes fleet-wide, then publish safely. Emit low-cardinality counters only.

- [ ] **Step 4: Run all structural and migration-schema tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/authoring-routes.test.ts src/tree/authoring.integration.test.ts src/tree/move.integration.test.ts src/tree/routes.test.ts src/tree/delete-policy.test.ts src/metrics.test.ts`

Expected: PASS; forged policy/ACL/content bodies cannot change authority and failures are atomic.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/authoring.ts packages/server/src/tree/authoring.integration.test.ts \
  packages/server/src/tree/authoring-routes.ts packages/server/src/tree/authoring-routes.test.ts \
  packages/server/src/tree/move.ts packages/server/src/tree/move.integration.test.ts \
  packages/server/src/tree/routes.ts packages/server/src/tree/routes.test.ts \
  packages/server/src/tree/types.ts packages/server/src/tree/version-writer.ts \
  packages/server/src/tree/snapshot.ts packages/server/src/tree/delete-policy.ts \
  packages/server/src/tree/delete-policy.test.ts packages/server/src/tree/tree-db.ts \
  packages/server/src/api.ts packages/server/src/metrics.ts packages/server/src/metrics.test.ts
git commit -m "feat(tree): add policy-driven authoring commands"
```

---

### Task 9: Schema-2 audit history, owner hints, and current-pin restore

**Files:**
- Modify: `packages/server/src/tree/types.ts`, `snapshot.ts`, `snapshot.test.ts`, `version-writer.ts`, `version-writer.integration.test.ts`, `history.ts`, `history.test.ts`, `history.integration.test.ts`, `restore.ts`, `restore.integration.test.ts`, `tree-db.ts`, `routes.ts`, `routes.test.ts`, `event-hub.ts`, `event-hub.test.ts`
- Modify: `packages/server/src/tree/authoring.integration.test.ts`, `move.integration.test.ts`, `instantiate.integration.test.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeSnapshotSource = 'mutation' | 'backfill' | 'restore' | 'instantiate' | 'migration';
export type TreeSnapshotState = LegacyTreeSnapshotV1 | {
  schema: 2; source: TreeSnapshotSource; template: TreeTemplatePin;
  policySource: 'pinned-template'; rootId: string;
  nodes: Array<Omit<SnapshotNode, 'contentDocumentId'> & {
    contentDocumentId: string | null; content: TreeContentBond;
    placementKey: string | null; sectionTypeKey: string;
    authoring: ResolvedTreeAuthoringPolicy; acl: NodeAcl;
  }>;
};
export type TreeDiff = {
  added: string[]; removed: string[]; moved: string[]; renamed: string[];
  contentChanged: string[]; templateChanged: boolean;
  policyChanged: string[]; capabilitiesChanged: string[];
};
```

- `GET /tree` adds per-node capabilities and visible provenance; owner adds effective policy/`addOptions`/`actions`, non-owner receives no role maps/policy/reasons. New event types are `tree.instantiated`, `tree.template.applied`, `tree.migration.applied`, and `tree.migration.grants.approved`; ordinary events retain safe filtering, migration events carry only target/diffHash, and owner-only audit payloads never reach non-owners.
- Restore errors include `TreeRestoreTemplateUnavailable`, `TreeRestorePolicyConflict`, `TreeRestoreContentBondConflict`, `TreeRestoreProvenanceRequired`, and existing `TreeRestoreMissingContent`. Restore accepts the same optional `hostRegistry` / deny-all default for current descriptor validation and never invokes a host backend.

- [ ] **Step 1: Write failing snapshot, hidden-data, history, and restore tests**

Dual-read legacy schema 1 unchanged and strictly validate schema 2 pin/full nested content bond, policy/ACL, provenance, nullable host bonds and null-skipping content uniqueness. Change the instantiation integration assertion from its Task 3 storage-compatible schema-1 interim snapshot to a complete schema-2 version-1 snapshot; this fails before Task 9 and proves new instances never retain the interim shape in the final branch. Assert add/rename/move/remove actor/old-new/removal/retained IDs and template identity/version/hash audit plus exact diff categories; non-owner reset/event/history cannot expose owner policy or removed/hidden details. Restore tests change the historical ACL/pin/policy to hostile values and prove the current pin/current derived map wins. Cover surviving/re-added content ID, kind, nested ID/version/hash/null differences and host descriptors as `TreeRestoreContentBondConflict`; missing retained doc, unknown placement/type, current pin unavailable, required/forbid/admission/count/depth violations as atomic errors; deprecated current pin success; no host call; schema-1 target provenance conflict; new current-policy snapshot; no-op/stale behavior; and detailed owner vs safe non-owner wake-ups.

- [ ] **Step 2: Run tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts src/tree/history.test.ts src/tree/history.integration.test.ts src/tree/restore.integration.test.ts src/tree/routes.test.ts src/tree/instantiate.integration.test.ts`

Expected: FAIL because schema-2 audit and current-policy restore do not exist.

- [ ] **Step 3: Implement dual-read snapshots and shared current-pin validation**

Build schema-2 snapshots from current rows plus exact current manifest, selecting actual complete ACL maps and effective policy for audit only. Extend summaries/diffs without non-owner delivery. Owner GET action hints call Task 7 over the complete current graph before filtering. Restore locks/version-checks first, rejects schema-1 restore provenance, resolves the exact current pin including deprecated, validates every target bond and final policy graph before deletion, checks retained document nested provenance without seeding/latest, then writes target structure/labels with current descriptors/derived ACLs and a new immutable restore version. Task 6 invalidates all tree rooms after commit and fresh connections re-admit; no snapshot authority or host call is used.

- [ ] **Step 4: Run history, mutation, restore, and disclosure tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts src/tree/version-writer.integration.test.ts src/tree/history.test.ts src/tree/history.integration.test.ts src/tree/restore.integration.test.ts src/tree/authoring.integration.test.ts src/tree/move.integration.test.ts src/tree/instantiate.integration.test.ts src/tree/routes.test.ts src/tree/event-hub.test.ts`

Expected: PASS; every audit row has actor/current pin and no historical ACL/policy becomes live.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree
git commit -m "feat(tree): audit schema-2 template history and restore"
```

---

### Task 10: Explicit same-ID template preview/apply and changed-template restore coverage

**Files:**
- Create: `packages/server/src/tree/template-upgrade.ts`, `template-upgrade.test.ts`, `upgrade.ts`, `upgrade.integration.test.ts`
- Modify: `packages/server/src/tree/authoring-routes.ts`, `authoring-routes.test.ts`, `routes.ts`, `types.ts`, `history.ts`, `restore.integration.test.ts`, `event-hub.ts`
- Modify: `docs/openapi.json`, `packages/server/src/openapi.test.ts`

**Interfaces:**
- Produces:

```typescript
export function buildTreeTemplateUpgradePlan(input: {
  currentManifest: TreeTemplateManifest; targetManifest: TreeTemplateManifest;
  currentRows: readonly TreeNodeRow[];
}): TreeTemplateUpgradePlan;
export async function previewTreeTemplate(input: {
  documentId: string; templateVersion: string; claims: TreeClaims;
  hostRegistry?: TreeHostRegistry; // defaults to DENY_ALL_TREE_HOSTS
}): Promise<TreeTemplateUpgradePlan>;
export async function applyTreeTemplate(input: AuthoringInput & {
  templateVersion: string; planHash: string;
}): Promise<{treeVersion: number; template: TreeTemplatePin}>;
```

- `TreeTemplateUpgradePlan` contains exact target `{id,version,manifestHash}`, deterministic added/removed/moved/renamed/retyped nodes, content consequences, normalized policy and whole-map/per-node capability diffs, owner-safe conflicts, and canonical `planHash`. Routes are `POST /tree/template/preview` and `/apply`; version must be exact and ID unchanged.

- [ ] **Step 1: Write failing deterministic-plan and privilege-escalation tests**

Prove matching static nodes by placement and repeatable nodes by stable ID/type; deterministic operations and plan hash across row order; content creation only for additions; retained removal docs; target required/removal/admission/count/budget/provenance checks; rejection of unknown-type survivors, cross-ID targets, empty/conflicting apply, stale If-Match and plan drift. ACL tests change a type/default override and assert preview names the effective changes and apply preserves no stored exception. Publication of a newer/default/clone version alone changes no current pin. Apply tests assert owner + manage-tree denial matrix, one version/event/schema-2 snapshot/current hash/actor, atomic rollback, Task 6 all-tree fleet-wide socket closure, and safe SSE. Add restore-after-apply cases for removed placements/types, policy conflicts, changed current ACLs, nested content-contract/hash conflicts, and success only when target provenance/bonds resolve.

- [ ] **Step 2: Run tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/template-upgrade.test.ts src/tree/upgrade.integration.test.ts src/tree/restore.integration.test.ts src/tree/authoring-routes.test.ts`

Expected: FAIL because preview/apply routes and planner are absent.

- [ ] **Step 3: Implement deterministic reconciliation and atomic apply**

Preview resolves the exact target published version of the same ID and reconciles without writes. Apply locks and revalidates owner/ETag/migration/current pin, reruns the same pure planner, rejects hash drift, resolves any new nested documents, validates the final target graph and current removal constraints, persists stable surviving IDs/content bonds and only necessary additions/removals, updates the pin, and writes `tree.template.applied` + target audit values atomically. Invoke Task 6 all-tree invalidation and refresh clients post-commit; nothing propagates merely from registry publication.

- [ ] **Step 4: Run upgrade, restore, history, and API contract tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/template-upgrade.test.ts src/tree/upgrade.integration.test.ts src/tree/restore.integration.test.ts src/tree/authoring-routes.test.ts src/tree/history.integration.test.ts src/openapi.test.ts`

Expected: PASS; no clone/upgrade/restore path silently grants, revokes, rebinds, or reseeds outside the reviewed plan.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/template-upgrade.ts packages/server/src/tree/template-upgrade.test.ts \
  packages/server/src/tree/upgrade.ts packages/server/src/tree/upgrade.integration.test.ts \
  packages/server/src/tree/authoring-routes.ts packages/server/src/tree/authoring-routes.test.ts \
  packages/server/src/tree/routes.ts packages/server/src/tree/types.ts \
  packages/server/src/tree/history.ts packages/server/src/tree/restore.integration.test.ts \
  packages/server/src/tree/event-hub.ts docs/openapi.json packages/server/src/openapi.test.ts
git commit -m "feat(tree): support explicit template upgrades"
```

---

### Task 11: Resumable non-widening migration, grant review, and closed cutover

**Files:**
- Create: `packages/server/src/tree/migration-policy.ts`, `migration-policy.test.ts`, `migration-gate.ts`, `migration-gate.test.ts`, `migration.ts`, `migration.integration.test.ts`, `migration-grants.ts`, `migration-grants.integration.test.ts`, `scripts/migrate-tree-templates.ts`
- Modify: `migrations/0016_template_tree_blueprints.sql`, `.down.sql`; `packages/server/src/tree/tree-db.ts`, `routes.ts`, `event-stream.ts`, `content-access.ts`, `content-access.integration.test.ts`, `restore.ts`, `restore.integration.test.ts`, `delete-policy.ts`
- Modify: `packages/server/src/collab.ts`, `auth-jwt-mode.test.ts`, `index.ts`, `readiness.ts`, `metrics.ts`, `migrations.test.ts`, `README.md`, `.env.example`, `docs/openapi.json`, `packages/server/src/openapi.test.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeMigrationState =
  'pending' | 'running' | 'complete' | 'failed' | 'unrepresentable';
export type LegacyMigrationAssignment = {
  principalId: string; role: DocumentRole; nodeRoles?: Record<string, string[]>;
};
export type SignedLegacyMigrationEvidence = {
  issuer: string; audience: string; expiresAt: number;
  assignments: readonly LegacyMigrationAssignment[];
};
export type EffectivePrincipalDiff = {
  nodes: Array<{nodeId: string; principal: string; old: TreeCapability[];
    next: TreeCapability[]; oldVisible: boolean; nextVisible: boolean;
    gained: TreeCapability[]; lost: TreeCapability[]}>;
};
export function planLegacyMigration(input: {
  rows: readonly TreeNodeRow[];
  defaultManifest: TreeTemplateManifest;
  ownerOnlyManifest: TreeTemplateManifest;
  externalEvidence?: SignedLegacyMigrationEvidence;
}): {target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string};
export async function migrateLegacyTrees(input: {
  actor: Actor; invalidateTree(treeId: string, eventSeq: number): Promise<void>;
  externalEvidenceByTree?: ReadonlyMap<string, SignedLegacyMigrationEvidence>;
  retryUnrepresentableTreeId?: string;
}): Promise<{equivalent: number; ownerOnly: number; alreadyComplete: number;
  failed: number; unrepresentable: number}>;
export async function previewMigrationGrantChange(input: {
  documentId: string; target: TreeTemplateRef; claims: TreeClaims;
}): Promise<{target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string}>;
export async function approveMigrationGrantChange(input: AuthoringInput & {
  target: TreeTemplateRef; diffHash: string; approve: true;
}): Promise<{treeVersion: number; template: TreeTemplatePin}>;
export async function assertTreeMigrationReady(
  documentId: string, db?: Queryable,
): Promise<void>;
```

- CLI `./node_modules/.bin/tsx scripts/migrate-tree-templates.ts` marks null-state trees pending and processes `pending/running/failed`; only explicit service `--retry-unrepresentable <treeId>` opens reviewed repair. Routes `POST /tree/migration/grants/preview` and `/approve` are owner-grant-only. Approval body adds `approve: true`; this is the sole migration ID-changing adoption path. README documents pre-cutover app rollback, failed/running retry, reviewed unrepresentable repair, and post-cutover restore-from-backup—not down migration as ACL rollback.

- [ ] **Step 1: Write failing principal-diff, grant-review, gate, and recovery tests**

Fixture an exactly equivalent legacy tree and restricted trees with hidden nested nodes, foreign named roles, comments/assets/history/export/search-like fixtures, plus a content-document owner with no tree grant. The principal grid must contain owner, all four other base roles, and every legacy named role across every node; verified actor-specific evidence expands those claims per affected principal, while unknown issuer assignments or missing/expired/incomplete signed evidence blocks as unrepresentable. compare old implied and proposed exact sets with full ancestors, old/new visibility, gained/lost, canonical deterministic `diffHash`. Only exact equality pins `flowdoc/default-tree@1.0.0`; restricted cases pin `flowdoc/owner-only-migration-tree@1.0.0`, remain non-public indefinitely, and any owner-only gained cell blocks. Migration preserves node/content/history structure and writes exactly one `tree.migration.applied` `{target,diffHash}` + actor/schema-2 migration snapshot. Grant preview recomputes owner-only diff; approval rejects false/missing affirmative consent, cross-ID ordinary upgrades, stale graph/diff hash, and unsafe target graph, then writes `tree.migration.grants.approved` atomically and permits only reviewed additions. Malformed ACL/content bonds, cross-tree/bucket attachment, cycles/depth/budgets, unknown kinds, incomplete evidence stay unrepresented with no pin and `503 TreeMigrationUnrepresentable`; pending/running/failed return retryable `503` everywhere. Test out-of-scope 404, generic non-owner errors/no diff logs, idempotent running/failed resume, induced rollback, forward/down pre-cutover fixture, service-only unrepresentable recovery, fleet-wide invalidation, old schema-1 readable-but-not-restorable history, and selected migration-snapshot restore. Prove every non-owner loses hidden rows/content/comments/assets/history/search/cache/SSE/rooms after owner-only migration—including document owners and foreign node-role holders.

- [ ] **Step 2: Run migration, grant-review, and gate tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/migration-policy.test.ts src/tree/migration-gate.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/content-access.integration.test.ts src/tree/restore.integration.test.ts src/migrations.test.ts`

Expected: FAIL because non-widening planning, grant approval, and the additional gate states do not exist.

- [ ] **Step 3: Implement diff planning, per-tree migration, and affirmative grant adoption**

Compute the finite principal grid and canonical node+diff hash without logging it. The service loader verifies external evidence signature/issuer/audience/algorithm/expiry before constructing typed assignments; raw unsigned/unknown JSON is not accepted as complete evidence. Validate all evidence before writes; acquire each tree lock/recheck idempotency, choose default only on no gained **or lost** cell for default equivalence, otherwise choose the standalone owner-only artifact only if it has no gained cell, and commit actual pin/provenance/descriptors/markers/event/snapshot. Mark complete only after the selected transaction commits; uncertainty/failure substitutes nothing and unrepresentable requires explicit repair. Approval requires an owner matching tree grant, current If-Match/pin, affirmative boolean, recomputed same target graph/diff/hash, and atomic event/version/snapshot before Task 6 all-tree invalidation. Wire migration-state gates into every Task 5 inventory row and Hocuspocus admission, preserving `Retry-After: 30` only for retryable states and no private details in responses/metrics.

- [ ] **Step 4: Run migration, legacy compatibility, API, and negative-access tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/migration-policy.test.ts src/tree/migration-gate.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/content-access.integration.test.ts src/tree/restore.integration.test.ts src/tree/routes.test.ts src/tree/event-stream.test.ts src/auth-jwt-mode.test.ts src/migrations.test.ts src/openapi.test.ts`

Expected: PASS; only exact-equivalent trees receive default breadth, every broader owner-only adoption is reviewed, and no mixed/partial ACL mode becomes readable.

- [ ] **Step 5: Commit**

```bash
git add migrations/0016_template_tree_blueprints.sql migrations/0016_template_tree_blueprints.down.sql \
  packages/server/src/tree/migration-policy.ts packages/server/src/tree/migration-policy.test.ts \
  packages/server/src/tree/migration-gate.ts packages/server/src/tree/migration-gate.test.ts \
  packages/server/src/tree/migration.ts packages/server/src/tree/migration.integration.test.ts \
  packages/server/src/tree/migration-grants.ts packages/server/src/tree/migration-grants.integration.test.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/routes.ts \
  packages/server/src/tree/event-stream.ts packages/server/src/tree/content-access.ts \
  packages/server/src/tree/content-access.integration.test.ts packages/server/src/tree/restore.ts \
  packages/server/src/tree/restore.integration.test.ts packages/server/src/tree/delete-policy.ts \
  packages/server/src/collab.ts packages/server/src/auth-jwt-mode.test.ts \
  packages/server/src/index.ts packages/server/src/readiness.ts packages/server/src/metrics.ts \
  packages/server/src/migrations.test.ts scripts/migrate-tree-templates.ts \
  README.md .env.example docs/openapi.json packages/server/src/openapi.test.ts
git commit -m "feat(tree): migrate legacy access without widening grants"
```

---

### Task 12: Recipient-safe delivery, dev containment, redaction, and shared abuse bounds

**Files:**
- Create: `packages/server/src/observability.ts`, `observability.test.ts`, `distributed-rate-limit.ts`, `distributed-rate-limit.integration.test.ts`, `packages/server/src/tree/recipient-events.ts`, `recipient-events.test.ts`, `recipient-events.integration.test.ts`, `input-budgets.ts`, `input-budgets.test.ts`
- Modify: `packages/server/src/tree/types.ts`, `tree-db.ts`, `visibility.ts`, `routes.ts`, `routes.test.ts`, `event-stream.ts`, `event-stream.test.ts`, `event-hub.ts`, `event-hub.test.ts`, `packages/server/src/env.ts`, `api.ts`, `index.ts`, `readiness.ts`, `rate-limit.ts`, `metrics.ts`, `metrics.test.ts`, `document-persistence.ts`, `comments-db.ts`, `flowdoc-routes.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`, `anchors/HostAnchorContext.tsx`, `HostAnchorNode.tsx`, `HostAnchorNode.test.tsx`, `HostAnchorPlugin.tsx`, `HostAnchorPlugin.test.tsx`, `packages/react/src/types.ts`
- Modify: `apps/web/src/tree-events.ts`, `tree-events.test.ts`, `scripts/tree-multi-instance-e2e.mjs`, `scripts/tree-mutation-revocation-e2e.mjs`, `README.md`, `.env.example`

**Interfaces:**
- Produces:

```typescript
export type RecipientTreeDelivery =
  | {type: 'tree.invalidated'; cursor: string}
  | {type: 'tree.snapshot'; cursor: string; snapshot: RecipientTreeSnapshot};
export function projectTreeDelivery(input: {
  recipientKey: string; ownerGranted: boolean;
  current: RecipientTreeSnapshot; previous: RecipientTreeSnapshot | null;
  durableEventSeq: number;
}): RecipientTreeDelivery | null;
export function issueOpaqueSubscriptionCursor(input: {
  subscriptionId: string; eventSeq: number; expiresAt: number;
}): string;
export function sanitizeOperationalEvent(value: unknown): {
  at: string; region: string; routeId: string; statusClass: string;
  latencyBucket: string; errorCode?: string; result: string;
};
export function createSharedRateLimiter(deps: {
  increment(keyHmac: string, ttlSeconds: number): Promise<number>;
  hmac(value: string): string;
}): {take(input: {bucket: string; principal: string; documentId?: string;
  limit: number}): Promise<boolean>};
// flowdoc CollaborativeEditor gains authorizationGeneration?: number,
// forwarded to HostAnchorProvider/Plugin/render props; changes invalidate
// resolved target metadata and outstanding create results, not the outer editor.
```

- Non-owner `GET /tree` omits global `treeVersion`/history versions and `tree.invalidated` omits node/version/raw sequence; owner projections retain detailed versions/actors. Cursor state is opaque random, bounded, server-side, recipient/token-bound, rechecked on replay, and discarded on grant/expiry; unknown cursor causes an authorized fresh filtered snapshot, not raw-sequence disclosure. Visible-projection equality suppresses delivery; hidden-only activity emits nothing.
- Input ceilings are the design’s 256-byte labels/4 KiB instructions, 4 MiB response projection, 10 MiB asset/rendition, 64 MiB FlowDoc export, 16 MiB support bundle, bounded comment/search rows and 2-second visible work budget. No search feature is invented: absent search/support routes remain production-absent/default-deny while every inventoried path and future registration must carry the listed cap/central authorization.

- [ ] **Step 1: Write failing privacy, dev-bind, redaction, and shared-limit tests**

Assert recipient projection/ETag changes only when visible structure/descriptors/policy/capabilities change; non-owners receive no version, hidden ID/count/gap, raw cursor, or downgrade diff. Vary hidden subtree sizes/replay order and compare streams/coarse scheduler outcomes; 250 ms coalescing collates only visible changes and clears state on token/grant change. Test opaque resume/fallback and `private, no-store`. Dev-mode startup rejects `0.0.0.0`, `::`, public/proxy-exposed binds without exact `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true`, production refuses dev regardless, socket peer must be loopback, JWT-mode dev routes are generic 404, loopback dev mint succeeds only within 10/minute and 16 KiB, and no bearer/body/claims enter logs. Inject nested secrets, Unicode/encoded URLs, prototype keys, template/comment text, raw DB errors, Authorization/cookies/API keys/signed URLs/configs/stacks/actors/IDs and assert allowlisted application/proxy/analytics/support output strips them all; no hashes become metric labels. Across two instances assert 61st write, 31st comment, 61st search, 6th Replace All and 11th dev mint are bounded while another principal/document is unaffected. Exercise result caps, 128-section fan-out, many tabs/max pages/large payloads and cancellation without hidden work changing counts. Mount malicious inline-anchor fixtures with stored target labels/resolved IDs and every unsafe origin/redirect shape: pre-resolution and denied/expired results show only “Linked section”/“Unavailable link”; provider teardown/generation/expiry discards metadata, late create responses insert nothing, and framework code performs no URL-derived fetch or successor-origin navigation.

- [ ] **Step 2: Run tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/recipient-events.test.ts src/tree/recipient-events.integration.test.ts src/observability.test.ts src/distributed-rate-limit.integration.test.ts src/input-budgets.test.ts src/tree/event-stream.test.ts src/metrics.test.ts`

Expected: FAIL because version-free projection delivery, shared budgets, dev containment, and central sanitization are not implemented.

- [ ] **Step 3: Implement recipient-bound delivery and bounded deployment controls**

Recompute filtered projections on event/replay and emit only owner detailed activity or non-owner `tree.invalidated`; coalesce per recipient/tree for 250 ms and replace raw SSE IDs with expiring opaque cursor mappings. Gate dev mode at config/listen/socket peer, unmount production dev-token routes, and cap its body/mint bucket. Move all newly introduced and tree/privacy operational logs through the sanitizer and route existing tree-related console calls through it; preserve only allowlisted fields and static cardinality enums. Use Redis-backed expiring HMAC keys for principal/document buckets through existing Redis wiring, with in-memory state only for isolated unit tests. Enforce early byte/result/response/cancellation budgets and stagger initial fan-out 0–500 ms with non-overlapping polls and bounded in-flight requests; preserve existing non-tree bounds. Forward an `authorizationGeneration` through `CollaborativeEditor` to inline anchor providers/plugins/renderers so each mutation/expiry/ACL/attachment change clears resolved target metadata and late create promises without remounting the outer editor; fallback output is generic text, never a target-derived stored label or host response URL.

- [ ] **Step 4: Run privacy, multi-instance, UI-stream, and bounds tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/recipient-events.test.ts src/tree/recipient-events.integration.test.ts src/observability.test.ts src/distributed-rate-limit.integration.test.ts src/input-budgets.test.ts src/tree/event-stream.test.ts src/tree/event-hub.test.ts src/tree/routes.test.ts src/metrics.test.ts && npm test -w @lexical-collab/web -- src/tree-events.test.ts`

Expected: PASS. Run `npm test -w flowdoc -- src/anchors/HostAnchorNode.test.tsx src/anchors/HostAnchorPlugin.test.tsx` for generation purge/generic-placeholder/late-create cases. Run `npm run test:tree-multi` and `node scripts/tree-mutation-revocation-e2e.mjs`; expect opaque recipient-safe streams, bounded rates, expiry/reconnect and clean multi-instance behavior with no sensitive log output.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/observability.ts packages/server/src/observability.test.ts \
  packages/server/src/distributed-rate-limit.ts \
  packages/server/src/distributed-rate-limit.integration.test.ts \
  packages/server/src/input-budgets.ts packages/server/src/input-budgets.test.ts \
  packages/server/src/tree/recipient-events.ts \
  packages/server/src/tree/recipient-events.test.ts \
  packages/server/src/tree/recipient-events.integration.test.ts \
  packages/server/src/tree packages/server/src/env.ts packages/server/src/api.ts \
  packages/server/src/index.ts packages/server/src/readiness.ts \
  packages/server/src/rate-limit.ts packages/server/src/metrics.ts \
  packages/server/src/metrics.test.ts packages/server/src/document-persistence.ts \
  packages/server/src/comments-db.ts packages/server/src/flowdoc-routes.ts \
  packages/react/src/CollaborativeEditor.tsx packages/react/src/types.ts \
  packages/react/src/anchors/HostAnchorContext.tsx \
  packages/react/src/anchors/HostAnchorNode.tsx \
  packages/react/src/anchors/HostAnchorNode.test.tsx \
  packages/react/src/anchors/HostAnchorPlugin.tsx \
  packages/react/src/anchors/HostAnchorPlugin.test.tsx \
  apps/web/src/tree-events.ts apps/web/src/tree-events.test.ts \
  scripts/tree-multi-instance-e2e.mjs scripts/tree-mutation-revocation-e2e.mjs README.md .env.example
git commit -m "feat(security): bound recipient delivery and operational data"
```

---

### Task 13: Finite retention, erasure tombstones, and DB-enforced activity integrity

**Files:**
- Create: `migrations/0017_tree_lifecycle_security.sql`, `.down.sql`; `packages/server/src/tree/lifecycle.ts`, `lifecycle.test.ts`, `lifecycle.integration.test.ts`, `privacy.ts`, `privacy-routes.ts`, `privacy-routes.test.ts`, `activity-store.ts`, `activity-store.integration.test.ts`, `scripts/tree-retention-worker.ts`
- Modify: `packages/server/src/env.ts`, `index.ts`, `readiness.ts`, `observability.ts`, `metrics.ts`, `tree/types.ts`, `tree-db.ts`, `snapshot.ts`, `restore.ts`, `restore.integration.test.ts`, `history.ts`, `delete-policy.ts`, `delete-policy.test.ts`, `content-access.ts`, `connection-invalidator.ts`, `migrations.test.ts`, `README.md`, `.env.example`, `docs/openapi.json`
- Test: `packages/server/src/tree/lifecycle.integration.test.ts`, `activity-store.integration.test.ts`, `restore.integration.test.ts`

**Interfaces:**
- Produces:

```typescript
export type LifecycleDays = {
  content: number; activity: number; logs: number; metrics: number;
  backups: number; support: number;
}; // defaults 90/365/30/90/35/7 with spec maxima 365/3650/90/365/90/30
export function readLifecycleDays(env: NodeJS.ProcessEnv): LifecycleDays;
export async function runTreeRetention(input: {
  now: Date; dryRun: boolean; batchSize?: number; // clamp 1..100
}): Promise<{candidates: number; batches: number; receipts: string[]}>;
export async function requestErasure(input: {
  resourceKind: 'tree-content' | 'comment' | 'asset' | 'export' | 'support-bundle';
  resourceLocator: string; idempotencyKey: string; reasonCode: string;
  claims: AccessClaims;
}): Promise<{erasureId: string; status: 'pending'}>;
export async function approveErasure(input: {
  erasureId: string; administrator: Actor; expectedRequestHash: string;
}): Promise<{receiptHash: string}>;
export async function assertCurrentTombstoneLedger(): Promise<void>;
```

- `POST /api/privacy/erasures` creates the owner request, `POST /api/privacy/erasures/:erasureId/approve` performs independent service/privacy approval with `expectedRequestHash`; service-only `POST /api/privacy/holds` and `DELETE /api/privacy/holds/:holdId` add/release legal holds. Production requires a stable base64url 32-byte `TREE_PRIVACY_HMAC_KEY` (development uses the existing development key) for pseudonymous lookups; never log it.
- `0017` adds retention deadlines, bounded legal holds, pseudonymous tombstones, append-only corrections/receipts, reference checks, and SECURITY DEFINER administrative functions. Runtime role has `SELECT`/`INSERT` only on activity/tombstone tables; separate retention role owns controlled destructive/redaction functions. Tombstones expire only after last possibly referencing backup +30 days. An expired activity snapshot is not a restore target; erased content returns `409 TreeRestoreContentErased`.

- [ ] **Step 1: Write failing schedule, erasure, recovery, and actual-role tests**

Table-test defaults and every finite override/max/invalid zero/negative/infinity/non-integer. Detachment starts content deadline without extending it for a 365-day snapshot; closing starts tree clock; releasing a legal hold resumes original deadlines; `reviewAfter > now+90 days` fails. Build reverse-reference fixtures across nodes/schema-1/2 snapshots, versions/comments/replies/assets/renditions/translations/descriptors/anchors/exports/staging/caches/search/support/backups and holds. Dry-run/batch ≤100 rechecks references/migration/deadline/hold atomically and writes exactly one matching receipt per destructive batch, including crypto-shredded keys/media. Two-authority erasure tests reject missing owner grant, independent admin, invalid locator/kind/reason/idempotency/hold, forged restore patch and replayed conflicting idempotency key; success tombstones first without target text, generic direct denial, owner-only “Content erased,” room/cache/export reset, and pre-write `TreeRestoreContentErased`. Expired activity restore is rejected before deletion. Backup recovery without current tombstone ledger/keys/material stays closed; loaded current ledger prevents revival. Connect as actual runtime role and prove UPDATE/DELETE/TRUNCATE/DDL/SET ROLE/trigger-context forgery fails, while controlled retention/redaction works only with authenticated service, expected scope/deadline/hold, bounded input and committed receipt. Force missing receipt, excess scope, stale reference, hold changes and DB rollback; no unobserved cascade or unmatched delete occurs.

- [ ] **Step 2: Apply migration and run tests to verify they fail**

Run: `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate && TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/lifecycle.test.ts src/tree/lifecycle.integration.test.ts src/tree/privacy-routes.test.ts src/tree/activity-store.integration.test.ts src/tree/restore.integration.test.ts src/migrations.test.ts`

Expected: migration/test FAIL because lifecycle schedules, controlled functions, privacy workflow, and tombstone checks are absent.

- [ ] **Step 3: Implement bounded reference-aware lifecycle and privileged activity storage**

Validate finite config and record only deployment-level values, never tenant identifiers. Add SQL tables/indexes/triggers/functions and separate pre-provisioned runtime/retention role grants; trigger acceptance requires the trusted function’s actual owner/current_user plus server-set context, not an app-set GUC alone. Build reverse references and recheck expected state inside each bounded destructive + receipt transaction. Implement owner request + independent privacy/service approval with fixed allowlisted reason/resource fields and HMAC pseudonymous lookup/receipt hashes, then erase every registered hot/replica/body/comment/asset/export/cache/support copy without deleting host records automatically. Load current tombstones before content admission after backup recovery and fail readiness on unavailable/incomplete ledger. Extend restore/history/delete/content guards for expired snapshots, missing versus erased bodies, generic direct denial, and current-tombstone enforcement. Structured logs/metrics expose only low-cardinality counts/alarms; worker failures alert without content.

- [ ] **Step 4: Run real-role, lifecycle, restore, and recovery tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/lifecycle.test.ts src/tree/lifecycle.integration.test.ts src/tree/privacy-routes.test.ts src/tree/activity-store.integration.test.ts src/tree/restore.integration.test.ts src/tree/delete-policy.test.ts src/migrations.test.ts src/observability.test.ts`

Expected: PASS as runtime and retention roles, including rollback/receipt invariants and no erased content restored from hot copy or backup.

- [ ] **Step 5: Commit**

```bash
git add migrations/0017_tree_lifecycle_security.sql migrations/0017_tree_lifecycle_security.down.sql \
  packages/server/src/tree/lifecycle.ts packages/server/src/tree/lifecycle.test.ts \
  packages/server/src/tree/lifecycle.integration.test.ts packages/server/src/tree/privacy.ts \
  packages/server/src/tree/privacy-routes.ts packages/server/src/tree/privacy-routes.test.ts \
  packages/server/src/tree/activity-store.ts packages/server/src/tree/activity-store.integration.test.ts \
  packages/server/src/env.ts packages/server/src/index.ts packages/server/src/readiness.ts \
  packages/server/src/observability.ts packages/server/src/metrics.ts \
  packages/server/src/tree/types.ts packages/server/src/tree/tree-db.ts \
  packages/server/src/tree/snapshot.ts packages/server/src/tree/restore.ts \
  packages/server/src/tree/restore.integration.test.ts packages/server/src/tree/history.ts \
  packages/server/src/tree/delete-policy.ts packages/server/src/tree/delete-policy.test.ts \
  packages/server/src/tree/content-access.ts packages/server/src/tree/connection-invalidator.ts \
  packages/server/src/migrations.test.ts scripts/tree-retention-worker.ts \
  README.md .env.example docs/openapi.json
git commit -m "feat(privacy): enforce finite tree retention and erasure"
```

---

### Task 14: Accessible outline authoring and browser proof

**Files:**
- Create: `apps/web/src/treeAuthoring/model.ts`, `model.test.ts`, `TreeOutline.tsx`, `TreeOutline.test.tsx`, `useTreeAuthoring.ts`, `RemoveNodeDialog.tsx`, `GrantReviewDialog.tsx`, `scripts/tree-authoring-e2e.mjs`
- Modify: `apps/web/src/api.ts`, `tree.ts`, `tree.test.ts`, `pages/TreePage.tsx`, `pages/TreeHistoryPanel.tsx`, `styles.css`, `scripts/tree-multi-instance-e2e.mjs`

**Interfaces:**
- Consumes: server `DocumentTreeSnapshot` with per-node `capabilities`, visible provenance/content and owner `authoring`; mutation responses, privacy/recipient/lifecycle semantics, and history schemas from Tasks 8–13.
- Produces:

```typescript
export function addTreeNode(id: string, input: AddTreeNodeRequest, baseVersion: number): Promise<AddTreeNodeResult>;
export function renameTreeNode(id: string, nodeId: string, label: string, baseVersion: number): Promise<RenameTreeNodeResult>;
export function moveTreeNode(id: string, input: MoveTreeNodeRequest, baseVersion: number): Promise<MoveTreeNodeResult>;
export function removeTreeNode(id: string, nodeId: string, baseVersion: number): Promise<RemoveTreeNodeResult>;
export function treeMoveTargets(snapshot: DocumentTreeSnapshot, nodeId: string): TreeMoveTargets;
export function preserveTreeSelection(previous: SelectionState, next: DocumentTreeSnapshot): SelectionState;
export function previewMigrationGrantChange(id: string, target: TreeTemplateRef): Promise<MigrationGrantPreview>;
export function approveMigrationGrantChange(
  id: string, input: {target: TreeTemplateRef; diffHash: string; approve: true},
  baseVersion: number,
): Promise<{treeVersion: number; template: TreeTemplatePin}>;
```

- No client-side policy authority: model code consumes normalized `addChildren`, `addOptions`, `actions`, `removeReason`, and `capabilities` only; document role/access-profile never substitutes for the selected tree grant. Non-owner absence maps solely to UI `not-owner`. Dev tokens used by the page/tests carry an explicit tree/container grant with matching bucket/prefix and reuse it for each content token; production grants come from the host. Historical views mount no editor/host renderer.

- [ ] **Step 1: Write failing type, component, accessibility-model, and XSS tests**

Test owner/non-owner visibility; every false action and remove reason; addChildren versus narrower add options; required/static cross-parent and `none` targets; Enter/Escape rename commands; Move up/down/Indent/Outdent/parent targets; null `removeReason` only when allowed; nullable document token planning and edit from `capabilities.edit`; SSE selection/token preservation, required provider-generation replacement after every mutation, and vanished-node unmount planning. Render `GrantReviewDialog` with owner-only gained/lost rows, target/hash drift copy, required affirmative confirmation, and the explanation that an owner-only migration stays non-public until approved; non-owners receive none of those cells. Render components with `react-dom/server` to assert dialog subtree/promote counts and retention/recovery copy, accessible labels/disabled reasons/live regions/loading-empty-conflict-migration-denied copy, and escaping of malicious `<img onerror>` labels/template names/config strings. Historical fixtures cover finite-retention removal copy and owner-only “Content erased”/expired-activity unavailable states with no editor or restore command. Test 128-row flattening with no missing IDs and stable keys, without adding a DOM testing package.

- [ ] **Step 2: Run web tests to verify they fail**

Run: `npm test -w @lexical-collab/web -- src/treeAuthoring/model.test.ts src/treeAuthoring/TreeOutline.test.tsx src/tree.test.ts`

Expected: FAIL because authoring DTOs/components do not exist and content IDs are currently non-null.

- [ ] **Step 3: Implement API, outline interactions, accessible states, and SSE stability**

Add typed versioned requests and strict friendly API error mapping. Render memoized authoring rows and body sections, using text-only labels and no provider/token for host/null-document nodes; unknown descriptors show label-only unavailable content. Wire inline rename, add child/sibling, drag plus equivalent menus, delete dialog focus/escape/counts, next-selection/focus restoration, stale refresh, and announcements. On mutation/SSE refetch preserve valid selection and outline scroll, stable editor keys/tokens, and unmount only vanished/detached editors. Update history preview for schema 1/2, exact current-template permission copy, finite retention windows, and erased/expired unavailability instead of current-content links or restore. Implement all loading/error/conflict/permission copy, retryable migration guidance (30 seconds), and separate `TreeMigrationUnrepresentable` repair-required copy without retry promises. Gate authoring/history on returned `manage_tree`, not document `role`. Replace/discards revoked providers on Task 6 generations without remounting the outer editor or losing valid scroll/selection; pass a separate local monotonically increasing `authorizationGeneration` (never the hidden global tree version) into every `CollaborativeEditor` so resolved anchor metadata and late create results purge too. Never reuse a pre-mutation generation. Add the owner-only migration grant-review dialog and exact `approve: true` command only after review.

- [ ] **Step 4: Run unit/component tests, then add and run browser proof**

Run: `npm test -w @lexical-collab/web -- src/treeAuthoring/model.test.ts src/treeAuthoring/TreeOutline.test.tsx src/tree.test.ts`

Expected: PASS.

Create and run `node scripts/tree-authoring-e2e.mjs` using existing Docker/Playwright: owner adds child/sibling, inline-renames, reorders/reparents by drag and keyboard, removes subtree/promote with visible counts, and history reattaches retained content. Two tabs update over SSE without editor remount or scroll jump at 128 nodes; stale writes refresh. Under restricted policy all actions show reasons and forged API calls deny; non-owner with section edit can edit content but sees no structural controls and gets 403 on forged writes; hostile labels render inert. Capture migration-required/unrepresentable, denied, loading/error, focus return, expired-token reconnect, and post-mutation provider-generation replacement states. Prove independent grants: document-owner-without-tree-grant and foreign-role users are denied even with known IDs. Prove default-equivalent migration versus owner-only migration, non-owner lockout, affirmative diff approval/rejection, and fresh-grant reconnect after approval. In the lifecycle fixture, detach a section, verify the configured retention copy, complete two-authority erasure, and prove direct/room access is generically unavailable, history says “Content erased,” and restore returns `TreeRestoreContentErased` without a write. Keep browser/stack logs token-free and content-redacted.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/tree.ts apps/web/src/tree.test.ts \
  apps/web/src/pages/TreePage.tsx apps/web/src/pages/TreeHistoryPanel.tsx \
  apps/web/src/styles.css apps/web/src/treeAuthoring scripts/tree-authoring-e2e.mjs \
  scripts/tree-multi-instance-e2e.mjs
git commit -m "feat(web): add accessible template-driven outline authoring"
```

---

### Task 15: Full verification, release evidence, and whole-branch security review

**Files:**
- Create: `scripts/tree-security-release-checks.mjs`, `scripts/security-license-allowlist.json`
- Modify: `docs/openapi.json`, `README.md`, `docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`
- Test: all existing and newly added suites/proof scripts

**Interfaces:**
- Consumes: all prior APIs, migration/retry commands, browser proofs, and the Global Constraints/Security/UX matrices.
- Produces: verified release notes and a review record containing commands/results, threat-matrix coverage, resolved findings, and rollback/retry evidence; no tokens, content, hidden labels, or host config in the record.

- [ ] **Step 1: Run all focused migration and security-negative suites together**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/exact-acl.test.ts src/templates/tree-policy.test.ts src/tree/claims.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.integration.test.ts src/tree/connection-invalidator.integration.test.ts src/tree/authoring.integration.test.ts src/tree/upgrade.integration.test.ts src/tree/restore.integration.test.ts src/tree/migration-policy.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/recipient-events.integration.test.ts src/distributed-rate-limit.integration.test.ts src/tree/lifecycle.integration.test.ts src/tree/activity-store.integration.test.ts src/observability.test.ts src/input-budgets.test.ts`

Expected: PASS with no skipped enabled integration case, including actual runtime-role privilege denials and two-authority erasure.

- [ ] **Step 2: Run reproducible supply-chain checks, full tests, typecheck, build, and API checks**

Run: `git diff --exit-code -- package.json package-lock.json && npm ci && npm audit --json`

Run: `node scripts/tree-security-release-checks.mjs`

Expected: no dependency manifest change or audit/license policy violation; the script uses the checked-in approved-license list (`MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `CC0-1.0`), inventories installed package metadata without adding a tool, and writes only sanitized results to the review evidence.

Run: `npm test`

Run: `npm run typecheck`

Run: `npm run build`

Run: `npm test -w flowdoc -- src/`

Run: `npm test -w @lexical-collab/web -- src/`

Expected: every workspace passes; no schema-1/2 or tree-history regression, TypeScript union leak, build artifact modification outside normal dist output, or API contract failure.

- [ ] **Step 3: Run migration and live browser/multi-instance verification from a clean stack**

Run: `npm run db:reset && DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate`

Run: `node scripts/tree-authoring-e2e.mjs`

Run: `npm run test:tree-multi`

Run: `node scripts/tree-mutation-revocation-e2e.mjs`

Run: `./node_modules/.bin/tsx scripts/tree-retention-worker.ts --dry-run`

Expected: repeatable clean migration through 0017, allowed/restricted/non-owner/keyboard/SSE/conflict/large-tree browser proofs pass; cross-instance events expose no versions/hidden policy or IDs; dropped wake-ups recover by 30-second reconciliation; retention dry-run counts only and writes nothing. Exercise migration and unrepresentable repair/grant-review retry after induced failure, lifecycle rollback/receipt checks and tombstone-led backup recovery. Stop stacks with existing cleanup commands and remove generated test data/processes; final `git status --short` shows only intended review/doc output.

- [ ] **Step 4: Perform the mandatory whole-branch security and accessibility review gate**

Use `superpowers:requesting-code-review` for a fresh reviewer over the complete diff and this plan’s five Review Focus items. Require explicit findings or approval for ACL deny-by-default/property coverage, independent grants, centralized REST/Hocuspocus coverage and no-IDOR paths, owner lockout/non-owner manage-tree, clone/upgrade/grant-review/restore privilege changes, migration non-widening/failure/recovery, hard expiry/fleet-wide revocation, recipient cursor/cache side channels, dev containment, redaction/cardinality, shared limits, finite retention/two-authority erasure/backup tombstones/actual DB-role privileges, dependency/license checks, XSS, and keyboard/focus/SSE behavior. Fix and rerun owning tests for every finding. Do not merge before approval; record evidence and resolved findings in the review file, and update OpenAPI/README only where verification exposed an inaccurate contract.

- [ ] **Step 5: Commit release evidence**

```bash
git add docs/openapi.json README.md scripts/tree-security-release-checks.mjs \
  scripts/security-license-allowlist.json \
  docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md
git commit -m "docs(tree): record blueprint verification and security review"
```
