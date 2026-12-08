# Adopting Schema-3 Tree Authoring in the Showcase App

**Status:** design for approval
**Date:** 2026-12-09
**Related:** `docs/superpowers/specs/2026-12-08-template-tree-blueprints-design.md`
(on `feat/template-tree-authoring`), `docs/superpowers/reviews/2026-12-08-template-tree-blueprints-security.md`,
`docs/superpowers/specs/2026-12-08-showcase-app-expansion-design.md` (Phase 1)

## Intent

Make the new app (`apps/flowdoc-app/web`) the tree-authoring showcase: create a
tree from a template, see its outline, and add, remove, rename, and move
sections under template policy, with section content edited collaboratively.
The tree model and authoring policy already exist on
`feat/template-tree-authoring`; this project adopts it rather than
reimplementing it, and wires it through the Go BFF's JWT session.

The existing Phase 1 sectioned documents remain. A tree is a different template
kind (schema 3): a structure of content documents, not one document containing
sections. Template choice decides which model the user gets.

## Current state

- **Branch `feat/template-tree-authoring`:** 40 commits from `34e6eea`, 53
  commits behind `main`, complete schema-3 implementation: standalone tree
  templates, canonical `treeGrants`, central authorizer integration, exact
  pinned policy, authoring routes (`/tree/nodes`, `/tree/move`), history,
  restore, recipient-safe SSE at `GET /api/events`, privacy/retention, and a
  sandbox authoring UI (`apps/web/src/treeAuthoring/*`, `TreePage`).
- **Migrations:** `0016_template_tree_blueprints`, `0017_tree_lifecycle_security`.
- **Built-ins:** `flowdoc/default-tree@1.0.0` and
  `flowdoc/owner-only-migration-tree@1.0.0`, published idempotently at server
  startup by `ensureBuiltInTreeTemplates()`.
- **Template gallery:** the server's `TemplateSummary` gains `kind: 'tree'` and
  placement counts for schema 3; schema-1/2 summaries are unchanged.
- **Branch readiness:** the branch's release verification is **BLOCKED — no
  release approval**. Three gates remain at the tip:
  - the client find bounds (2 MiB scan / 2,000 matches) were fixed after the
    verification (`ce51ba0`, with tests) and need re-running;
  - the live Docker proofs (`tree-collaboration-security-e2e.mjs`,
    `test:tree-multi`) could not reach the services through published ports in
    the verification host;
  - the whole-branch security and accessibility review is still outstanding.
- **Residual release gates:** the original verification also leaves the
  full-size Compose load/soak run and the container-memory-growth check
  outstanding. Because this adoption targets the showcase, not a production
  launch, this design records them as accepted residuals in the plan and final
  report rather than blockers. The security proofs, migration proof, and review
  remain required. This is a call for the human partner to confirm.
- **New app:** Phase 1 templates/sectioned documents, cookie-only SPA, Go BFF
  minting bucket-scoped API tokens and document-scoped collab tokens. It emits
  no `treeGrants`, and the tree server accepts tree access only through
  canonical `treeGrants` — a bucket role is never inherited.
- **Merge:** a dry run against the current branch reports four content
  conflicts: `apps/web/src/pages/TreePage.tsx`,
  `packages/react/src/types.ts`, `packages/server/src/collab-config.test.ts`,
  `packages/server/src/collab.ts`.

## Goals

1. Land the tree feature on the current branch with its security gates closed:
   merge, migrations, built-in templates, live proofs, and a whole-branch
   review with findings fixed.
2. The Go BFF mints canonical tree grants for the trees a session is viewing,
   without ever handing a long-lived token to the SPA and without weakening the
   tree authorizer.
3. The app creates a tree from a tree template and routes to `/tree/:id`.
4. The app shows the outline and one section editor at a time, with add/remove/
   rename/move/reparent controls driven only by server-returned policy.
5. Authoring changes propagate to other tabs via the tree event stream, and
   section content collaborates through Hocuspocus.
6. A browser proof covers create → add section → rename → edit content →
   remove section → live update, and existing Phase 1 proofs still pass.

## Non-goals

- Comments, anchors, assets, mentions, mentions-like host data, search, or
  translations in the new app. Comments/anchors are a separate later brainstorm.
- Building a tree template authoring/editor UI. Templates come from the
  registry/built-ins; the app creates and authors trees, not manifests.
- Scoped recipient grants in the demo app. Both demo Dex users are tree-wide
  owners; section-scoped grants are server-complete but the app may expose only
  the owner path in this phase.
- Per-node ACL editing, host-rendered sections, host data, tree-in-tree.
- Migration-grant review and template preview/apply UI in the app. The server
  routes remain, and the sandbox keeps those surfaces; new trees do not need
  them. The app port covers outline authoring only.
- Full-size Compose load/soak and container-memory-growth runs as adoption
  blockers (accepted residual gates; see Current state).
- Rewriting the branch's security model or relaxing `treeGrants`.
- Deleting `apps/web`; it remains the reference sandbox.
- Phase 1 changes to sectioned schema-2 documents.

## Anti-goals

- A BFF that mints tree grants from client-supplied ids without verifying the
  document is a tree in the session's bucket/prefix.
- A SPA that holds or forwards a tree token itself.
- Any widening of access through `role`, document ownership, content ownership,
  or client policy.
- Shipping the authoring UI before the branch's gates close.
- Silent divergence from the branch's policy/hints in the app.

## Constraints

- The tree server's canonical claims and checks are binding: unbound tree-wide
  `{treeId,bucket,prefix,role}` grant, reserved owner semantics, `If-Match:
  "tree-N"` on every mutation, exact pins, template-driven `authoring` hints.
- The Go BFF remains the only token holder; the SPA uses cookies and same-origin
  `/bff` and `/api` paths.
- FlowDoc tokens stay ≤15 minutes; the BFF's current 5-minute TTL is unchanged.
- Tree access is per tree; grants are never inferred from the bucket role.
- The app owns its UI; it may copy the sandbox tree components with tests, but
  imports nothing from `apps/web` at runtime.
- No new runtime dependency; the branch already enforces this.
- Migrations are forward-only in the app stack; the branch's down migrations
  exist for the disposable-database proof.

## Approaches

### A. Integration strategy

1. **Merge the tree branch into a branch cut from the current HEAD** (chosen).
   Keeps Phase 1, preserves the tree branch's history and reviews, resolves
   conflicts once, and gives one branch for BFF/app work.
2. **Land the tree branch on `main` first, then rebase Phase 1.** Cleaner base,
   but blocks on a 36k-line merge and review before any Phase 1 follow-up, and
   rewrites our branch.
3. **Cherry-pick selected commits.** Rejected: the security model is
   cross-cutting; partial adoption is how gaps appear.

### B. How the BFF mints tree grants

1. **Session tree-context cache** (chosen): the SPA tells the BFF it is opening
   a tree (`POST /bff/tree-context`); the BFF verifies the document is a
   readable tree in the session's bucket, caches a bounded grant set on the
   session, and the existing proxy/collab token minting includes those grants.
   The SPA never sees a token.
2. **Return a short-lived tree token to the SPA** and have it send it on tree
   calls. Rejected: reintroduces SPA token handling and a second auth path.
3. **Infer owner from the bucket role** and skip grants. Rejected: directly
   violates the tree security contract (`role` is never inherited).

### C. App UI

1. **Port the sandbox's tree page and authoring components into the app**
   (chosen): own code, copied with tests, adapted to cookie auth and the app's
   API client.
2. **Extract shared tree components into a package.** Rejected for now: the
   sandbox is still the reference and the new app must be readable standalone.
3. **Embed/link the sandbox tree page.** Rejected: not the new app.

## Architecture

```text
Browser /tree/:id
  │ cookie
  ├─ POST /bff/tree-context {treeId} ──► Go BFF
  │                                      verify: readable doc, in bucket,
  │                                      tree probe 200 → cache grant on session
  │
  ├─ GET /api/documents/:id/tree … ─────► BFF proxy ──► Node API
  │                                      Authorization: bucket token
  │                                      + treeGrants from session
  ├─ PATCH/POST/DELETE /tree/nodes … ───► same proxy, If-Match
  ├─ GET /api/events (SSE) ─────────────► same proxy, streamed
  └─ GET /bff/collab-token?documentId=…&treeId=…
                                         verify content ∈ tree, mint doc token
                                         + tree grant
```

| Component | Responsibility |
| --- | --- |
| Tree server (merged) | Schema 3, templates, canonical grants, authoring, SSE, history, security. |
| Go BFF | Session tree context, grant verification/cache, token claims, proxy, collab tokens, SSE passthrough. |
| App tree page | Outline, section editor, authoring controls, events, errors. |
| App gallery | Tree template recognition and creation. |
| Sandbox | Reference implementation; stays on dev auth. |

## Readiness gate (B2.0) — required before any app/BFF work

1. Cut `feat/tree-authoring-app` from the current HEAD and merge
   `feat/template-tree-authoring`. Resolve the four conflicts:
   - `apps/web/src/pages/TreePage.tsx`: branch version (sandbox authoring).
   - `packages/react/src/types.ts` and the two server files: merge both sides;
     keep the branch's tree props/fencing and `main`'s intervening changes.
2. Run migrations 0016/0017 on a disposable database; verify apply, down to 15,
   re-apply.
3. Re-run the fixed find-bound probes/tests from `ce51ba0`; confirm the 2 MiB
   and 2,000-match claims.
4. Run the two live security proofs that were unexecuted:
   `scripts/tree-collaboration-security-e2e.mjs` and `test:tree-multi`. If this
   host cannot publish ports, document the exact infrastructure failure and do
   not claim a pass; the gate remains open for the final review.
5. Run the branch's full suite (`npm test`, typecheck, build, security checks).
6. Whole-branch review against the tree spec and its security review doc; fix
   findings in one wave; re-review. Only then start B2.1.
7. Record the accepted residual load/soak and container-memory gates in the
   plan and final report. They are not run here unless the human partner
   requires them.

Acceptance: a green integration branch whose tree feature passes its
automated, migration, and live security gates (or an explicit, documented
residual gate the human partner accepts), plus a completed whole-branch
review.

## BFF tree grants (B2.1)

### Session tree context

- `POST /bff/tree-context` with `{treeId}`:
  - requires a live session; `treeId` must be a UUID.
  - reads the document with the session's bucket-scoped API token to prove it is
    readable and in the demo bucket/prefix.
  - probes `GET /api/documents/:treeId/tree` with a one-off token carrying a
    single unbound grant `{treeId, bucket, prefix, role}` (role from the
    Authorizer). Only a 200 caches the grant; 404/403 caches nothing and answers
    404/403.
  - session cache is bounded (8 trees, 64 KiB of grants), cleared on logout and
    session expiry.
- Grants are minted only by the BFF from its Authorizer decision plus the
  verified tree; the browser never supplies a role, bucket, prefix, or grant
  array.

### Token minting

- Extend the Go token claims with `treeGrants` matching the server's canonical
  shape. The API proxy includes the session's cached grants on proxied requests;
  the collab endpoint includes the grant for the requested tree.
- `/bff/collab-token` gains an optional `treeId`. For a tree content document it
  requires both ids, verifies the content document is a visible node of that
  tree (using a tree-granted snapshot read), and signs a document-scoped token
  that also carries the tree grant. Unknown/mismatched ids answer 404/403
  without minting.
- Token TTL stays 5 minutes; no token is returned to the SPA except the existing
  collab token.

### Events

- The tree page consumes `GET /api/events?documents=…` (SSE) through the BFF
  proxy. The proxy must stream without buffering; each reconnect gets a freshly
  minted token with the cached grants. The SPA resumes with `afterEventSeq`.

### Failure rules

- Unverified tree, foreign bucket, non-tree document, expired session → no
  grant; the corresponding API call fails with the server's 401/403/404.
- Grant cache is per session; logout clears it; no grant survives a BFF restart
  (sessions are in memory).

## App tree experience (B2.2)

1. **Types and client:** `TreeGrant` (type only), projected tree snapshot,
   authoring requests/results, history types, and `kind: 'tree'` on
   `TemplateSummary`; tree API functions with cookie auth; `If-Match` helpers.
2. **Gallery:** tree templates render as “Tree template · N placements” with no
   block preview; create uses the existing bucket document endpoint and lands
   on `/tree/:id`. Schema-1/2 preview behavior is unchanged.
3. **Routing:** `/tree/:id` renders the tree page; `/doc/:id` probes tree
   context/tree endpoint and redirects tree containers, otherwise renders the
   existing document page.
4. **Tree page:** outline (labels, positions, optional/required markers,
   visibility), selected section editor, connection status, empty/404/403
   states. One editor at a time (the branch's projected provider path), with
   collab tokens minted per content document and tree.
5. **Authoring:** add child/sibling from returned `addOptions`, rename (Enter/
   Escape), move up/down/indent/outdent/parent picker, remove with the server's
   `removeReason` copy and subtree counts; every mutation sends `If-Match` and
   refreshes the projection from the response/event.
6. **Permissions:** controls appear only from `authoring.actions` and
   capabilities; a viewer/commenter gets read-only content and no structure
   controls. Scoped recipient grants are not exposed in this phase.
7. **History:** include the branch's history/restore panel if the port is
   mechanical; otherwise ship it as the first follow-up task. The core
   acceptance is outline + add/remove/rename/move + collaboration.
8. **Docs:** README/operations/design updates: tree templates, tree context,
   authoring, the app's two document models, and the demo owner path.

## Testing

- **B2.0:** branch suites, focused tree authoring/security tests, migrations,
  find-bound probes, live security e2e, whole-branch review.
- **B2.1:** Go tests for context verification, cache bounds/clearing, token
  claims, collab membership rejection, proxy passthrough, no token logging; a
  Node-level proof that a BFF-minted token authors a tree and streams events.
- **B2.2:** app tests for gallery kind handling, routing, outline controls from
  hints, If-Match mutation wiring, permission gating, error states; Playwright
  proof for create → add → rename → edit → remove → second-tab update; existing
  Phase 1 e2e unchanged.

## Risks

- **The branch is not release-approved.** The adoption starts with its gates;
  if the live proofs cannot run here, that gate must be accepted explicitly
  before UI work.
- **New security surface.** The BFF becomes a tree-grant issuer; a verification
  bug could mint a grant for a foreign tree. Mitigation: verify with a
  bucket-scoped read and a one-off probe token, bounded session cache, and
  negative tests.
- **SSE through the Go proxy.** Buffering, timeouts, or header rewriting could
  break events. Mitigation: streaming proxy test, reconnect proof.
- **Two document models.** Sectioned schema-2 docs and schema-3 trees coexist;
  route/probe mistakes could open the wrong page. Mitigation: explicit
  `kind`/tree probe and tests.
- **Merge divergence.** The branch is 53 commits behind; four conflicts now may
  hide semantic conflicts. Mitigation: full suites and live proofs after the
  merge.
- **Scope.** This is a large adoption; three plans (readiness, BFF, app) keep
  each deliverable testable.

## Phases and plans

- **B2.0 Readiness:** merge, migrations, built-ins, gates, review. First plan.
- **B2.1 BFF tree grants:** session context, claims, collab, events, API proof.
- **B2.2 App tree experience:** gallery/routing/page/authoring/e2e/docs.

## What's left to the builder

- Exact conflict resolutions beyond the stated intent.
- The BFF session cache structure and probe-token caching.
- Whether the tree page mounts one editor or the branch's multi-provider path in
  the first ship.
- History/restore inclusion in B2.2 or a follow-up.
- Tree-template creation UX details and copy.
- The exact e2e selectors and fixtures.

## Calls made in this design

- Merge the branch into a branch cut from the current HEAD rather than landing
  it on `main` first. Preserves Phase 1 and the branch's history; costs one
  merge-and-review cycle.
- Do not start BFF/app work until the branch's live gates and whole-branch
  review are closed or explicitly accepted. Cost if wrong: delayed visible
  progress, but no shipped security gap.
- The BFF mints grants through a session tree-context cache, never to the SPA.
  Cost if wrong: a more complex token source.
- Owner-path only in the app; scoped recipient grants stay server-complete but
  unexposed. Cost if wrong: non-owner tree demos remain owner-based.
- Trees are a separate flow from sectioned documents; the app shows both and
  the template kind decides. Cost if wrong: user confusion about which template
  to pick; mitigated by gallery labels.
- The full-size load/soak and container-memory gates are accepted residuals for
  the showcase, not run as adoption blockers. Cost if wrong: a performance or
  memory regression in a production deployment goes unmeasured here.
- Migration-grant review and template preview/apply stay sandbox-only. Cost if
  wrong: existing legacy trees cannot be migrated from the app; new trees work.
- Comments/anchors stay out and get their own brainstorm.
