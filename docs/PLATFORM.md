# Platform strategy: from demo to reusable collaboration layer

This is the CTPO-level plan for turning the current MVP into something another
product can adopt and extend without forking the editor.

## Product position

The product is **an embeddable collaborative document layer**, not a finished
docs app:

- The React package is the integration surface for host applications.
- The server is a standalone service with a stable HTTP contract.
- MCP is the agent surface.
- Comments, translation, and auth are adapters, not hard-wired features.
- The sandbox web app is a reference consumer, not the product.

The success test is: a host team can install the React package, point it at a
deployed server, inject their own comments/translation/auth providers, and add
custom Lexical nodes without editing our source.

## What “professional state” means

### 1. Stable public contracts

The following are versioned public APIs:

- `CollaborativeEditor` props and callbacks
- `CommentsAdapter` and `TranslationAdapter`
- HTTP routes in `docs/API.md`
- MCP tool names and payloads
- CSS custom properties and `lce-` class prefix
- Database schema (migration-managed)

Anything not listed is internal.

### 2. Extension points

| Extension | Contract | Default |
| --- | --- | --- |
| Comments | `CommentsAdapter` | Postgres-backed HTTP adapter |
| Image comments | Normalized image anchor on a comment thread | Pins + lightbox annotate flow |
| Assets | `AssetsConfig` upload/fetch adapter | Encrypted S3 proxy + responsive variants |
| Host anchors | `HostAnchorConfig` create/render | Host-owned component; opaque ref in the document |
| Translation | `TranslationAdapter` | HTTP adapter; mock provider for dev |
| Auth | `auth.ts` seam (`getRequestUser`, `assertDocumentExists`, Hocuspocus auth) | Header/opaque token, dev fallback |
| Persistence | Hocuspocus Database extension | Postgres |
| Editor nodes | Lexical extension array prop | Rich text, lists, links, tables, marks, block IDs |
| Toolbar/UI slots | Render props / feature flags | Built-in toolbar, gutter, comments |
| Theming | `--lce-*` CSS variables + `className` | Light theme |

### 3. Packaging

- `flowdoc` has no server or Postgres dependency. It talks to
  HTTP/WebSocket endpoints passed by the host.
- `@lexical-collab/server` can run as a service; it must not require the React
  package.
- `@lexical-collab/mcp` is a thin stdio client.
- Every package gets its own README, `exports`, `files`, peer dependencies,
  and semver.
- The root workspace stays private; release is per package.

### 4. Quality gates

A release candidate must pass:

```text
npm run typecheck
npm test
npm run build
npm run smoke:collab
npm run smoke:history
npm run smoke:crypto
npm run smoke:mcp
npm run e2e
```

Plus:

- integration guide tested against a clean app
- Arabic/RTL screenshot
- accessibility pass on floating UI (Escape, focus restore, labels)
- migration from the previous schema version
- no secrets in client bundles

### 5. Production concerns

Not all are in Phase 1, but the platform must leave room for them:

- signed document access and per-document roles (shipped)
- encryption at rest with OpenBao (shipped)
- encrypted image assets and annotations (shipped)
- rate limiting and request size limits (shipped at the instance layer:
  per-client token buckets plus connection caps; distributed edge rate
  limiting is delegated to the production ingress and is not configured in
  the shipped example ingress config)
- structured logs and request ids (shipped)
- DB migrations instead of `CREATE TABLE IF NOT EXISTS` (shipped)
- backup/restore runbook (shipped:
  [`docs/runbooks/disaster-recovery.md`](runbooks/disaster-recovery.md))
- horizontal scale (shipped: shared rooms with Redis fan-out, no affinity
  routing, Postgres-authoritative writes under per-document advisory locks)
- translation provider cost controls and caching

## Translation roadmap

### Phase 1 — manual translation + read-only side-by-side

**Status:** shipped in the sandbox (M1), with E2E coverage and an Arabic RTL
screenshot.

**Ship:** translation adapter, server cache, translate button, language
selectors, read-only translated pane, Arabic RTL.

**Exit criteria:** a host can pass a custom `TranslationAdapter`; the sandbox
translates a document and renders it side by side; Arabic target pane is RTL;
translation is cached by source hash; no translated text enters the source Yjs
document.

### Phase 2 — live translation

**Status:** shipped on the same adapter contract: block-level hashing, changed
blocks only, cache reuse, Live toggle, and status indicator.

**Exit criteria met:** typing in the source updates the target within a bounded
time; unchanged blocks are not re-sent; a stale/failed translation never
corrupts the source.

**Not shipped yet:** per-document cost visibility. Provider usage/cost
reporting is a production-hardening item, not part of the current release.

### Phase 3 — editable translated documents

**Gate:** requires a conflict policy. Do not ship until we decide how a human
edit in the target language reconciles with a new source edit.

**Options:** source-of-truth with target suggestions; per-language documents
with manual merge; CRDT-per-language with translation as a proposal. This is a
product decision, not just engineering.

### Phase 4 — agent translation tools

**Ship:** MCP `list_translations`, `get_translation`, `translate_document`.

**Exit criteria:** an agent can translate, read, and refresh a document without
touching Postgres or Yjs directly.

## Milestones

| Milestone | Scope | Exit |
| --- | --- | --- |
| **M0 Platform contract** | public exports, adapter docs, package READMEs, integration guide, CI | a host can integrate from docs without reading source |
| **M1 Translation Phase 1** | adapter, server cache, side-by-side, Arabic RTL | E2E + host adapter test |
| **M2 Translation Phase 2** | live debounce/cache | bounded-latency E2E |
| **M3 Translation Phase 3** | editable target + conflict policy | product decision + tests |
| **M4 Translation Phase 4** | MCP tools | smoke test |

## Non-goals for the first professional release

- Hosted multi-tenant SaaS
- Real-time two-way translation without a conflict policy
- A full Notion clone (databases, synced blocks, permissions UI)
- Public plugin marketplace
- Mobile native SDKs

## First release decision

Ship **M0 + M1** as the first professional slice. It proves the extension
model with a real feature and gives hosts something useful immediately.
Phase 2 shipped on the same contract; Phase 3 waits for the conflict decision.
