# Standalone Template Tree Blueprints and Authoring Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship schema-3 standalone tree templates, canonical independent tree grants, non-widening legacy migration, exact per-node authorization, policy-driven authoring/current-pin history, secure collaboration and lifecycle behavior, and accessible outline editing without a new dependency.

**Architecture:** Validate a discriminated document/tree manifest union and compile selected placements once into flat Postgres nodes with stable content bonds. The central authorizer and non-widening migration gate ship before any confidential authoring/UI; every later read or mutation resolves the exact pin and canonical grant, derives complete ACL/policy, and uses the shared row-lock/event/snapshot path. Hocuspocus independently enforces expiry, generation, and byte limits; the outline consumes only recipient-appropriate server projections. Schema-1/2 document parsing and document policy remain unchanged.

**Tech Stack:** TypeScript, Express 5, Postgres/`pg`, existing JWT/dev-token auth, Hocuspocus 4.9, Yjs/Lexical, Redis, Vitest, React 19, native browser events/SSE, and existing Playwright/Docker proof scripts. No new package or package-manifest change.

**Spec:** `docs/superpowers/specs/2026-12-08-template-tree-blueprints-design.md` at `6742087d38a6ae523bdabb5df1c91b05aa224583`; history baseline: `docs/superpowers/specs/2026-12-08-tree-history-time-travel-design.md`; security clearance: `/private/var/folders/q3/dlgng8c97rx0z1whm31ltgn00000gn/T/opencode/security-clearance-final.md`

## Global Constraints

- **Standalone only/no inheritance:** every schema-3 manifest is complete and canonical, with `schema: 3`, `kind: "tree"`, and no `extends`, source, parent, lineage, subscription, merge, or alternate normalized form. Schema 1/2 stays document-only with unchanged normalization/hash behavior.
- **Mandatory explicit security fields:** publish requires ID/exact SemVer/defaultLocale/labels/the root/explicit template and root authoring/type content/placement key-type-children/optional `initial`/complete ACL maps. ACL precedence chooses one complete map: placement → section type → template default; omissions deny and maps never merge.
- **Canonical capabilities:** tree ACLs contain only `read`, `comment`, `edit`, `review`, `manage_tree`; `write` is a publish error directing the author to `edit`, never an alias. Every default/override grants owner `[read,comment,edit,review,manage_tree]`; non-owner `manage_tree` fails publication. No per-node ACL route or client-supplied policy/ACL/content descriptor exists.
- **Exact immutable pins:** runtime resolves exact ID, version, scope, and canonical hash; existing pins may be published or deprecated, new selections published only. Never substitute `latest`, a range/wildcard, another manifest, a snapshot, or the configured default for a missing/mismatched pin.
- **Canonical `AccessClaims.treeGrants[]`:** the only supported grant is `{treeId,bucket,prefix,role,nodeRoles?,nodeId?,documentId?}`. Both bindings absent means tree-wide; either present means section-scoped. There is one tree-wide grant **or** 1–8 distinct section entries per tree, never mixed/duplicated/conflicting/twin-bound forms. Exact tree ID/bucket/current key prefix and current attachment are mandatory.
- **Reserved owner is deliberately narrow:** a scoped `role: "owner"` is invalid, and literal `owner` in any nested or legacy `nodeRoles` array invalidates the whole token. Only an unbound tree-wide signed role owner activates the reserved all-capabilities guard. Document owner, content ownership, scoped/nested owner, foreign node roles, and unknown aliases never grant tree-wide `manage_tree`.
- **Scoped resources are not subtrees:** a bound grant selects exactly its current node/document and is ineligible for tree-wide projection, siblings, descendants, ancestors, other documents, or structural/history operations. Ancestors receive predicates-only base-role checks and are not returned. A scoped tree projection contains only the bound visible node, `rootId: null`, no parent/descendant rows/positions/global version/hidden counts.
- **N-section providers and expiry:** one array can select up to eight independently bound sections with compatible document scope; top-level `doc` is omitted, or must equal the selected entry’s `documentId`. Production tokens require the configured issuer/audience/accepted algorithm and valid `exp`, validate `nbf`/`iat` when present, and have lifetime ≤15 minutes. Admission, every REST check, and update verifies current authority; every authenticated socket closes at `min(verified exp, admission +15 minutes)`.
- **Built-ins and cloning:** configured fallback is exactly `FLOWDOC_DEFAULT_TREE_TEMPLATE = {"id":"flowdoc/default-tree","version":"1.0.0"}`. `flowdoc/owner-only-migration-template@1.0.0` is intentionally **not** the accepted identity: migration uses exactly `flowdoc/owner-only-migration-tree@1.0.0`. Clone is a deep one-time copy with new ID/SemVer/self-hash and no lineage. Both migration/default artifacts are standalone with compatible legacy mapping.
- **Central authorizer first:** `requireTreeContentAccess` is integrated inside `requireDocumentAccess`, with downstream helpers consuming its result. One versioned inventory covers actual Express routes, aliases and Hocuspocus hooks; omission/wrong wrapping yields `TreeAuthorizerCoverageIncomplete` readiness failure or default-deny. No tree/confidential UI ships before that gate.
- **Relocation is prohibited in v1:** every generic ID/collection/by-key/reserved move alias and source/destination lookup is included. A qualifying independent tree-wide owner attempting container move receives `409 TreeContainerMoveNotSupported`; other callers get `403 TreeForbidden`. Attached/retained content move uses central owner/manage, then returns `409 TreeContentMoveNotSupported` for a qualifying owner. Rejection copies no row, changes no key/bucket/epoch/history/room. Ordinary non-tree relocation cannot enter `.flowdoc-tree/` (`409 TreeNamespaceReserved`); reserved lookups return 404/listings exclude all internal content.
- **Non-widening migration:** compare old implied and proposed exact sets for every node over owner/four non-owner base roles/all legacy named roles and verified actor-specific assignments. Default is allowed only on exact equality, including visibility. Restricted trees become owner-only if that choice has zero gains; malformed/incomplete evidence is `unrepresentable` and unavailable. Broader adoption requires owner-only fresh diff preview and affirmative drift-checked approval.
- **Authoring and history boundaries:** root is required/immovable/undeletable; policy precedence is manifest baseline → type → placement → root/graph checks. Every real write authenticates owner `manage_tree`, validates `If-Match: "tree-N"`, locks `document_trees`, rechecks pin/policy/graph, and atomically writes nodes/content/history plus one event/snapshot. Removal detaches, does not directly delete content. Restore changes structure/order/labels/content bonds only under current pin/policy; no ACL/policy/pin/body/host replay.
- **Recipient-minimal history/delivery:** owner alone receives full unfiltered history/authoring/action/diff details. Non-owner projections omit global tree/activity versions, migration/upgrade diffs, hidden counts, and raw event cursors; scoped nodes return `rootId: null`. Hidden-only activity emits nothing; changed visible projections emit only version-free `tree.invalidated` with opaque expiring recipient cursors. Protected responses use `Cache-Control: private, no-store`.
- **Live mutation fencing:** every committed visibility-affecting structural/ACL/attachment/migration/grant mutation closes **all** current and retained content rooms for that tree on every instance. Durable head/cursor reconciliation runs every 30 seconds and after reconnect/gap; uncertainty closes affected rooms and pauses admission. Persistence rechecks expiry, attachment, and generation so late stores cannot pass a revocation epoch.
- **Canonical live payload limits:** aggregate inserted/replacement text is 64 KiB normalized UTF-8 across all targets per operation; encoded Yjs update is 256 KiB binary bytes per section/message; resulting live document is 16 MiB encoded state after merge. Server—not client estimates—checks actual received update/aggregate before decode/apply/store and rejects `413 YjsUpdateTooLarge`/`413 ReplacePayloadTooLarge`. Isolated post-merge validation rejects `409 DocumentSizeLimitExceeded` before broadcast/history/index/cache/revision. Generic response/rate/FlowDoc/HTTP limits are not substitutes.
- **Finite retention and erasure:** defaults/maxima are detached content 90/365 days, activity 365/3650, logs 30/90, metrics 90/365, backups 35/90, support bundles 7/30. Detachment/closure starts the original clock; snapshots older than activity retention cannot restore. Legal holds have scoped authority/reason and `reviewAfter <= now+90 days`; release resumes deadlines. Owner request plus independently authenticated privacy/service approval is mandatory for erasure; tombstones/backup ledger block revival and `409 TreeRestoreContentErased` precedes writes.
- **Activity-log privilege boundary:** runtime role has SELECT/INSERT only on snapshots/events/tombstones/corrections/receipts; direct UPDATE/DELETE/TRUNCATE/DDL fails. Only separate-role SECURITY DEFINER bounded expected-state functions destruct/redact with an atomic receipt. This is a transactional activity log, not hash-chained/tamper-evident/non-repudiation evidence.
- **Fixed structural/body budgets:** depth 16, section types 32, static placements/live nodes 128, ACL roles 50. Raw YAML/normalized manifest each ≤256 KiB, aliases disabled/YAML depth 64, en/ar only, labels ≤256 normalized UTF-8 bytes, instructions ≤4 KiB/locale, host config ≤16 KiB/depth 8, refs 1–64 base64url. All checks use normalized byte length before recursion/materialization where possible. Host refs are opaque host-issued ≥128-bit values, never URL/tree/node/ancestry/target-label forms.
- **Dev containment and observability:** production has no dev-token route or wildcard fallback. Dev mode is loopback-only in bind and socket peer checks unless explicit `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true`, and production refuses it regardless. Logs use a strict field allowlist; metrics use static low-cardinality enums, never IDs/labels/claims/configs/tokens/raw URLs/errors, including ID hashes. Support output uses the same sanitizer.
- **Abuse limits:** shared cross-instance rates are writes 60/minute/principal/document, comments 30/minute, search 60/minute, Replace All 5/minute, dev minting 10/minute/peer with 16 KiB body. Keys are short-lived and never metric labels. Comments/replies are ≤5,000 UTF-16 code units/20 KiB UTF-8 and quotes ≤2,000 units/8 KiB; threads/replies paginate at 50/100. Search query/replacement/snippet caps are 512 bytes/16 KiB/512 bytes, scans ≤2 MiB visible text with early stop at 2,000 matches, ≤1 MiB results, and two-second cancellable work budgets. Generic errors/authorized owner-policy details are ≤256 bytes/4 KiB; JSON responses 4 MiB, assets/renditions 10 MiB, FlowDoc exports 64 MiB, support bundles 16 MiB. Polling coalesces/staggers 0–500 ms, pauses hidden tabs, avoids overlap, and allows one poll/visible section/eight in flight per tree/tab.
- **No host-rendered sections here:** tasks/inbox/insights/events renderers, host fetching/proxying, host completion, and host authorization are a separate follow-up. Schema/storage may carry trusted-validator-approved host descriptors with null document IDs; this plan renders only label-only unavailable content and makes no host/provider call. Existing inline-anchor validation/cache clearing remains in scope solely to avoid host/ref disclosure.
- **No dependency or package change:** use existing modules only. `package.json` and `package-lock.json` stay unchanged; reproducible `npm ci`, pinned toolchain, dependency vulnerability and license checks are release gates.

## Security & Privacy

**Threat model.** Assets are structure/labels, content documents/history, ACLs/policy, signed grants, retained bonds, and activity/tombstone/receipt data. Actors are unauthenticated callers, independent tree owner, editor/viewer/commenter/reviewer, section-scoped grant holder, host, template author, migration/privacy service, and malicious client. Browser requests, updates, grants, manifests, labels, and host data are untrusted; exact registry rows and current DB state are authority, snapshots are audit data only. Trust boundaries are browser→REST/SSE/Hocuspocus, service→Postgres, registry→pin, migration issuer→diff, and visible descriptor→trusted host renderer. Host ACLs remain separate.

| Path | Required independent checks and disclosure rule |
| --- | --- |
| Create tree | Bucket/prefix write plus exact default/selected published standalone tree manifest; only owner receives placement map. Internal reserved-key creation is service-only. |
| Tree-wide `GET /tree` | Base scope + matching unbound tree grant + exact node read through ancestors. Owner gets versioning/policy/actions; non-owner gets only recipient-appropriate capabilities/projection. |
| Section-scoped tree/content | Exact node/document/tree/bucket/prefix/current attachment, parent predicate checks, and independent document policy. Only bound visible node/document is returned; `rootId: null`, no siblings/descendants/parent rows. |
| Comments/assets/search/history/export | Central document capability + matching grant/current attachment/ancestor capability, then existing schema-1/2 action policy. Hidden/detached/tombstoned targets reveal no rows/snippets/renditions/history/error details. |
| Generic document move | Classify trees through central path; tree-wide owner plus `manage_tree` required before deliberate `409` product rejection. Viewer/editor/document-owner-without-owner-grant gets generic `403`. Every alias/copy/reserved destination has the same no-side-effect guard. |
| Authoring/apply/restore | Unbound owner grant + reserved `manage_tree`, exact If-Match and current policy under lock. Scoped owner is impossible; unknown IDs become 404 only after owner check. |
| Hocuspocus | Fresh signature/scope/expiry/selected attachment and section read; without section edit force read-only. Measure actual bytes before decode/apply, isolated state after merge, and verify generation on every update/store. |
| SSE | Matching grant, recipient projection recomputation, owner detailed activity or non-owner visible-change-only `tree.invalidated`; opaque cursor, 250 ms coalescing, 0–500 ms initial jitter, no hidden timing/count/version leaks. |
| Privacy/retention | Owner request + independently authenticated administrator approval; legal holds and live references rechecked in DB transaction. Direct erased access is generic unavailable; authorized restore yields canonical `TreeRestoreContentErased`. |

Security-negative tests are owned inline: malicious manifests/grants in Tasks 1–2; ACL substitution in Task 5; central IDOR/aliases in Task 6; migration disclosure in Task 7; policy bypass in Task 8; restore/recipient leakage in Task 9; expiry/revocation/hostile bytes in Task 10; lifecycle/dev/log/abuse boundaries in Task 11; UI/XSS/forgery in Task 12. Task 13 repeats them as release gates.

## UX Acceptance

- Only server-returned `manage_tree` enables structure/history. Every add/rename/move/delete control follows returned `addChildren`, `addOptions`, `actions`, and closed `removeReason` values; required/root/forbidden/protected/count/promotion restrictions are visible with clear reasons. Non-owner and scoped viewers never receive synthetic admin policy.
- Add child/sibling offers only valid types/placements. Rename commits on Enter/cancels on Escape. Drag has Move up/down, Indent, Outdent, and parent-picker equivalents; focus remains visible and returns after apply/removal/delete. Confirmations are focus-trapped with exact subtree or promoted-child counts and configured retention copy (default 90 days). Recovery restores structure within retention; erased/expired content has no restore action and is not “undo.”
- Scoped N-section views present only authorized sections in provider order and make no request for unbound siblings/descendants. Larger sets require separate bounded tokens; no global-version or parent-context flash occurs. Owners with independent tree-wide grants can open full authoring/history separately.
- Loading, empty, offline/error, denied, stale-version, migration-required, migration-unrepresentable, payload-limit, and erased states have actionable bounded copy. Stale mutations refresh instead of replaying; migration retry copy says 30 seconds, while unrepresentable requests reviewed repair without retry promises.
- Owner-only migration explains its non-public state. Grant review shows exact target and gained/lost principal capabilities only to the owner, requires fresh affirmative approval, handles diff drift, and invalidates old providers. Approval cannot be bypassed through ordinary same-ID upgrades or old-history ACL replay.
- Restore confirmation says: “Structure, order, and labels will change. Section content and the current template's permissions are not replaced with historical values. Re-added sections receive access from the current template.” Older web builds that cannot handle content descriptors and nullable document IDs do not open host-containing trees.
- At 128 nodes/many tabs, SSE refresh preserves valid selection/scroll and stable outer editor keys. Each mutation supplies a local monotonically increasing `authorizationGeneration` (not hidden tree version) that discards revoked providers, resolved refs and late creates without a full-page remount/scroll jump. Keyboard and two-tab browser proofs cover allowed, restricted, scoped non-owner, expiry, migration, and recovery scenarios.

## Review Focus

1. **Scoped/nested credentials become reserved owner or cross-resource grants.** Expected: only an unbound signed tree-wide owner gets all; mixed forms/twins/foreign bindings reject/deny without unions or ancestor/subtree leaks. Tasks 2, 5, 6 pin the normative grant matrix and N-section/direct-IDOR cases.
2. **A missed route or move alias discloses/moves protected content.** Expected: readiness/default-deny for inventory omissions and a role-dependent 403/409 with zero row/key/history/room effects on every move alias. Task 6 exercises actual router/hooks and every direct/by-key/reserved/retained ID path before any authoring/UI exists.
3. **Migration silently widens historical access.** Expected: default only on exact principal-grid equality; otherwise indefinite owner-only access, or unavailable unrepresentable data, until a fresh affirmative diff approval. Task 7 proves gained/lost cells across REST/comments/assets/history/search/SSE/Hocuspocus and all retry/unrepresentable paths.
4. **Policy/owner lockout or restore bypasses current authority.** Expected: owner can administer without a structural bypass, while add/rename/move/remove follows exact policy and restore keeps current pin/bonds. Tasks 8–9 test every denial, stale/no-op/rollback, changed-template conflict, recipient-safe history, and content/ACL non-replay.
5. **Live/resource pressure leaves stale access, corruption, or sensitive residue.** Expected: verified expiry/all-instance invalidation/stale-store fencing, isolated 16 MiB checks preserving prior state, finite erasure/tombstone recovery, sanitized bounded observability. Tasks 10–11 test dropped notifications, hostile bytes, stale stores, erasure/backup revival, and runtime-role/log/rate limits. Task 13 makes them release gates.

---

## File Structure

### Created server modules, migrations, and operational scripts

- `migrations/0016_template_tree_blueprints.sql` / `.down.sql`: pins/migration states, nullable content pointers/descriptors/provenance, retained content markers, unique bonds/locations, and expanded snapshot-source vocabulary. Down is only a pre-cutover/test rollback, never an ACL rollback.
- `migrations/0017_tree_lifecycle_security.sql` / `.down.sql`: deadlines/holds/tombstones/corrections/receipts, reverse references, actual-role privileges/triggers, and controlled administrative functions.
- `packages/server/src/templates/tree-manifest.ts`: canonical schema-3 types, structural/security limits, full standalone parser and graph/content validation.
- `packages/server/src/templates/default-tree.ts`: default and owner-only migration manifests, config parser, built-in publication/readiness checks.
- `packages/server/src/templates/clone.ts`: independent deep clone/reparse/self-hash, no lineage.
- `packages/server/src/templates/tree-loader.ts`: exact scoped/pinned/deprecated-aware tree/nested-document load and hash verification.
- `packages/server/src/templates/tree-compile.ts`: include/exclude normalization and deterministic placement-to-flat-node compilation.
- `packages/server/src/templates/exact-acl.ts`: complete-map selection and exact / predicate-only capability resolution.
- `packages/server/src/templates/tree-policy.ts`: effective policy, add options/actions, graph and command/final-state checks.
- `packages/server/src/tree/claims.ts`: sole canonical `treeGrants[]` parser and exact grant selection/binding/conflict utilities.
- `packages/server/src/tree/content-access.ts`: attachment/ancestor/pin/migration lookup and central document+grant authorizer shared with collaboration.
- `packages/server/src/tree/route-coverage.ts`: actual route/alias/hook inventory, readiness comparison, unlisted-route denial.
- `packages/server/src/tree/document-move-policy.ts`: generic relocation classification, reserved namespace/lookup filtering, and role/outcome/no-side-effect guards.
- `packages/server/src/tree/instantiate.ts`: strict tree-create parsing and transactional container/content/node/history/version-1 writes.
- `packages/server/src/tree/authoring.ts`, `authoring-routes.ts`: add/rename/remove/extended-move commands, strict bodies/ETags/errors, atomic content/node/audit writes.
- `packages/server/src/tree/migration-policy.ts`, `migration.ts`, `migration-gate.ts`, `migration-grants.ts`: finite principal diff/evidence/hash, non-widening target choice, cutover/retry states, and owner-only grant preview/approval.
- `packages/server/src/tree/recipient-events.ts`: tree-wide/scoped projections, recipient ETags, visible-change suppression, opaque cursor/coalescing.
- `packages/server/src/tree/template-upgrade.ts`, `upgrade.ts`: deterministic same-ID preview/apply, whole-map diffs and final graph validation.
- `packages/server/src/tree/connection-invalidator.ts`: per-connection hard expiry/generation, all-instance all-tree room invalidation, reconciliation/admission pause, stale-store fence.
- `packages/server/src/tree/collaboration-limits.ts`: authoritative actual-byte guards and isolated candidate post-merge size checks.
- `packages/server/src/tree/lifecycle.ts`, `privacy.ts`, `privacy-routes.ts`, `activity-store.ts`: finite schedules/holds, reference-aware GC, two-authority erasure, tombstones/backup ledger, activity permissions/receipts.
- `packages/server/src/tree/recipient-events.ts`: recipient-safe current/history stream projections. `packages/server/src/observability.ts`, `distributed-rate-limit.ts`, `input-budgets.ts`: sanitized logs, shared short-lived HMAC rate keys, byte/result/pagination/work bounds.
- `packages/server/src/auth-request.ts`: base REST token/location/scope extraction so central authorization composes without import cycles or alternate authority.
- `scripts/flowdoc-tree-template-clone.ts`, `migrate-tree-templates.ts`, `tree-retention-worker.ts`: standalone clone, resumable cutover/grant approval operations, and bounded lifecycle/backup checks with sanitized output.
- `scripts/tree-security-release-checks.mjs`, `scripts/security-license-allowlist.json`: installed dependency vulnerability/license inventory using existing tools only.

### Modified server modules

- `packages/server/src/templates/types.ts`, `validate.ts`: document/tree discriminated union; unchanged schema-1/2 normalization.
- `packages/server/src/templates/instantiate.ts`, `policy.ts`, `checks.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `lock.ts`, `access.ts`, `routes.ts`, `authoring.ts`, `db.ts`: accept only `DocumentTemplateManifest` in document workflows, summarize tree placements separately, and load exact pins.
- `packages/server/src/auth-types.ts`, `auth-jwt.ts`, `auth.ts`, `api.ts`: canonical grant storage/verification, max 15-minute tokens, central content authorization, default/custom tree create dispatch, relocation hooks.
- `packages/server/src/db.ts`, `history.ts`, `history-db.ts`, `bucket-listing.ts`: transaction-client document/history insertion, ownership/reserved keys, and internal-content listing exclusion.
- `packages/server/src/collab.ts`, `document-persistence.ts`, `document-state.ts`, `room-reconciliation.ts`: central grant/attachment/generation admission, expiry/update fences, actual-byte and isolated resulting-state handling.
- `packages/server/src/tree/types.ts`, `visibility.ts`, `tree-db.ts`: content/provenance/pin/capability/action DTOs and exact/predicate/scoped/legacy modes.
- `packages/server/src/tree/move.ts`: current template policy instead of owner-only unrestricted move.
- `packages/server/src/tree/snapshot.ts`, `version-writer.ts`, `history.ts`, `restore.ts`, `delete-policy.ts`: schema-1 dual-read/schema-2 audit, extended diffs/history, current-pin restore/content/tombstone checks, retained-marker deletion protection.
- `packages/server/src/tree/routes.ts`, `event-stream.ts`, `event-hub.ts`, `event-bus.ts`: selected claims, recipient-safe projection/cursor delivery and durable head reconciliation.
- `packages/server/src/env.ts`, `readiness.ts`, `index.ts`, `metrics.ts`, `rate-limit.ts`, `comments-db.ts`, `flowdoc-routes.ts`, `host-anchor-node.ts`: exact config/readiness, dev containment, sanitized low-cardinality operations, bounded inputs/results and host ref validation.
- `docs/openapi.json`, `README.md`, `.env.example`: canonical grant/create/move/authoring/upgrade/history/privacy/error contracts, retention config, and operational commands; package manifests untouched.

### Web, React, and proof files

- `apps/web/src/treeAuthoring/model.ts`: pure action/grant-scoped projections, move targets, provider/token planning, SSE selection/scroll preservation.
- `apps/web/src/treeAuthoring/TreeOutline.tsx`, `useTreeAuthoring.ts`: memoized rows, add/inline rename/drag/keyboard/delete and conflict/migration handling.
- `apps/web/src/treeAuthoring/RemoveNodeDialog.tsx`, `GrantReviewDialog.tsx`: accessible retention/removal and affirmative migration grant review.
- `apps/web/src/api.ts`, `tree.ts`, `pages/TreePage.tsx`, `TreeHistoryPanel.tsx`, `tree-events.ts`: canonical provider grants and capabilities/actions/schema-2/recipient APIs, unavailable states, history/restore copy, opaque SSE cursor handling.
- `apps/web/src/styles.css`: focus/disabled/reason/dialog/live-region/large-outline layouts.
- `packages/react/src/CollaborativeEditor.tsx`, `collaboration-limits.ts`, `types.ts`, `anchors/types.ts`, `HostAnchorContext.tsx`, `HostAnchorNode.tsx`, `HostAnchorPlugin.tsx`: client preflight (defense in depth), generation-bound provider/ref cache and late-create cancellation/generic fallback.
- `scripts/tree-authoring-e2e.mjs`: owner allowed/restricted, scoped N-section/non-owner, keyboard/focus/SSE/stale/migration/privacy/128-node browser proof.
- `scripts/tree-collaboration-security-e2e.mjs`: two-instance expiry/mutation/dropped-notification/stale-store and exact-byte/post-merge integrity proof.
- `scripts/tree-multi-instance-e2e.mjs`: updated canonical signed-grant/recipient/history fixtures and cross-instance delivery.
- `docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`: final verification and review evidence with sensitive fields removed.

---

### Task 1: Canonical schema-3 standalone manifest and fail-closed publication

**Files:**
- Create: `packages/server/src/templates/tree-manifest.ts`, `tree-manifest.test.ts`
- Modify: `packages/server/src/templates/types.ts`, `validate.ts`, `authoring.ts`, `routes.ts`, `instantiate.ts`, `policy.ts`, `checks.ts`, `requirements.ts`, `reviews.ts`, `restore.ts`, `lock.ts`, `access.ts`, `db.ts`, `collab.ts`
- Modify: `packages/server/src/templates/validate.test.ts`, `authoring.test.ts`, `routes.test.ts`, `instantiate.test.ts`, `policy.test.ts`, `packages/server/src/collab-config.test.ts`

**Interfaces:**
- Produces: `DocumentTemplateManifest = Schema1DocumentTemplateManifest | Schema2DocumentTemplateManifest`; `TemplateManifest = DocumentTemplateManifest | TreeTemplateManifest`. All block/workflow helpers accept only the document union; `templateManifestHash` accepts the full union without rule changes.
- Produces:

```typescript
export type TreeAuthoringPolicy = {
  presence: 'required' | 'optional'; removal: 'subtree' | 'promote' | 'forbid';
  addChildren: 'any' | 'none' | string[]; minChildren: number;
  maxChildren: number | null; renamable: boolean;
  movable: {reorder: boolean; reparent: boolean};
};
export type TreeContentDescriptor =
  | {kind: 'document'; template?: {id: string; version: string}}
  | {kind: 'host'; hostType: string; hostConfig: Record<string, unknown>;
     hostRoleExpectations?: {read?: string[]; edit?: string[]}};
export type TreeTemplateManifest = {
  schema: 3; kind: 'tree'; id: string; version: string; defaultLocale: string;
  label: LocalizedText; instructions?: LocalizedText;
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
```

- Validation failures use path-qualified `TemplateValidationError` without rejected values. Unknown fields include `extends`, source/lineage/ACL aliases and alternate grant forms. Host validation uses a trusted injected registry, deny-all by default.

- [ ] **Step 1: Write failing schema, semantic, and hostile-input tests**

Cover valid manifest/root/type/nested document/host fixtures and schema/kind/summary matrix. Table-test every mandatory omission, unknown field/role/capability/`write`, incomplete owner at every ACL level, non-owner `manage_tree`, duplicate placement/type IDs, missing root/duplicate YAML roots, cycles, missing/unknown types, unreachable types, invalid presence/initial/movable/removal/min/max/root rules, required under optional, impossible initial selections, nested schema 3, invalid legacy mapping, host allowlist/config failures. Reject inheritance/source fields, arbitrary locales, duplicate grants aliases, controls/rejected-value echo. Pin 16/32/128/50 and one-over boundaries; 256 KiB manifests, YAML aliases/depth 64, 256-byte labels/multibyte cases, 4 KiB instructions, 16 KiB/depth-8 config, 64-char base64url refs. Prove schema-1/2 normalized output/hash is unchanged and tree summaries count required/optional placements, not blocks.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/authoring.test.ts src/templates/validate.test.ts src/templates/routes.test.ts`

Expected: FAIL because the schema-3 parser/union does not exist; any schema-1/2 failure is a regression to fix without changing old expectations.

- [ ] **Step 3: Implement the canonical parser and document-consumer narrowing**

Enforce normalized-byte/YAML limits before recursive materialization; then parse one standalone representation, complete template/root policy, complete ACL maps with exact ordered capabilities/no implication, root invariants, graph reachability through static and `addChildren` edges, initial include combinations, required ancestry/counts/budgets, and trusted host/document descriptors. Read security ACL/policy only after shape/graph validation. Branch registry summary by kind and narrow every document workflow/helper; schema-3 input to `buildTemplateState` is both a type exclusion and runtime error.

- [ ] **Step 4: Run new and legacy tests to verify pass**

Run: `npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/templates/authoring.test.ts src/templates/validate.test.ts src/templates/routes.test.ts src/templates/instantiate.test.ts src/templates/policy.test.ts src/collab-config.test.ts`

Expected: PASS with no alternate normalized manifest or schema-1/2 drift.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates packages/server/src/collab.ts packages/server/src/collab-config.test.ts
git commit -m "feat(templates): validate canonical standalone tree manifests"
```

---

### Task 2: Canonical scoped/tree-wide grants and 15-minute tokens

**Files:**
- Create: `packages/server/src/tree/claims.ts`, `claims.test.ts`
- Modify: `packages/server/src/auth-types.ts`, `auth-jwt.ts`, `auth.ts`, `auth.test.ts`, `api.ts` dev-token parser, `packages/server/src/tree/types.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeGrant = {
  treeId: string; bucket: string; prefix: string; role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  nodeId?: string; documentId?: string; // both absent = tree-wide
};
export type TreeGrantBinding = {nodeId?: string; documentId?: string};
export type TreeResource = {
  treeId: string; bucket: string; key: string;
  nodeId?: string; documentId?: string;
};
export type TreeClaims = {
  role: DocumentRole; nodeRoles?: Record<string, string[]>;
  scope: 'tree-wide' | 'section'; binding: TreeGrantBinding;
};
export const TREE_GRANT_LIMITS = {
  grants: 8, grantsBytes: 65_536, nodes: 64, rolesPerNode: 32,
  nodeIdLength: 200, nodeRolesBytes: 16_384, maxTokenSeconds: 900,
} as const;
export function parseTreeGrants(value: unknown): TreeGrant[] | undefined;
export function parseNodeRoleGrants(value: unknown): Record<string, string[]> | undefined;
export function toTreeClaims(claims: AccessClaims, resource: TreeResource): TreeClaims | null;
export function isReservedTreeOwner(claims: TreeClaims): boolean;
```

- `toTreeClaims` consumes the DB-loaded current tree location and attachment rather than request-supplied resource identity, enforces exact bucket/current-prefix and attachment matching, and returns no claims when selection/matching/attachment conflicts exist.
- Production `AccessClaims.treeGrants` is the only schema-3 grant input; optional top-level `nodeRoles` is pre-cutover legacy only. The dev wildcard synthesizes resource-local owner only after loopback + central-coverage checks, never in production.

- [ ] **Step 1: Write failing canonical parser, conflict, and provider-selection tests**

Test only the canonical array with optional nodeId/documentId; aliases, mixed tree-wide/section forms, repeated tree-wide, repeated node/document binding with different role/bucket/prefix, nine entries, twin node-only/document-only forms resolving to one attachment, and truncated values all reject. Reject scoped role owner and literal owner in every nested/legacy nodeRoles array, duplicate roles, invalid types/slugs/UUID/bucket/prefix/control characters, and 65 role-bearing IDs/33 roles/oversize arrays. Foreign bound-node assignments grant nothing and cannot fall back to base-owner/tree-wide behavior. Pin 64 KiB treeGrants/16 KiB roles and 200-code-unit IDs. Verify lifetime over 900 seconds fails, missing/invalid `exp` and invalid present `nbf`/`iat` reject, and wrong issuer/audience/algorithm rejects. Cover one unbound grant selecting tree-wide owner versus scoped roles never elevating; exact binding versus sibling/descendant/ancestor/detachment/tombstone/prefix move denial, top-level doc mismatch, and eight-section N-provider with compatible `.flowdoc-tree/<tree>/` document scope another ninth requiring another token. Assert the dev parser applies identical grant/node-role validation without creating production authority.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test -w @lexical-collab/server -- src/tree/claims.test.ts src/auth.test.ts`

Expected: FAIL because canonical scoped grants, conflict rules and expiry bounds are absent.

- [ ] **Step 3: Implement one strict parser and resource-specific selector**

Parse own properties into null-prototype-safe normalized structures and reject unknown forms before issuing claims. Enforce one scope form per tree, unique bindings and owner/node role rules without any union/first-match. `toTreeClaims` uses exact current tree resource location; both bindings must match one current attachment, and node-only/document-only matches to the same attachment conflict at resolution rather than being selected. Bind scoped node roles only to the bound node; foreign/missing grants return null. Production verification enforces issuer/audience/algorithm and maximum 15-minute expiry independent of document policy role.

- [ ] **Step 4: Run claims and legacy auth tests to verify pass**

Run: `npm test -w @lexical-collab/server -- src/tree/claims.test.ts src/auth.test.ts src/auth-jwt-mode.test.ts`

Expected: PASS, including content owner/tree viewer independence and unchanged ordinary non-tree document verification.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/claims.ts packages/server/src/tree/claims.test.ts \
  packages/server/src/tree/types.ts packages/server/src/auth-types.ts \
  packages/server/src/auth-jwt.ts packages/server/src/auth.ts packages/server/src/auth.test.ts \
  packages/server/src/auth-jwt-mode.test.ts packages/server/src/api.ts
git commit -m "feat(auth): add canonical scoped and tree-wide grants"
```

---

### Task 3: Built-in defaults, exact configuration, and clone one-time copy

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
export function readDefaultTreeTemplate(value?: string): TreeTemplateRef;
export function cloneTreeManifest(source: TreeTemplateManifest, identity: TreeTemplateRef): TreeTemplateManifest;
export async function ensureBuiltInTreeTemplates(): Promise<{
  defaultTree: TemplateRecord; ownerOnlyMigrationTree: TemplateRecord;
}>;
export async function loadExactTreeTemplate(input: {
  pin: TreeTemplatePin; bucket: string; db?: Queryable;
  selection: 'new-instance' | 'existing-pin';
}): Promise<{record: TemplateRecord; manifest: TreeTemplateManifest}>;
```

- Readiness check name is `defaultTreeTemplate`; unset config uses only `flowdoc/default-tree@1.0.0`, while configured value must be exactly two-key JSON `{id,version}`. Clone CLI is `./node_modules/.bin/tsx scripts/flowdoc-tree-template-clone.ts --id <id> --version <semver> --output <path>`.

- [ ] **Step 1: Write failing default/config/clone/loader tests**

Assert default’s five roles/add-any/rename/move/subtree baseline and owner migration’s single complete owner entry, both with required immovable root, document type and matching root/document legacy mapping. Reject malformed/extra/missing JSON keys, blank IDs, ranges/`latest`/wildcards, and configured missing/deprecated/wrong-kind/hash-mismatched defaults without fallback. Loader accepts published new selections and published/deprecated existing pins, but never wrong scope/hash/kind/latest. Clone proves full independent deep value/self-hash/new identity and no source pointer; editing one clone never changes source/sibling/pins, later default publication changes no clone/tree, and unknown lineage fields fail Task 1 validation.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/default-tree.test.ts src/templates/clone.test.ts src/templates/tree-loader.test.ts src/templates/db.test.ts src/readiness.test.ts`

Expected: FAIL because the built-ins/exact loader/clone workflow do not exist.

- [ ] **Step 3: Implement built-ins, readiness and independent clone**

Publish both standalone artifacts idempotently as deployment-scoped after migrations and before creation/migration traffic. Validate custom default independently as an exact published schema-3 row/canonical hash and always verify owner migration’s own built-in hash. Use `structuredClone` + `parseTreeTemplateManifest` with no source relationship or alternate clone validator. Existing document-template publication/identity behavior stays unchanged.

- [ ] **Step 4: Run tests to verify pass**

Run: `npm test -w @lexical-collab/server -- src/templates/default-tree.test.ts src/templates/clone.test.ts src/templates/tree-loader.test.ts src/templates/db.test.ts src/readiness.test.ts src/templates/tree-manifest.test.ts`

Expected: PASS; config affects only later creates and never existing pins/clones.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/default-tree.ts packages/server/src/templates/default-tree.test.ts \
  packages/server/src/templates/clone.ts packages/server/src/templates/clone.test.ts \
  packages/server/src/templates/tree-loader.ts packages/server/src/templates/tree-loader.test.ts \
  packages/server/src/templates/db.ts packages/server/src/templates/db.test.ts \
  packages/server/src/env.ts packages/server/src/readiness.ts packages/server/src/readiness.test.ts \
  packages/server/src/index.ts scripts/flowdoc-tree-template-clone.ts .env.example
git commit -m "feat(templates): add exact tree defaults and standalone cloning"
```

---

### Task 4: Compiler and transactional tree instantiation

**Files:**
- Create: `migrations/0016_template_tree_blueprints.sql`, `.down.sql`, `packages/server/src/templates/tree-compile.ts`, `tree-compile.test.ts`, `packages/server/src/tree/instantiate.ts`, `instantiate.test.ts`, `instantiate.integration.test.ts`
- Modify: `packages/server/src/tree/types.ts`, `tree-db.ts`, `snapshot.ts`, `version-writer.ts`, `test-fixtures.ts`, `schema.integration.test.ts`, `packages/server/src/api.ts`, `db.ts`, `history.ts`, `history-db.ts`, `bucket-listing.ts`, `migrations.test.ts`
- Modify: `packages/server/src/templates/create-http.test.ts`, `create.test.ts`, `packages/server/src/bucket-listing.test.ts`

**Interfaces:**
- Produces additive tree pin/provenance/content fields and retained marker `document_tree_content(content_document_id,tree_document_id,created_at)`, plus `pending/running/complete/failed/unrepresentable` migration states; pre-cutover null is the only legacy state.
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
  manifest: TreeTemplateManifest; includePlacements?: string[]; excludePlacements?: string[];
  locale?: string; nestedTemplates: ReadonlyMap<string, TreeTemplatePin>;
  createId(kind: 'node' | 'document'): string;
}): {rootId: string; nodes: CompiledTreeNode[]; placementMap: Record<string, string>};
export async function instantiateTree(input: {
  id: string; bucket: string; key: string; title: string;
  owner: Actor; actor: Actor; template: TemplateRecord; locale?: string;
  includePlacements?: string[]; excludePlacements?: string[];
  hostRegistry?: TreeHostRegistry; bus: TreeEventBus;
}): Promise<{document: DocumentSummary; treeVersion: 1; rootId: string;
  template: TreeTemplatePin; placementMap: Record<string, string>}>;
```

- Create-reference errors: ID without version `422 TreeTemplateVersionRequired`; version-only/latest/ranges/wrong kind/tree-only fields on document templates `422 TreeTemplateReferenceInvalid`. Internal `.flowdoc-tree/<tree>/<node>` keys are service-only; Task 6 protects generic relocation/lookups.

- [ ] **Step 1: Write failing compile, schema, ownership, and transaction tests**

Assert required/optional included/omitted descendants, root-first deterministic ordering/contiguous positions, unique random IDs independent of placement keys, localized labels/nested exact hash or intentional null, host null ID, owner placement map, selection conflict/idempotency and root invariants. Schema tests pin nullable content invariants, unique bonds/root/sibling positions, migration-state/source values and idempotent forward/pre-cutover down migration. Creation tests distinguish `kind: "tree"` default selection, explicit schema-3 pins, schema-1/2 kind mismatches, and unchanged ordinary creation when kind and template are both absent. Instantiate asserts exact default/custom pin later-only selection, one owner-owned doc per included document placement, reserved key/title at creation, actual caller history actor/nested seed/history, no ordinary listing, and one instantiate event/version/snapshot. Inject every document/key/history/node/event failure and assert complete rollback/no orphan. Initial snapshots may use the storage-compatible schema-1 writer temporarily; Task 9 updates all new templated snapshots to schema 2.

- [ ] **Step 2: Apply migration and run tests to verify failure**

Run: `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate && TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-compile.test.ts src/tree/instantiate.test.ts src/tree/instantiate.integration.test.ts src/tree/schema.integration.test.ts src/templates/create-http.test.ts`

Expected: FAIL because the schema/compiler/transactional create path is absent.

- [ ] **Step 3: Implement flat compilation and one-transaction creation**

Normalize selections before writes; resolve selected tree/nested documents exactly in scope and reject schema-3 nesting. Revalidate hosts, then create container and included content documents with tree-owner ownership, reserved keys, initial label title, actual caller history, retained markers, flat root-first nodes, pin, event and initial snapshot on one client; publish only after commit. Preserve ordinary untemplated document creation and schema-1/2 compilation, while every explicitly named template now uses an exact version.

- [ ] **Step 4: Run compiler, schema, creation and rollback tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-compile.test.ts src/tree/instantiate.test.ts src/tree/instantiate.integration.test.ts src/tree/schema.integration.test.ts src/templates/create-http.test.ts src/templates/create.test.ts src/bucket-listing.test.ts src/migrations.test.ts`

Expected: PASS with no partial container/doc/key/history/audit rows after induced failures.

- [ ] **Step 5: Commit**

```bash
git add migrations/0016_template_tree_blueprints.sql migrations/0016_template_tree_blueprints.down.sql \
  packages/server/src/templates/tree-compile.ts packages/server/src/templates/tree-compile.test.ts \
  packages/server/src/tree/instantiate.ts packages/server/src/tree/instantiate.test.ts \
  packages/server/src/tree/instantiate.integration.test.ts packages/server/src/tree/types.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/snapshot.ts \
  packages/server/src/tree/version-writer.ts packages/server/src/tree/test-fixtures.ts \
  packages/server/src/tree/schema.integration.test.ts packages/server/src/api.ts \
  packages/server/src/db.ts packages/server/src/history.ts packages/server/src/history-db.ts \
  packages/server/src/bucket-listing.ts packages/server/src/migrations.test.ts \
  packages/server/src/templates/create-http.test.ts packages/server/src/templates/create.test.ts
git commit -m "feat(tree): instantiate flat trees from standalone blueprints"
```

---

### Task 5: Exact ACL resolution and scoped visibility projection

**Files:**
- Create: `packages/server/src/templates/exact-acl.ts`, `exact-acl.test.ts`
- Modify: `packages/server/src/tree/visibility.ts`, `visibility.test.ts`, `tree-db.ts`, `tree-db.integration.test.ts`, `types.ts`, `routes.ts`, `routes.test.ts`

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
  ancestorPredicate?: boolean;
}): Set<TreeCapability>;
export function filterTree(input: {
  documentId: string; treeVersion: number; rows: readonly TreeNodeRow[];
  claims: TreeClaims; capabilityMode: 'legacy-implied' | 'template-exact';
}): TreeSnapshot;
```

- `isReservedTreeOwner` (Task 2) alone activates all capabilities in exact mode. Legacy fixtures use old implied resolver only with pre-cutover mode. Ancestor predicate evaluation uses only the selected base grant role against the selected ancestor map, never bound `nodeRoles`, and never returns ancestor authority. Scoped projection returns only its visible bound node with `rootId: null`.

- [ ] **Step 1: Write failing exact-map/property and scoped-projection tests**

Property-test placement/type/default whole-map selection and omitted-role/capability denial. Exact `[edit]` yields only edit and no read; `[read,edit]` no comment; comment/review alone no read; implication expansion never runs. Owner maps are publish-validated elsewhere, while only unbound signed reserved owner gets all despite corrupt stored ACL. Test parent intersection cannot widen and child cannot see beneath read-denied ancestor, hidden subtree/position/config/history data omission, visible reindex. Scoped grant proves base-role parent predicate denial cannot be repaired by bound node roles; successful response contains only target descriptor/no parent/sibling/descendant/position/version/hidden count. Undeclared non-owner nested role names remain inert with no base-owner fallback. Parallel schema-1/2 legacy edit/comment/review implication fixtures and non-tree document behavior remain green.

- [ ] **Step 2: Run tests to verify failure**

Run: `npm test -w @lexical-collab/server -- src/templates/exact-acl.test.ts src/tree/visibility.test.ts src/tree/routes.test.ts`

Expected: FAIL because exact/scoped modes are not implemented.

- [ ] **Step 3: Implement exact resolution and projection mode**

Use own-property map lookups and literal base/nested grant capabilities only at the target; reserved owner bypass only from Task 2. Explicitly propagate exact versus legacy mode—never infer from request or snapshot schema. `tree-db` loads current pin and selects complete maps before filtering, returning only allowed visible content/provenance/capability DTOs. Scoped projections intentionally omit ancestors after predicate checks and never offer structural policy.

- [ ] **Step 4: Run exact, legacy and integration tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/exact-acl.test.ts src/tree/visibility.test.ts src/tree/tree-db.integration.test.ts src/tree/routes.test.ts`

Expected: PASS, with nested scalar capabilities and no reserved-owner or subtree widening.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/exact-acl.ts packages/server/src/templates/exact-acl.test.ts \
  packages/server/src/tree/visibility.ts packages/server/src/tree/visibility.test.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/tree-db.integration.test.ts \
  packages/server/src/tree/types.ts packages/server/src/tree/routes.ts \
  packages/server/src/tree/routes.test.ts
git commit -m "feat(tree): resolve exact node ACLs and scoped visibility"
```

---

### Task 6: Central authorizer, exhaustive route/hook coverage, and move prohibition

**Files:**
- Create: `packages/server/src/auth-request.ts`, `packages/server/src/tree/content-access.ts`, `content-access.test.ts`, `content-access.integration.test.ts`, `route-coverage.ts`, `route-coverage.test.ts`, `route-coverage.integration.test.ts`, `document-move-policy.ts`, `document-move-policy.integration.test.ts`
- Modify: `packages/server/src/auth.ts`, `api.ts`, `templates/access.ts`, `templates/routes.ts`, `flowdoc-routes.ts`, `collab.ts`, `bucket-listing.ts`, `tree/routes.ts`, `event-stream.ts`, `event-hub.ts`, `readiness.ts`, `index.ts`, `packages/server/src/host-anchor-node.ts`, `host-anchor-node.test.ts`

**Interfaces:**
- Produces:

```typescript
export async function authorizeCurrentTreeContent(input: {
  claims: AccessClaims; documentId: string;
  location: {id: string; bucket: string; key: string}; capability: Capability;
  binding?: TreeGrantBinding;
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
): void; // TreeAuthorizerCoverageIncomplete on omission/mismatch
export async function assertGenericDocumentMoveAllowed(input: {
  req: Request; sourceDocumentId: string; destinationBucket: string; destinationKey: string;
}): Promise<void>; // non-tree only; all tree participants reject without side effects
```

- Mapping is independent document `read→read`, `comment→comment`, `write→edit`, `review→review`, `owner→manage_tree`, followed by existing schema-1/2 action policy. Content-narrowed tokens skip redundant container base-scope lookup only, never grant/attachment checks. Central classification supports retained/tombstoned lookup without reopening direct content.
- Required route matrix includes generic `POST /api/documents/:id/move`, all collection/by-key aliases/source-destination namespace/reserved lookup routes, metadata/direct lookup, Hocuspocus authenticate/read/load/update/store/disconnect, comments/replies, assets/renditions, requirements/reviews/locks/workflow/blocks, Markdown/translations/history/FlowDoc/staging, search/debug/support/cache, tree/SSE/host resets and dev minting; dev-only routes wrap or disappear in production.

- [ ] **Step 1: Write failing inventory, direct-IDOR and move-outcome tests**

Start an actual second server with each wrapper/inventory row removed and require readiness failure or complete denial—no source-string-only test. Cover all row categories with learned IDs from comments/anchors/errors/history/staging/revisions/caches and scoped document grants. Bound target returns only target; missing/grant conflicts/detach/tombstone deny generically. Move matrix for every alias: content owner+tree viewer, section editor and missing/wrong-prefix tree grants get `403 TreeForbidden`; qualifying tree-wide owner gets `409 TreeContainerMoveNotSupported` on container and `409 TreeContentMoveNotSupported` on attached/retained content. Ordinary non-tree move succeeds under current scoped rules, create/move into `.flowdoc-tree/` returns `409 TreeNamespaceReserved`; reserved metadata/content returns 404/listings omit internal retained content/tree containers without root read. Assert every rejected move has no row copy, key/bucket/epoch/event/history/room/scheduled-work changes and no destination reconnect/lookup authority; include concurrent detach/restore/tombstoned IDs. Hocuspocus no-read and loader/policy/grant failures reject, while section edit denial forces `readOnly` despite document write capability. Confidential tree/history/comments/search surfaces stay disabled before coverage; removing the transitional UX role fallback afterward changes no allow/deny answer.

- [ ] **Step 2: Run tests to verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/content-access.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.test.ts src/tree/route-coverage.integration.test.ts src/tree/document-move-policy.integration.test.ts`

Expected: FAIL because the current scope-only helper and generic move path remain available.

- [ ] **Step 3: Integrate central authorization and relocation guards**

Factor base REST verification into `auth-request.ts`; make `requireDocumentAccess` delegate to the central guard, never expose a scope-only alternate. Helpers consume its result and re-evaluate current bond/grant/migration on every request/hook. Register actual route/hook coverage at readiness with default-deny for unlisted routes. Central move classifier first establishes tree-wide owner/manage independently of document role, then returns deliberate 409 for tree participants; detached/tombstoned classification cannot grant direct read. Reject ordinary entry into reserved namespace and filter metadata/direct/by-key listings before any move work.

- [ ] **Step 4: Run actual-route, downstream-policy and move tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/content-access.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.test.ts src/tree/route-coverage.integration.test.ts src/tree/document-move-policy.integration.test.ts src/templates/access.test.ts src/flowdoc-routes.test.ts src/tree/event-stream.test.ts`

Expected: PASS. No later task is allowed to rely on confidential per-node data until every inventory case is green.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-request.ts packages/server/src/auth.ts packages/server/src/api.ts \
  packages/server/src/templates/access.ts packages/server/src/templates/access.test.ts \
  packages/server/src/templates/routes.ts packages/server/src/flowdoc-routes.ts \
  packages/server/src/flowdoc-routes.test.ts packages/server/src/collab.ts \
  packages/server/src/bucket-listing.ts packages/server/src/readiness.ts packages/server/src/index.ts \
  packages/server/src/tree/content-access.ts packages/server/src/tree/content-access.test.ts \
  packages/server/src/tree/content-access.integration.test.ts \
  packages/server/src/tree/route-coverage.ts packages/server/src/tree/route-coverage.test.ts \
  packages/server/src/tree/route-coverage.integration.test.ts \
  packages/server/src/tree/document-move-policy.ts \
  packages/server/src/tree/document-move-policy.integration.test.ts \
  packages/server/src/tree/routes.ts packages/server/src/tree/event-stream.ts \
  packages/server/src/tree/event-stream.test.ts packages/server/src/tree/event-hub.ts \
  packages/server/src/host-anchor-node.ts packages/server/src/host-anchor-node.test.ts
git commit -m "feat(auth): centralize tree content authorization and block moves"
```

---

### Task 7: Non-widening migration and owner grant review before authoring

**Files:**
- Create: `packages/server/src/tree/migration-policy.ts`, `migration-policy.test.ts`, `migration-gate.ts`, `migration-gate.test.ts`, `migration.ts`, `migration.integration.test.ts`, `migration-grants.ts`, `migration-grants.integration.test.ts`, `scripts/migrate-tree-templates.ts`
- Modify: `migrations/0016_template_tree_blueprints.sql`, `.down.sql`, `packages/server/src/tree/tree-db.ts`, `content-access.ts`, `content-access.integration.test.ts`, `routes.ts`, `event-stream.ts`, `collab.ts`, `restore.ts`, `metrics.ts`, `migrations.test.ts`, `docs/openapi.json`, `packages/server/src/openapi.test.ts`

**Interfaces:**
- Produces:

```typescript
export type SignedLegacyMigrationEvidence = {
  issuer: string; audience: string; algorithm: string; signature: string;
  expiresAt: number; // Unix seconds; signature covers the canonical envelope
  assignments: readonly {principalId: string; role: DocumentRole;
    nodeRoles?: Record<string, string[]>}[];
};
export type EffectivePrincipalDiff = {
  nodes: Array<{nodeId: string; principal: string; old: TreeCapability[];
    next: TreeCapability[]; oldVisible: boolean; nextVisible: boolean;
    gained: TreeCapability[]; lost: TreeCapability[]}>;
};
export function planLegacyMigration(input: {
  rows: readonly TreeNodeRow[]; defaultManifest: TreeTemplateManifest;
  ownerOnlyManifest: TreeTemplateManifest; externalEvidence?: SignedLegacyMigrationEvidence;
}): {target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string};
export async function migrateLegacyTrees(input: {
  actor: Actor; externalEvidenceByTree?: ReadonlyMap<string, SignedLegacyMigrationEvidence>;
  retryUnrepresentableTreeId?: string;
}): Promise<{equivalent: number; ownerOnly: number; alreadyComplete: number;
  failed: number; unrepresentable: number}>;
export async function previewMigrationGrantChange(input: {
  documentId: string; target: TreeTemplateRef; claims: TreeClaims;
}): Promise<{target: TreeTemplatePin; diff: EffectivePrincipalDiff; diffHash: string}>;
export type TreeMigrationApprovalInput = {
  documentId: string; baseVersion: number; actor: Actor; claims: TreeClaims;
  bus: TreeEventBus; hostRegistry?: TreeHostRegistry;
  target: TreeTemplateRef; diffHash: string; approve: true;
};
export async function approveMigrationGrantChange(
  input: TreeMigrationApprovalInput,
): Promise<{treeVersion: number; template: TreeTemplatePin}>;
export async function assertTreeMigrationReady(documentId: string, db?: Queryable): Promise<void>;
```

- CLI: `./node_modules/.bin/tsx scripts/migrate-tree-templates.ts`; `pending/running/failed` have `503 TreeMigrationRequired` with `Retry-After: 30`, `unrepresentable` has `503 TreeMigrationUnrepresentable` with no retry guarantee and explicit service repair. Routes are `POST /tree/migration/grants/preview` and `/approve`; approval is the only cross-ID adoption path.
- Initial implementation may use interim storage-compatible migration snapshots; Task 9 upgrades all new migration snapshots to schema 2 and updates assertions.

- [ ] **Step 1: Write failing old/new diff, disclosure, review and recovery tests**

Fixtures include exactly equivalent legacy trees, restricted hidden nested subtrees with foreign named roles/content-document owners/comments/assets/history/export/search-like cache entries, and signed external principal evidence. Compare every node over owner/four other base roles/all legacy named roles plus expanded affected actors with full ancestor visibility; incomplete/unknown/expired issuer evidence blocks rather than estimates. Only no gained **and no lost** cell accepts default. Otherwise owner-only requires no residual gains and keeps non-public indefinitely. Preserve IDs/labels/positions/body/history and stamp root `{root,document}` non-root `{null,document}`, exact selected hash, one `tree.migration.applied {target,diffHash}` actor event/migration snapshot. Grant preview is owner-only/deterministic; approval rejects missing/false consent, drift/cross-ID ordinary upgrade/unsafe graph; success writes `tree.migration.grants.approved` and only visible additions. Malformed ACL/bonds, cross-tree/bucket attachments/cycles/limits are unrepresentable/no pin. Test every non-owner—including document owner/foreign node role—gets no hidden REST/comments/assets/renditions/requirements/reviews/workflow/history/import-export/staging/search count/snippet/SSE/cache/Hocuspocus access. Retry running/failed idempotently, recover unrepresentable only via explicit service operation, test pre-cutover down rollback and no partial states/metrics/diff logs.

- [ ] **Step 2: Run migration tests to verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/migration-policy.test.ts src/tree/migration-gate.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/content-access.integration.test.ts src/tree/restore.integration.test.ts src/migrations.test.ts`

Expected: FAIL because principal equivalence/unrepresentable gates/review are absent.

- [ ] **Step 3: Implement evidence, row-locked target selection and affirmative grant adoption**

Verify external evidence signature/issuer/audience/algorithm/expiry before typed assignments; never accept unknown JSON as complete. Authenticate the migration service, suspend tree/content access and close all tree rooms before writes. Validate all graph/attachment/ACL evidence, then lock each tree/recheck state, compute canonical node+diff hash without logging content, choose default only on complete equality, otherwise owner-only with no gains, and commit selected pin/provenance/markers/event/snapshot. Mark complete only after commit; uncertainty substitutes nothing. Approval requires unbound owner grant, current If-Match/pin, affirmative true, recomputed target graph/diff/hash, then atomic event/version/snapshot. Gate all inventoried paths and admit only current selected map after completion.

- [ ] **Step 4: Run non-disclosure, retry, restore and API tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/migration-policy.test.ts src/tree/migration-gate.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/content-access.integration.test.ts src/tree/restore.integration.test.ts src/tree/event-stream.test.ts src/migrations.test.ts src/openapi.test.ts`

Expected: PASS; no old ACL/default/document-owner shortcut or private-principal disclosure reopens a tree.

- [ ] **Step 5: Commit**

```bash
git add migrations/0016_template_tree_blueprints.sql migrations/0016_template_tree_blueprints.down.sql \
  packages/server/src/tree/migration-policy.ts packages/server/src/tree/migration-policy.test.ts \
  packages/server/src/tree/migration-gate.ts packages/server/src/tree/migration-gate.test.ts \
  packages/server/src/tree/migration.ts packages/server/src/tree/migration.integration.test.ts \
  packages/server/src/tree/migration-grants.ts packages/server/src/tree/migration-grants.integration.test.ts \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/content-access.ts \
  packages/server/src/tree/content-access.integration.test.ts packages/server/src/tree/routes.ts \
  packages/server/src/tree/event-stream.ts packages/server/src/collab.ts \
  packages/server/src/tree/restore.ts packages/server/src/tree/restore.integration.test.ts \
  packages/server/src/metrics.ts packages/server/src/migrations.test.ts \
  scripts/migrate-tree-templates.ts docs/openapi.json packages/server/src/openapi.test.ts
git commit -m "feat(tree): migrate historical trees without widening access"
```

---

### Task 8: Template authoring policy and transactional add/rename/remove/move API

**Files:**
- Create: `packages/server/src/templates/tree-policy.ts`, `tree-policy.test.ts`, `packages/server/src/tree/authoring.ts`, `authoring.integration.test.ts`, `authoring-routes.ts`, `authoring-routes.test.ts`
- Modify: `packages/server/src/tree/move.ts`, `move.integration.test.ts`, `types.ts`, `routes.ts`, `routes.test.ts`, `version-writer.ts`, `snapshot.ts`, `delete-policy.ts`, `delete-policy.test.ts`, `tree-db.ts`
- Modify: `packages/server/src/api.ts`, `metrics.ts`, `metrics.test.ts`

**Interfaces:**
- Produces:

```typescript
export type TreePolicyNode = Pick<CompiledTreeNode,
  'id' | 'parentId' | 'position' | 'placementKey' | 'sectionTypeKey' | 'content'>;
export type TreeAddOption = {sectionTypeKey: string; placementKey: string | null; label: LocalizedText};
export type RemoveReason = 'root' | 'required' | 'policy-forbidden'
  | 'required-descendant' | 'forbidden-descendant' | 'child-count'
  | 'invalid-promotion' | 'not-owner';
export type TreeNodeActions = {
  addChild: boolean; rename: boolean; reorder: boolean; reparent: boolean;
  remove: boolean; removeReason: RemoveReason | null;
};
export function resolveTreeAuthoring(
  manifest: TreeTemplateManifest, node: TreePolicyNode,
): TreeAuthoringPolicy;
export function getTreeAuthoringHint(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[], nodeId: string,
): TreeAuthoringHint; // normalized addChildren + addOptions + actions
export function validateTreeMutation(
  manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[], command: TreeMutationCommand,
): {removal?: 'subtree' | 'promote'; normalizedPosition?: number};
export function assertValidTreeGraph(manifest: TreeTemplateManifest, nodes: readonly TreePolicyNode[]): void;
export type AuthoringInput = {
  documentId: string; baseVersion: number; actor: Actor; claims: TreeClaims;
  bus: TreeEventBus; hostRegistry?: TreeHostRegistry;
};
export async function addTreeNode(input: AuthoringInput & {
  parentId: string; sectionTypeKey: string; placementKey: string | null;
  position: number; label?: string;
}): Promise<{treeVersion: number; node: VisibleTreeNode; nodes: VisibleTreeNode[];
  placementMap?: Record<string, string>}>;
export async function renameTreeNode(input: AuthoringInput & {nodeId: string; label: string}): Promise<{treeVersion: number; node: VisibleTreeNode}>;
export async function removeTreeNode(input: AuthoringInput & {nodeId: string}): Promise<{
  treeVersion: number; removal: 'subtree' | 'promote'; removedNodeIds: string[];
  promotedNodeIds: string[]; retainedContentDocumentIds: string[];
}>;
```

- Endpoints: `POST /tree/nodes`, `PATCH /tree/nodes/:nodeId`, empty-body `DELETE /tree/nodes/:nodeId`, existing `POST /tree/move` with normalized `from`/`to`. Only parent, type-or-placement, position, optional label and node ID enter requests—never ACL/policy/content/config/role/removal mode.
- Exact errors include `TreeVersionRequired` (428), `TreeVersionConflict`/`TreeRootMutation`/required/rename/move/remove/child/promote errors (409), `TreeForbidden` (403), `TreeTemplateReferenceInvalid`/`TreeCycle`/`TreeDepth`/`TreeInvalidPosition` (422), `TreeNotFound` (404), and unavailable pin errors. Policy resolver/action hint feeds Task 9 owner projection; server repeats every check under lock.

- [ ] **Step 1: Write failing policy matrix and command/rollback integration tests**

Cover field precedence; required/optional/initial and omitted placement uniqueness; add `any`/IDs/`none` versus narrower type add options; static existing-node reparent without add option; rename/reorder/reparent combinations; root invariants/min/max/depth/128. Removal covers subtree required/forbid descendant protection and promote ordering/content preservation/target count/depth/admission with exact `removeReason`. Every allowed path yields normalized contiguous siblings/stable content/reserved history/pin/actor and one event/version/snapshot; denied cells return exact errors and zero writes. Test missing/stale If-Match, non-owner 403 before references, malformed/unknown bodies, required-vs-present placement conflict versus unknown reference, add-disabled versus child-type denial, protected no-op writes none, and induced document/history/event failure leaves no nodes/documents/orphans/audit. Custom add labels succeed only when effective `renamable` is true; otherwise the resolved default applies and supplied labels reject. Rename/move preserves content ID/key/title/history; removal retains but denies ordinary content until Task 11’s finite collection.

- [ ] **Step 2: Run policy and command tests to verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-policy.test.ts src/tree/authoring-routes.test.ts src/tree/authoring.integration.test.ts src/tree/move.integration.test.ts`

Expected: FAIL because there is no policy-aware authoring command set.

- [ ] **Step 3: Implement pure policy and shared transactional writers**

Apply manifest baseline → type → placement → immutable root rules; distinguish existing-child admission from new adds. Validate the entire resulting graph including provenance, parent admission, unique required/optional placements, depth/count/budgets. Same-parent move requires only reorder; cross-parent move adds source reparent and target checks; high positions clamp but malformed positions/cycles reject. Reuse transaction-client content creation for static subtrees, normalize positions atomically and call one version writer. Server derives removal mode; unsupported commands return distinct policy errors. Task 10 adds shared invalidation to every writer without changing policy behavior.

- [ ] **Step 4: Run policy, command, deletion and metrics tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-policy.test.ts src/tree/authoring-routes.test.ts src/tree/authoring.integration.test.ts src/tree/move.integration.test.ts src/tree/delete-policy.test.ts src/tree/routes.test.ts src/metrics.test.ts`

Expected: PASS with zero authority-bearing body fields or partial writes.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/templates/tree-policy.ts packages/server/src/templates/tree-policy.test.ts \
  packages/server/src/tree/authoring.ts packages/server/src/tree/authoring.integration.test.ts \
  packages/server/src/tree/authoring-routes.ts packages/server/src/tree/authoring-routes.test.ts \
  packages/server/src/tree/move.ts packages/server/src/tree/move.integration.test.ts \
  packages/server/src/tree/types.ts packages/server/src/tree/routes.ts \
  packages/server/src/tree/routes.test.ts packages/server/src/tree/version-writer.ts \
  packages/server/src/tree/snapshot.ts packages/server/src/tree/delete-policy.ts \
  packages/server/src/tree/delete-policy.test.ts packages/server/src/tree/tree-db.ts \
  packages/server/src/api.ts packages/server/src/metrics.ts packages/server/src/metrics.test.ts
git commit -m "feat(tree): enforce template policy on structural authoring"
```

---

### Task 9: Schema-2 history, template upgrades, recipient invalidations, and current-pin restore

**Files:**
- Create: `packages/server/src/tree/template-upgrade.ts`, `template-upgrade.test.ts`, `upgrade.ts`, `upgrade.integration.test.ts`, `recipient-events.ts`, `recipient-events.test.ts`, `recipient-events.integration.test.ts`
- Modify: `packages/server/src/tree/types.ts`, `snapshot.ts`, `snapshot.test.ts`, `version-writer.ts`, `version-writer.integration.test.ts`, `history.ts`, `history.test.ts`, `history.integration.test.ts`, `restore.ts`, `restore.integration.test.ts`, `tree-db.ts`, `routes.ts`, `routes.test.ts`, `event-stream.ts`, `event-stream.test.ts`, `event-hub.ts`, `event-hub.test.ts`
- Modify: `packages/server/src/tree/instantiate.integration.test.ts`, `authoring.integration.test.ts`, `migration.integration.test.ts`, `docs/openapi.json`, `packages/server/src/openapi.test.ts`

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
    authoring: TreeAuthoringPolicy; acl: NodeAcl;
  }>;
};
export type TreeDiff = {
  added: string[]; removed: string[]; moved: string[]; renamed: string[];
  contentChanged: string[]; templateChanged: boolean;
  policyChanged: string[]; capabilitiesChanged: string[];
};
export function buildTreeTemplateUpgradePlan(input: {
  currentManifest: TreeTemplateManifest; targetManifest: TreeTemplateManifest;
  currentRows: readonly TreeNodeRow[];
}): TreeTemplateUpgradePlan;
export async function applyTreeTemplate(input: AuthoringInput & {
  templateVersion: string; planHash: string;
}): Promise<{treeVersion: number; template: TreeTemplatePin}>;
export type RecipientTreeDelivery =
  | {type: 'tree.invalidated'; cursor: string}
  | {type: 'tree.snapshot'; cursor: string; snapshot: RecipientTreeSnapshot};
export function issueOpaqueSubscriptionCursor(input: {
  subscriptionId: string; eventSeq: number; expiresAt: number;
}): string;
```

- All new templated instantiate/mutation/migration snapshots become schema 2 now, replacing interim schema-1 outputs; schema-1 rows remain readable audit data and `409 TreeRestoreProvenanceRequired` as restore targets. Event types add `tree.instantiated`, `tree.template.applied`, `tree.migration.applied`, `tree.migration.grants.approved`; migration payload contains only target/diffHash.
- Upgrade routes `POST /tree/template/preview` and `/apply` are same-ID only and never grant-adopt cross-ID migration pins. Plans include deterministic operations/content consequences/whole-map capability-policy diffs/conflicts/plan hash. Owner history/actions use complete graph; non-owner gets no policy or full versions.
- Restore accepts an injectable erased lookup (`(contentDocumentId) => Promise<boolean>` initially empty) and rejects erased true with `409 TreeRestoreContentErased`; Task 11 supplies actual tombstone ledger/status/expiry. Content bond conflicts return `TreeRestoreContentBondConflict`; missing current pin/policy errors stay atomic.

- [ ] **Step 1: Write failing schema/audit/recipient/restore/upgrade tests**

Strictly dual-read old snapshots and validate schema-2 pin/full nested bond (`template:null` only intentionally empty), nullable host bonds, policy/ACL/provenance/null-skipping content uniqueness. Update instantiate/migration expectations to schema-2 version-1/baseline. Add/rename/move/remove/apply audit checks exact actor/old-new/retained IDs/current pin; diff categories hide from non-owners. Test recipient ETags/change suppression: hidden-only activity no output, visible changes only `tree.invalidated`, no global versions/raw cursor/hidden counts/durable hidden client projections, and scoped binding has only target/rootId null. Vary hidden subtree sizes and replay orders, compare recipient byte streams and coarse timings, and purge cursor/cache state after token expiry or grant/migration change. Restore must ignore hostile historical ACL/pin/policy and derive current. Cover stable root identity/content bond, unknown type/placement/current pin unavailable, required/count/admission/depth/current `removal: forbid` omissions, missing retained doc, and every content kind/ID/nested version/hash/null/host descriptor difference as conflicts; deprecated pin succeeds, no host call. Injected erased lookup returns canonical `TreeRestoreContentErased` before writes. Upgrade plans are deterministic; publication alone changes no pin, target-demoted required placements can retire only when preview calls it out, current `removal: forbid` still blocks automatic removal, apply rejects cross-ID/empty/conflict/stale/drift plans, and no stored ACL exception survives. Replay/coalescing uses opaque recipient-bound expiring cursors and fresh snapshot on unknown cursor.

- [ ] **Step 2: Run tests to verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts src/tree/history.test.ts src/tree/history.integration.test.ts src/tree/restore.integration.test.ts src/tree/template-upgrade.test.ts src/tree/upgrade.integration.test.ts src/tree/recipient-events.test.ts src/tree/recipient-events.integration.test.ts src/tree/routes.test.ts`

Expected: FAIL because complete schema-2/recipient delivery/upgrade/current-pin checks are absent.

- [ ] **Step 3: Implement current-pin audit, history/restore and deterministic upgrades**

Resolve actual current ACL/policy for schema-2 audit; never read snapshots as authority. Owner GET hints re-resolve Task 8 on complete graph, then filter. Restore locks/version-checks first, validates every target bond and final graph before deletion, retained nested provenance without latest/reseeding, current erased lookup, and appends new current-policy version. Preview target published same-ID exact version; apply recomputes under lock, persists stable surviving IDs/bonds and only necessary additions/removals, changes pin and audit atomically. Non-owner SSE re-evaluates current filtered projections and emits only changed opaque invalidations, with 250 ms coalescing per recipient/tree.

- [ ] **Step 4: Run history, recipient, restore, upgrade and legacy tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts src/tree/version-writer.integration.test.ts src/tree/history.test.ts src/tree/history.integration.test.ts src/tree/restore.integration.test.ts src/tree/template-upgrade.test.ts src/tree/upgrade.integration.test.ts src/tree/recipient-events.test.ts src/tree/recipient-events.integration.test.ts src/tree/instantiate.integration.test.ts src/tree/authoring.integration.test.ts src/tree/migration.integration.test.ts src/tree/event-hub.test.ts src/openapi.test.ts`

Expected: PASS; no historical ACL/pin/content/hidden version is replayed or leaked.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree docs/openapi.json packages/server/src/openapi.test.ts
git commit -m "feat(tree): add current-pin history and recipient-safe restore"
```

---

### Task 10: Collaboration expiry, cross-instance invalidation, stale-store fencing, and byte limits

**Files:**
- Create: `packages/server/src/tree/connection-invalidator.ts`, `connection-invalidator.test.ts`, `connection-invalidator.integration.test.ts`, `collaboration-limits.ts`, `collaboration-limits.test.ts`, `collaboration-limits.integration.test.ts`, `scripts/tree-collaboration-security-e2e.mjs`
- Modify: `packages/server/src/collab.ts`, `collab-config.test.ts`, `auth-jwt-mode.test.ts`, `document-persistence.ts`, `document-persistence.test.ts`, `document-state.ts`, `room-reconciliation.ts`, `tree/event-bus.ts`, `event-hub.ts`, `tree-db.ts`
- Modify: `packages/server/src/tree/instantiate.ts`, `authoring.ts`, `upgrade.ts`, `migration.ts`, `migration-grants.ts`, `restore.ts`, `index.ts`
- Modify: `packages/react/src/collaboration-limits.ts`, `collaboration-limits.test.ts`, `scripts/tree-multi-instance-e2e.mjs`

**Interfaces:**
- Produces:

```typescript
export type TreeRoomInvalidator = {
  trackAdmission(input: {treeId: string; documentId: string; connectionId: string;
    expiresAt: number; eventSeq: number}): void;
  assertUpdateAllowed(connectionId: string, now?: number): void;
  invalidateTree(treeId: string, eventSeq: number): Promise<void>;
  reconcileNow(): Promise<void>; close(): void;
};
export function createTreeRoomInvalidator(deps: {
  closeConnections(documentId: string): void;
  listTreeContentDocumentIds(treeId: string): Promise<string[]>;
  loadTreeEventHead(treeId: string): Promise<number>;
  now(): number; reconciliationMs?: number; // production default 30_000
}): TreeRoomInvalidator;
export const COLLABORATION_LIMITS = {
  replacementAggregateBytes: 65_536, yjsUpdateBytes: 262_144,
  resultingDocumentBytes: 16 * 1024 * 1024,
} as const;
export function assertYjsUpdateWithinLimit(actualBytes: number): void; // 413 YjsUpdateTooLarge
export function assertReplacementWithinLimit(normalizedAggregateBytes: number): void; // 413 ReplacePayloadTooLarge
export async function stageAndMeasureIsolatedUpdate(input: {
  committedState: Uint8Array; update: Uint8Array;
}): Promise<{candidateState: Uint8Array}>; // never mutates committed state
```

- This task adds `invalidateTree(treeId,eventSeq)` to instantiation and every prior real mutation: add/rename/reorder/reparent/remove/restore/apply/migration/grant approval/content-bond change. No-op writes create no event/invalidation. All current + retained room IDs come from DB; bus data is a hint verified against durable head.
- Server performs central authorization/attachment/generation and actual received byte checks before Yjs decode/projection/fan-out/revision. Post-merge runs under revision/room lock on an isolated candidate; below/equal 16 MiB commits once, over-limit keeps shared doc/prior revision/other valid work untouched. Debounced/remote stores repeat limits.

- [ ] **Step 1: Write failing expiry/revocation/stale-store and canonical-byte tests**

With fake clocks and both ordinary non-tree and tree connections sharing tokens, prove per-connection closure at min(exp, admission+900s), independent disconnect timers, no grace, update/expiry checks, tree-generation checks, and fresh-provider reauthorization. Two real instances reparent under hidden ancestry, restore/remove/detach, rename/reorder/apply/migration/grant/bond mutation; every success closes all rooms on both. Drop Redis wake-ups/gap cursor/DB: rooms close immediately/admission pauses and reconciliation within 30 seconds recovers. A late pre-revocation update cannot persist at generation check. Hostile raw bytes over 256 KiB reject pre-decode with `413 YjsUpdateTooLarge`; aggregate chunks totaling >64 KiB reject before first target `413 ReplacePayloadTooLarge`; alternate `estimatedBytes` cannot bypass. Individually valid updates crossing 16 MiB cause `409 DocumentSizeLimitExceeded` without partial live mutation/broadcast/history/cache/index/revision/debounced store; later valid work remains. Exact 64/256 KiB/16 MiB boundaries commit once/readable. Client preflight computes normalized aggregate/expected update and avoids staging/polling/emission but is never treated as authority; generic JSON/rate/FlowDoc limits do not substitute.

- [ ] **Step 2: Run unit/integration/live tests to verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts src/tree/connection-invalidator.integration.test.ts src/tree/collaboration-limits.test.ts src/tree/collaboration-limits.integration.test.ts src/collab-config.test.ts src/document-persistence.test.ts && npm test -w flowdoc -- src/collaboration-limits.test.ts`

Expected: FAIL because hard generations and three enforcement stages are absent.

Run: `node scripts/tree-collaboration-security-e2e.mjs`

Expected: FAIL on dropped notifications and over-limit persistence.

- [ ] **Step 3: Implement deadline/revocation and isolated content-size pipelines**

Track per-connection expiry/generation, cancel only each own timer, verify at authenticate/update/store, and replace provider on reconnect. On durable mutations close all local/remote tree rooms after commit, verify remote DB head before cursor advance, reconcile every 30 seconds/reconnect/gap, and pause admission during uncertainty. Wire every earlier writer to the same invalidator. Bound transport before allocation, independently measure update/aggregate, then merge onto isolated candidate under serialization lock and encode with persistence’s actual codec before any publish/write. Re-run checks on every late/remote store. Implement only client early-abort helpers as defense in depth.

- [ ] **Step 4: Run deadline, persistence, and two-instance integrity tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/connection-invalidator.test.ts src/tree/connection-invalidator.integration.test.ts src/tree/collaboration-limits.test.ts src/tree/collaboration-limits.integration.test.ts src/collab-config.test.ts src/auth-jwt-mode.test.ts src/document-persistence.test.ts && npm test -w flowdoc -- src/collaboration-limits.test.ts`

Expected: PASS.

Run: `node scripts/tree-collaboration-security-e2e.mjs`

Expected: PASS for every mutation, 30-second dropped-bus recovery, stale-store rejection and all exact/over/under-byte cases with token-free logs.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/connection-invalidator.ts \
  packages/server/src/tree/connection-invalidator.test.ts \
  packages/server/src/tree/connection-invalidator.integration.test.ts \
  packages/server/src/tree/collaboration-limits.ts \
  packages/server/src/tree/collaboration-limits.test.ts \
  packages/server/src/tree/collaboration-limits.integration.test.ts \
  packages/server/src/collab.ts packages/server/src/collab-config.test.ts \
  packages/server/src/auth-jwt-mode.test.ts packages/server/src/document-persistence.ts \
  packages/server/src/document-persistence.test.ts packages/server/src/document-state.ts \
  packages/server/src/room-reconciliation.ts packages/server/src/tree/event-bus.ts \
  packages/server/src/tree/event-hub.ts packages/server/src/tree/tree-db.ts \
  packages/server/src/tree/instantiate.ts packages/server/src/tree/authoring.ts \
  packages/server/src/tree/upgrade.ts packages/server/src/tree/migration.ts \
  packages/server/src/tree/migration-grants.ts packages/server/src/tree/restore.ts \
  packages/server/src/index.ts packages/react/src/collaboration-limits.ts \
  packages/react/src/collaboration-limits.test.ts \
  scripts/tree-collaboration-security-e2e.mjs scripts/tree-multi-instance-e2e.mjs
git commit -m "feat(collab): fence revocation and live document payload growth"
```

---

### Task 11: Finite lifecycle, dev containment, redaction, host refs, and abuse controls

**Files:**
- Create: `migrations/0017_tree_lifecycle_security.sql`, `.down.sql`, `packages/server/src/tree/lifecycle.ts`, `lifecycle.test.ts`, `lifecycle.integration.test.ts`, `privacy.ts`, `privacy-routes.ts`, `privacy-routes.test.ts`, `activity-store.ts`, `activity-store.integration.test.ts`, `scripts/tree-retention-worker.ts`, `scripts/tree-retention-worker.ts`
- Create: `packages/server/src/observability.ts`, `observability.test.ts`, `distributed-rate-limit.ts`, `distributed-rate-limit.integration.test.ts`, `input-budgets.ts`, `input-budgets.test.ts`
- Modify: `packages/server/src/env.ts`, `index.ts`, `readiness.ts`, `metrics.ts`, `rate-limit.ts`, `comments-db.ts`, `flowdoc-routes.ts`, `tree/types.ts`, `tree-db.ts`, `snapshot.ts`, `restore.ts`, `restore.integration.test.ts`, `history.ts`, `delete-policy.ts`, `delete-policy.test.ts`, `content-access.ts`, `connection-invalidator.ts`, `migrations.test.ts`, `host-anchor-node.ts`, `host-anchor-node.test.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`, `types.ts`, `anchors/types.ts`, `HostAnchorContext.tsx`, `HostAnchorNode.tsx`, `HostAnchorNode.test.tsx`, `HostAnchorPlugin.tsx`, `HostAnchorPlugin.test.tsx`
- Modify: `README.md`, `.env.example`, `docs/openapi.json`

**Interfaces:**
- Produces:

```typescript
export type LifecycleDays = {
  content: number; activity: number; logs: number; metrics: number;
  backups: number; support: number;
}; // 90/365/30/90/35/7 defaults; 365/3650/90/365/90/30 maxima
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
export function sanitizeOperationalEvent(value: unknown): {
  at: string; region: string; routeId: string; statusClass: string;
  latencyBucket: string; errorCode?: string; result: string;
};
export function createSharedRateLimiter(deps: {
  increment(keyHmac: string, ttlSeconds: number): Promise<number>;
  hmac(value: string): string;
}): {take(input: {bucket: string; principal: string; documentId?: string;
  limit: number}): Promise<boolean>};
// CollaborativeEditor gains authorizationGeneration?: number, propagated to
// inline-anchor provider/plugin/renderers without remounting its outer editor.
```

- Privacy routes are `POST /api/privacy/erasures` (owner request), `POST /api/privacy/erasures/:erasureId/approve` (independent admin), service-only `POST /api/privacy/holds` and `DELETE /api/privacy/holds/:holdId`. Production requires a stable base64url 32-byte `TREE_PRIVACY_HMAC_KEY`; dev uses existing dev key. Logs/receipts/API errors never expose it or target text/config/signatures.

- [ ] **Step 1: Write failing lifecycle, DB-role, dev/log/host/abuse tests**

Test every schedule default/override/bound, active reference/closure clocks, legal hold scope/reviewAfter and original deadline resumption. Build reverse references across live nodes/all snapshot schemas/versions/comments/replies/assets/renditions/translations/descriptors/anchors/search/staging/support/backups/holds. Dry-run and bounded-batch rechecks are atomic with receipt; failed receipt/stale reference/hold/late reference change makes no delete. Erasure rejects actor-only dual-role, missing owner, missing independent admin, wrong scope, bad locator/reason/replay; success tombstones before shredding every registered copy with generic direct denial, owner “Content erased,” canonical restore error and fixed-resolution host notice. Backup return refuses unavailable ledger and never revives tombstoned keys/media. Actual runtime role UPDATE/DELETE/TRUNCATE/DDL/SET ROLE/context forgery fails; controlled functions alone accept bounded expected state, semantic corrections append linked records, and privacy redaction leaves a tombstone/receipt rather than an undetectable edit. Dev tests reject public/proxy binds without unsafe opt-in, peer sockets establish locality, production dev routes 404, mint 16 KiB/10/minute and no dev-wildcard on verification failure. Nested secret/Unicode/encoded URL/prototype/comment/manifest/raw-DB/header tests strip application/proxy/analytics/support output; metrics reject ID/hash labels. Two instances enforce 61st write/31st comment/61st search/6th Replace All/11th mint independently per principal-document. Host refs accept only host-issued 1–64 base64url with ≥128 bits; reject tree paths, target-derived fallback labels, URL/host/IP/redirect/data/javascript/metadata forms with no fetch, generic fallback and generation/token purge of resolved target refs/late create responses. Result/payload/work caps and 128-node/max-tab load tests enforce pagination/cancellation/jitter/in-flight bounds.

- [ ] **Step 2: Apply migration and run tests to verify failure**

Run: `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate && TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/lifecycle.test.ts src/tree/lifecycle.integration.test.ts src/tree/privacy-routes.test.ts src/tree/activity-store.integration.test.ts src/observability.test.ts src/distributed-rate-limit.integration.test.ts src/input-budgets.test.ts src/migrations.test.ts`

Expected: FAIL because privileged lifecycle/privacy/sanitization/shared budgets are absent.

- [ ] **Step 3: Implement finite lifecycle, sanitized operations and host/ref containment**

Add tables/indexes/triggers/functions and separate pre-provisioned runtime/retention grants, requiring trusted function owner/current_user context rather than app-set GUC alone. Build reverse graph, validate and recheck references/deadlines/holds inside each ≤100 destructive+receipt transaction. Require owner then independent admin/idempotent request hash; tombstone HMAC lookup/receipt first without target labels/tokens/text, erase every registered current/hot/export/cache/support copy and load ledger before backup admission. Replace restore’s injected erased lookup with actual tombstone/deadline checks; expired snapshots cannot restore. Wire dev bind/socket checks and production-disabled minting. Route operational logs through allowlisted sanitizer and rates through expiring Redis HMAC keys. Enforce host opaque ref validation/generic “Linked section”/“Unavailable link,” fixed allowlisted HTTPS resolution with loopback dev only, and generation/token/expiry cleanup, preserving outer editor DOM.

- [ ] **Step 4: Run actual-role, privacy schema, React, and abuse tests to verify pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/lifecycle.test.ts src/tree/lifecycle.integration.test.ts src/tree/privacy-routes.test.ts src/tree/activity-store.integration.test.ts src/tree/restore.integration.test.ts src/tree/delete-policy.test.ts src/observability.test.ts src/distributed-rate-limit.integration.test.ts src/input-budgets.test.ts src/migrations.test.ts && npm test -w flowdoc -- src/anchors/HostAnchorNode.test.tsx src/anchors/HostAnchorPlugin.test.tsx`

Expected: PASS as runtime/retention roles, with no erased revival, raw markup/host fetch/sensitive logs or hidden-work count leaks.

- [ ] **Step 5: Commit**

```bash
git add migrations/0017_tree_lifecycle_security.sql migrations/0017_tree_lifecycle_security.down.sql \
  packages/server/src/tree/lifecycle.ts packages/server/src/tree/lifecycle.test.ts \
  packages/server/src/tree/lifecycle.integration.test.ts packages/server/src/tree/privacy.ts \
  packages/server/src/tree/privacy-routes.ts packages/server/src/tree/privacy-routes.test.ts \
  packages/server/src/tree/activity-store.ts packages/server/src/tree/activity-store.integration.test.ts \
  packages/server/src/observability.ts packages/server/src/observability.test.ts \
  packages/server/src/distributed-rate-limit.ts \
  packages/server/src/distributed-rate-limit.integration.test.ts \
  packages/server/src/input-budgets.ts packages/server/src/input-budgets.test.ts \
  packages/server/src/env.ts packages/server/src/index.ts packages/server/src/readiness.ts \
  packages/server/src/metrics.ts packages/server/src/rate-limit.ts \
  packages/server/src/comments-db.ts packages/server/src/flowdoc-routes.ts \
  packages/server/src/tree packages/server/src/host-anchor-node.ts \
  packages/server/src/host-anchor-node.test.ts packages/server/src/migrations.test.ts \
  packages/react/src/CollaborativeEditor.tsx packages/react/src/types.ts \
  packages/react/src/anchors scripts/tree-retention-worker.ts \
  README.md .env.example docs/openapi.json
git commit -m "feat(privacy): enforce finite lifecycle and bounded operations"
```

---

### Task 12: Accessible outline authoring, scoped providers, and browser proof

**Files:**
- Create: `apps/web/src/treeAuthoring/model.ts`, `model.test.ts`, `TreeOutline.tsx`, `TreeOutline.test.tsx`, `useTreeAuthoring.ts`, `RemoveNodeDialog.tsx`, `GrantReviewDialog.tsx`, `scripts/tree-authoring-e2e.mjs`
- Modify: `apps/web/src/api.ts`, `tree.ts`, `tree.test.ts`, `tree-events.ts`, `tree-events.test.ts`, `pages/TreePage.tsx`, `TreeHistoryPanel.tsx`, `styles.css`
- Modify: `packages/react/src/CollaborativeEditor.tsx`, `anchors/HostAnchorContext.tsx`, `HostAnchorNode.tsx`

**Interfaces:**
- Consumes: server capabilities/policy/actions/recipient/lifecycle DTOs and canonical grants from Tasks 6–11, plus Task 10 client preflight.
- Produces:

```typescript
export function addTreeNode(id: string, input: AddTreeNodeRequest, baseVersion: number): Promise<AddTreeNodeResult>;
export function renameTreeNode(id: string, nodeId: string, label: string, baseVersion: number): Promise<RenameTreeNodeResult>;
export function moveTreeNode(id: string, input: MoveTreeNodeRequest, baseVersion: number): Promise<MoveTreeNodeResult>;
export function removeTreeNode(id: string, nodeId: string, baseVersion: number): Promise<RemoveTreeNodeResult>;
export function previewMigrationGrantChange(id: string, target: TreeTemplateRef): Promise<MigrationGrantPreview>;
export function approveMigrationGrantChange(id: string, input: {
  target: TreeTemplateRef; diffHash: string; approve: true;
}, baseVersion: number): Promise<{treeVersion: number; template: TreeTemplatePin}>;
export function treeMoveTargets(snapshot: DocumentTreeSnapshot, nodeId: string): TreeMoveTargets;
export function preserveTreeSelection(previous: SelectionState, next: DocumentTreeSnapshot): SelectionState;
```

- Dev/browser tokens explicitly carry compatible canonical grants: unbound owner token for authoring versus N-section non-owner bindings plus independent internal-document scope. The UI derives controls/read-only from returned capabilities, never base document role. History mounts no editor/host renderer.

- [ ] **Step 1: Write failing model/component/accessibility/scoped/XSS tests**

Test owner/scoped/non-owner controls, every false action and removeReason, addChildren versus add options, static cross-parent admission/none targets, inline Enter/Escape, keyboard/menu move parity, deletion subtree/promote counts/retention/erased copy, nullable host tokens, capability edit/read-only. Scoped provider fixtures confirm only bound visible nodes/`rootId:null`, independent document scope, no sibling/descendent request and >8 needs a second token. Grant dialog asserts owner-only gains/losses, exact target/diff stale handling, mandatory affirmative review and non-public copy. Render with `react-dom/server`: accessible labels/focus/disabled/live regions, migration-required/unrepresentable, stale/offline/payload-limit states, and malicious labels/templates/config/comments as escaped text without `dangerouslySetInnerHTML`. Test 128-row stable keys, selection/token/scroll preservation, vanished-node/provider unmount and authorizationGeneration/late-create invalidation. History fixtures show current-template permissions and “Content erased”/expired activity with no restore link.

- [ ] **Step 2: Run web tests to verify failure**

Run: `npm test -w @lexical-collab/web -- src/treeAuthoring/model.test.ts src/treeAuthoring/TreeOutline.test.tsx src/tree.test.ts src/tree-events.test.ts`

Expected: FAIL because canonical grant-aware authoring/scoped DTOs/components do not exist.

- [ ] **Step 3: Implement typed client, outline controls and live accessibility states**

Add canonical grant-aware dev-token/N-section provider handling and exact user-facing API error mapping. Render memoized text-only rows/add child/sibling/inline rename/drag+equivalent menus/focus-trapped delete confirmations and owner-only migration grant approval. Gate history/actions on `manage_tree`; use capabilities for content editing. Preserve valid selection/scroll with stable editor keys, but on every valid generation discard revoked providers/resolved refs and late create results while retaining outer DOM. Update SSE for opaque cursor/fresh snapshot fallback/250 ms coalescing, migration retry guidance, bounded errors and erased/expired history. Runs browser preflight only as early-abort before staging; server remains authoritative.

- [ ] **Step 4: Run component tests and browser proof**

Run: `npm test -w @lexical-collab/web -- src/treeAuthoring/model.test.ts src/treeAuthoring/TreeOutline.test.tsx src/tree.test.ts src/tree-events.test.ts`

Expected: PASS.

Create/run `node scripts/tree-authoring-e2e.mjs` with existing Docker/Playwright. Owner adds child/sibling, inline-renames, moves by drag and keyboard, deletes subtree/promote, restores within retention and confirms non-undoable content. Two tabs update without outer remount/scroll jump at 128 nodes; stale writes refresh. Restricted policy shows reasons and denies forged requests. Scoped non-owner with edit sees only bound rows and no controls; document owner/tree viewer and foreign-role requests 403. Prove exact migration/owner-only grant approval, expired reconnect, payload-limit copy, independent erasure/owner “Content erased,” and actor labels/hostile refs render inert. Logs contain no grants/tokens/content.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/tree.ts apps/web/src/tree.test.ts \
  apps/web/src/tree-events.ts apps/web/src/tree-events.test.ts \
  apps/web/src/pages/TreePage.tsx apps/web/src/pages/TreeHistoryPanel.tsx \
  apps/web/src/styles.css apps/web/src/treeAuthoring \
  packages/react/src/CollaborativeEditor.tsx packages/react/src/anchors/HostAnchorContext.tsx \
  packages/react/src/anchors/HostAnchorNode.tsx scripts/tree-authoring-e2e.mjs
git commit -m "feat(web): add accessible template-driven outline authoring"
```

---

### Task 13: Full verification, abuse proof, migration rollback, and release review

**Files:**
- Create: `scripts/tree-security-release-checks.mjs`, `scripts/security-license-allowlist.json`
- Modify: `docs/openapi.json`, `README.md`, `docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`
- Test: all server/React/web suites and live proofs

**Interfaces:**
- Consumes: all APIs, migration/grant/retry operations, live proof scripts and Global Constraints/Security/UX matrices.
- Produces: repeatable verification/rollback evidence and a fresh whole-branch security/accessibility review. Evidence includes command outcomes, dependency/license results and resolved findings, but no grants/tokens/content/configs/hidden IDs or raw errors.

- [ ] **Step 1: Run all focused security-negative suites together**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/templates/tree-manifest.test.ts src/tree/claims.test.ts src/templates/exact-acl.test.ts src/tree/content-access.integration.test.ts src/tree/route-coverage.integration.test.ts src/tree/document-move-policy.integration.test.ts src/tree/migration-policy.test.ts src/tree/migration.integration.test.ts src/tree/migration-grants.integration.test.ts src/tree/authoring.integration.test.ts src/tree/restore.integration.test.ts src/tree/recipient-events.integration.test.ts src/tree/connection-invalidator.integration.test.ts src/tree/collaboration-limits.integration.test.ts src/tree/lifecycle.integration.test.ts src/tree/activity-store.integration.test.ts src/observability.test.ts src/distributed-rate-limit.integration.test.ts src/input-budgets.test.ts`

Expected: PASS with no skipped enabled integration case, including actual runtime DB role and two-authority privacy denials.

- [ ] **Step 2: Run reproducible dependency, full suite, typecheck, build, and API checks**

Run: `git diff --exit-code -- package.json package-lock.json && npm ci && npm audit --json`

Run: `node scripts/tree-security-release-checks.mjs`

Expected: pinned toolchain and unchanged manifests pass vulnerability/license inventory using the checked-in allowlist (`MIT`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `CC0-1.0`), with only sanitized results recorded.

Run: `npm test`

Run: `npm run typecheck`

Run: `npm run build`

Run: `npm test -w flowdoc -- src/`

Run: `npm test -w @lexical-collab/web -- src/`

Run: `npm test -w @lexical-collab/server -- src/openapi.test.ts`

Expected: every workspace/API/build check passes without dependency or unrelated output changes.

- [ ] **Step 3: Run clean migration/rollback, live security/browser, and load proofs**

Run: `npm run db:reset && DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5434/lexical npm run db:migrate`

Run: `node scripts/tree-authoring-e2e.mjs`

Run: `node scripts/tree-collaboration-security-e2e.mjs`

Run: `npm run test:tree-multi`

Run: `./node_modules/.bin/tsx scripts/tree-retention-worker.ts --dry-run`

Expected: clean migration through 0017, allowed/restricted/scoped/owner browser flows, two-instance expiry/dropped-bus/stale-store/byte-integrity, cross-instance recipient delivery and finite lifecycle all pass. Exercise equivalent/restricted migration, idempotent failed/running retry, affirmative grant review and explicit unrepresentable repair; roll back only pre-cutover fixtures, then rehearse failed migration and backup+tombstone recovery. Run 128-node/many-tab-and-instance/max-host/100+-page-comment/repeated-character-query/huge-replacement/malicious-large-document/cancellation/lost-request loads and prove 50/100 pagination, 2,000-match/2 MiB/two-second search bounds, bounded generic outcomes, no late writes, and no hidden count/request effects. Tear down stacks/test data; `git status --short` shows only intended docs/evidence changes.

- [ ] **Step 4: Perform the whole-branch security and accessibility review gate**

Use `superpowers:requesting-code-review` on the complete diff. Require approval/findings for canonical grants/scoped owner/N-section parent checks, exact ACLs/publication, exhaustive route/move coverage, migration non-widening/disclosure, authoring lockout, schema/restore/current pin, recipient side channels, expiry/all-instance invalidation/stale stores, 64 KiB/256 KiB/16 MiB enforcement/result integrity, lifecycle/two-authority/tombstone/DB-role, dev/log/metrics/abuse controls, no dependency/package change, XSS, keyboard/focus/SSE stability. Fix and rerun owning gates for every finding. Record approval after evidence is green; do not merge otherwise.

- [ ] **Step 5: Commit release evidence**

```bash
git add docs/openapi.json README.md scripts/tree-security-release-checks.mjs \
  scripts/security-license-allowlist.json \
  docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md
git commit -m "docs(tree): record template blueprint release verification"
```
