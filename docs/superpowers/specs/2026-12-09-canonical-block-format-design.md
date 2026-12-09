# Canonical block format — design

## Intent and why

FlowDoc currently stores section content as Yjs state produced by the Lexical
binding. That is the right live-editing format: it supports collaborative
editing, undo, awareness, and the existing Hocuspocus lifecycle. It is a poor
*long-lived* format, though:

- Every consumer that needs the document outside the editor has to hydrate a
  headless Lexical editor: export, import, review digests, search, diff, and
  future agent/Go readers.
- The durable FlowDoc transfer archive embeds Lexical's `SerializedEditorState`
  and records the Lexical version it was written with.
- A future move to another editor (ProseMirror or anything else) would require
  converting stored Yjs documents, historical snapshots, and every consumer
  that reads Lexical JSON.

This design introduces an **editor-neutral canonical block format** that is
owned by FlowDoc and is the format every non-editor consumer reads. Yjs +
Lexical remain the live editing state. Canonical content is derived from that
state, versioned, and only persisted when a consumer needs it.

The immediate goal is optionality and decoupling, not an editor migration. If
Lexical is ever replaced, the migration becomes "new editor + new converters +
a batch conversion of stored Yjs documents", with export, diff, search,
transfer, and agents unchanged.

## Goals

1. Define a versioned, editor-neutral block document with stable identities.
2. Make every non-editor consumer read canonical content instead of Lexical
   JSON: export, import, review projection/digests, search, diff, and future
   agent/Go readers.
3. Preserve enough structure for a lossless round trip through the current
   editor: text marks, links, images, anchors, mentions, lists, tables, line
   breaks, tabs, section boundaries, and stable block/section IDs.
4. Preserve unknown/custom blocks opaquely so consumers never silently drop
   content.
5. Keep Lexical-specific data out of the canonical schema except through
   explicit, typed extension points.
6. Make the format cheap to adopt: derive it on demand first, persist it only
   when a consumer needs it, and never make it the live editing state.

## Non-goals

- Replacing Yjs, Hocuspocus, or Lexical now.
- Making canonical JSON the primary persistence format for live editing.
- Defining a new authoring/permission model. (Section-title permissions are a
  separate feature; the label is a `document_nodes.label` text column, not a
  canonical block.)
- Implementing a ProseMirror editor.
- Solving PDF/docx/Gotenberg rendering. Those live outside this repository; if
  they read Lexical JSON today, moving them to canonical is a follow-up.
- Guaranteeing round-trip fidelity for editor-only state (selection, undo
  stacks, awareness, transient decorators).

## Anti-goals

- A "canonical" format that is Lexical `SerializedEditorState` under a new
  name.
- A sidecar projection that no consumer reads.
- Converting and persisting on every keystroke.
- Breaking existing FlowDoc archives or making old exports unreadable. (Not a
  requirement here: dev data and archives are reset; see Constraints.)
- Two independent content models that drift because only one has round-trip
  tests.

## Constraints

- No new runtime dependency for the live editor path.
- The live document lock and room lifecycle must not be held for long
  conversions.
- Existing limits apply: 512-byte query, 2 MiB scan, 1 MiB result, two-second
  work budget. Canonical reads need their own explicit byte cap.
- Existing authorisation applies to every canonical reader. A canonical store
  must not become an unauthenticated content side channel.
- There is no backwards-compatibility requirement for this project. Existing
  dev documents, history rows, and FlowDoc archives may be reset; there is one
  canonical schema version and one FlowDoc v2 format. If durable archives are
  reintroduced later, they start from v2 with an explicit version policy.
- Every block, including containers, has a stable ID. IDs are the identity
  spine and must survive edits, moves, restores, and template upgrades.

## Current state (what already exists)

- `documents.state` stores `Y.encodeStateAsUpdate` (bytea), optionally
  envelope-encrypted. `document_versions.state` stores the same snapshots for
  history.
- `document_nodes.label` is plain text. Tree structure is editor-neutral SQL.
- `tree_section_blocks` stores block metadata (live block id, stable manifest
  key, type, ordinal, label, instructions, required/readonly/locked) but not
  block text.
- `packages/server/src/tree/section-projection.ts` already derives a
  `ProjectedDocument` from a headless Lexical editor:
  `{sections: {key, blocks}[] | null, blocks: BlockProjection[]}`.
  `BlockProjection` includes `blockId`, `type`, `attrs`, `text`, `format`,
  `inline`, `listItems`, `table`, `assets`, `anchors` and is documented as
  "the canonical, reviewable shape of one live document block". Its `sections`
  branch is for legacy sectioned documents; canonical level 1 is flat and those
  documents are reset.
- `packages/server/src/markdown.ts` derives Markdown on demand from the same
  headless editor. Markdown is an export view, not a lossless canonical form.
- `packages/server/src/flowdoc/*` builds the durable transfer archive.
  `FlowdocManifest.document` is `SerializedEditorState` (Lexical JSON); the
  archive records `lexicalVersion`, node types, and feature flags.
- `search.ts` scans `BlockSummary` (`{id,index,type,text}`) with strict budgets.
- Review digests hash a `BlockProjection` preimage (`section-digest.ts`); the
  digest intentionally excludes live block IDs.

The existing projection is a strong starting point, but it is **review-shaped**,
not a full canonical document:

- `BlockProjection` has no generic `children`; lists and tables are flattened
  into specialised fields.
- Mentions are not projected as inline tokens.
- Image alt/title and other annotations are deliberately excluded from the
  review digest.
- Unknown decorator blocks get `type` + empty `attrs`; their payload is lost.
- There is no `fromCanonical`; the projection is one-way.
- There is no schema version or upgrade path.

## Approaches considered

### A. Promote and extend the existing projection (chosen)

Make `ProjectedDocument`/`BlockProjection` the seed of a versioned canonical
format. Add the missing inline tokens, generic container shape where needed,
`fromCanonical`, and a schema version. Derive on demand first; add persistence
and a FlowDoc v2 profile later.

**Why chosen:** it builds on code that already runs against every live document,
already has stable block IDs and asset/anchor references, and already has a
conformance surface (review digests). It keeps the change incremental and
testable.

**Trade-off:** the review projection and the canonical document must be
separated. The digest needs stability (no annotations, no live IDs); canonical
needs completeness. Sharing the traversal is good; sharing the exact shape is
not.

### B. A new canonical package designed from scratch

Define a new schema and converters in a new package, independent of
`BlockProjection`.

**Why not now:** it duplicates the traversal and node mapping, creates two
representations to keep in sync, and delays the first consumer. It is the right
end state once the canonical schema is stable; it is not the cheapest first
step.

### C. Keep Lexical JSON and accept the migration cost

**Why not:** it leaves every consumer coupled to Lexical, keeps the transfer
archive editor-specific, and makes a future migration a rewrite of every
consumer. The existing code already pays for a projection; making it canonical
is a modest extension.

## Builder-check resolutions

A fresh builder reviewed the first draft. These are the decisions made in
response; they are part of the design, not left to implementation.

1. **Every block has an ID, and no IDs are synthetic.** IDs are generated at
   node creation on the client (and by the server headless editor for templates
   and imports). Table rows, table cells, list wrappers, and all other
   containers get IDs too. The converter never invents an ID at export time;
   a missing ID is a bug, not something to paper over.
2. **Level 1 is flat.** A content document is an ordered `blocks` list. Legacy
   `SectionNode` documents are not supported and are dropped in the dev reset;
   tree structure lives only in the tree-level form.
3. **Unknown nodes require a mirrored registration set.** The server headless
   editor must register every serializable node type the client can produce
   (the server set is currently narrower). If a type is genuinely unknown to a
   consumer, `meta` preserves it for canonical→canonical reads, but the editor
   cannot hydrate it. `canonical → editor → canonical` is only guaranteed for
   registered types; the tests assert that boundary explicitly.
4. **The first shipped FlowDoc archive is v2; there is no v1 compatibility.**
   The archive stays per content document, with `document.canonical.json` plus
   canonical history snapshots, comments, and assets. A tree-level canonical
   document is a separate API/format, not an archive profile. Existing dev
   archives and stored documents are reset, not migrated.
5. **The tree-level form is a content projection, not a full tree snapshot.**
   Structure, labels, and positions come from `document_nodes`; block metadata
   (required/readonly/locked/label/instructions) comes from
   `tree_section_blocks`; text comes from canonical content. Tree metadata wins
   for identity and membership; canonical content wins for text. A full
   authoring/ACL snapshot remains the tree API's job.
6. **Tree-level reads do not promise a global point-in-time.** Each section is
   read under its own document lock and reports the `stateSha256` it converted.
   A coherent cross-section snapshot is a later feature (repeatable-read DB
   snapshot or persisted canonical rows); `treeVersion` alone is not a content
   version.
7. **Missing asset hashes are explicit.** Canonical history/export emits
   `assetStatus: 'missing'` with `sha256: null` for purged or historical
   assets. Live reads with a missing hash fail loudly.

## The format

The canonical format has two levels.

### 1. Canonical content document

One content document, the unit stored in `documents.state` and converted to a
Y.Doc today. It is a flat ordered block list; tree structure lives only in the
tree-level form.

```json
{
  "schemaVersion": 1,
  "blocks": [
    {
      "id": "blk_8f2a",
      "type": "heading",
      "attrs": { "level": 2 },
      "content": [{ "type": "text", "text": "Scope", "marks": ["bold"] }]
    },
    {
      "id": "blk_5c11",
      "type": "paragraph",
      "attrs": {},
      "content": [
        { "type": "text", "text": "See " },
        {
          "type": "link",
          "href": "https://example.test",
          "title": null,
          "content": [{ "type": "text", "text": "the spec" }]
        }
      ]
    }
  ]
}
```

### 2. Canonical FlowDoc (tree-level transfer)

The tree structure is already editor-neutral in SQL. The transfer form joins it
to the section documents:

```json
{
  "schemaVersion": 1,
  "treeVersion": 12,
  "sections": [
    {
      "nodeId": "node_1",
      "parentId": null,
      "position": 0,
      "label": "Overview",
      "sectionTypeKey": "overview",
      "stateSha256": "sha256:...",
      "blocks": [ ... ]
    }
  ]
}
```

Section labels and tree positions come from `document_nodes`, not from the
Y.Doc. `stateSha256` identifies the exact content state converted for that
section; it is the consistency unit for a tree-level read. This keeps the
title/permission feature independent and makes a later coherent-snapshot mode
additive.

### Block shape

```ts
type CanonicalBlock = {
  /** Every block has a stable id, including containers. */
  id: string;
  type: string;
  attrs: Record<string, unknown>;
  content?: CanonicalInline[];
  children?: CanonicalBlock[];
  /** Type-specific data a consumer may not understand. */
  meta?: Record<string, unknown>;
};
```

**Every block has an ID.** The current Lexical `$isIdentifiedBlock` predicate
only covers root children, list items, nested text-bearing blocks, and
decorators, so table rows/cells and list wrappers currently have no ID. That
predicate is extended to include every canonical block node before this format
ships. IDs are generated client-side at node creation and by the server
headless editor for template/import content; the converter never synthesizes
one at export time. A missing ID is a validation error.

The rest of the block shape:

- Leaf/inline blocks use `content`.
- Containers use `children`. Lists use `children` of `list-item` blocks;
  tables use `table-row` → `table-cell` children with span/header attrs.
- `meta` is the explicit extension point for custom/unknown blocks. It must be
  valid JSON and is preserved verbatim by consumers that do not understand the
  type.
- `attrs` is open by type but validated by the type's schema. Examples:
  `heading.level`, `list.start`, `table-cell.colSpan/rowSpan/header`,
  `image.width/height`.
- The top-level `blocks` order is document order. Nested containers define
  their own order.

### Client-generated IDs

Lexical already generates block IDs on the client: `BlockIdExtension` uses
`crypto.getRandomValues` to produce a 21-character base64url ID, stores it in
`blockIdState`, and sets `resetOnCopyNode: true`. That means a copied subtree
gets fresh IDs while a move preserves them. This is exactly the semantics the
canonical format needs.

The required change is the predicate, not the generator. Both the client
`$isIdentifiedBlock` (`packages/react/src/sections/SectionNode.tsx`) and the
server copy (`packages/server/src/section-node.ts`) must include every
canonical block node: table, table row, table cell, list, list item, and any
future container type. The server and client predicates must match; a
conformance test asserts that every registered block type is identified on
both sides.

Rules:

- IDs are generated at creation; canonical export validates, never invents.
- Copy/paste regenerates IDs for the copied subtree (the state's
  `resetOnCopyNode` behavior); moves preserve IDs.
- Duplicate IDs are invalid and are repaired by the existing extension or
  rejected by canonical validation.
- Template seeding, import, agents, and server-side edits create nodes through
  the same headless editor predicate, so they get IDs too.
- Section wrappers are not canonical blocks; in the flat tree model they do not
  appear at all.

### Inline shape

```ts
type CanonicalInline =
  | { type: 'text'; text: string; marks?: CanonicalMark[] }
  | { type: 'linebreak' }
  | { type: 'tab' }
  | { type: 'link'; href: string; title: string | null; content: CanonicalInline[] }
  | {
      type: 'image';
      assetId: string;
      /** Null when the asset is historical or has been purged. */
      sha256: string | null;
      assetStatus: 'present' | 'missing';
      alt?: string;
      title?: string;
    }
  | { type: 'anchor'; anchorType: string; ref: string; label: string; display: string; pinnedVersion?: string }
  | { type: 'mention'; id: string; label: string }
  | { type: 'unknown'; nodeType: string; meta: Record<string, unknown> };

type CanonicalMark =
  | { type: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code' | 'subscript' | 'superscript' | 'highlight' }
  | { type: 'link'; href: string; title: string | null }
  | { type: string; attrs?: Record<string, unknown> };
```

Notes:

- Text marks may be a string list or typed objects. Typed objects are preferred;
  the v1 schema accepts strings for the built-in mark names and typed objects
  for everything with attributes.
- Images carry `assetId` and `sha256` so the canonical document is
  self-verifying against the CAS. Asset bytes never live in the canonical JSON.
  A historical or purged asset may legitimately have no hash; it is emitted
  with `assetStatus: 'missing'` and `sha256: null`. A current/live document
  with a missing asset hash still fails loudly, because that indicates broken
  data rather than history.
- Mentions are important: they are user-visible content and currently lost by
  the review projection. They must be a first-class inline token.
- Comments are **not** inline marks. Comment threads already reference block
  IDs in `comment_threads` and the FlowDoc comments file. Canonical documents
  do not embed them; a tree-level canonical export can include comments as a
  separate file, matching today's archive.
- Image annotations (alt/title) are included in canonical but excluded from the
  review digest, preserving approval stability.

### Identity rules

- Every block `id` is the live block ID (`$getBlockId`) and is stable across
  edits, moves, and restores. It is the join key for comments, locks, review
  digests, search, diff, and containment.
- A copy/paste creates new block IDs in the destination; two blocks with the
  same `id` in one document are invalid. A move preserves the ID.
- A split/merge follows the existing editor's ID rules; the canonical
  converter preserves whatever IDs the live document carries.
- Section `nodeId` is the tree node ID. There is no Y.Doc section key in the
  canonical format; level 1 is flat and tree structure belongs to the
  tree-level form.
- When a block is copied to a different document, IDs are regenerated and
  references (comments, anchors) are not silently rebound.

## Conversion model

### Two-way converters, one registry

Every block type registered by the editor implements:

```ts
type CanonicalHandler<TNode> = {
  type: string;
  schema: CanonicalTypeSchema;
  toCanonical(node: TNode): CanonicalBlock | CanonicalInline;
  fromCanonical(block: CanonicalBlock | CanonicalInline): TNode;
};
```

- `toCanonical` is pure and must not mutate the editor.
- `fromCanonical` must set every block's ID explicitly; it must not generate a
  new ID when the canonical block has one.
- A registry-level CI test iterates every registered node type and fails if a
  type has no handler. This is the "a new block type cannot ship without a
  converter" rule.
- Built-in inline nodes are handled centrally; custom decorator nodes register
  their own inline/block handlers.

### Shared schema, per-side converters

The canonical schema and TypeScript/Go types should be generated from one
source (JSON Schema or protobuf). The converters live on each side of the
editor (server headless Lexical, client Lexical), because each side has its own
node classes. A shared conformance suite runs the same fixtures through both
and compares canonical output.

The existing server `mention-node.ts` and the client `MentionNode` are an
example of duplicated node definitions; the conformance suite is what prevents
their canonical forms from drifting.

### Round-trip tests

- `Lexical -> canonical -> Lexical -> canonical` is idempotent for every
  fixture.
- `canonical -> Lexical -> canonical` preserves every `id`, `type`, `attrs`,
  `content`, `children`, and `meta`.
- Canonical → canonical preserves unknown blocks through `meta` without loss.
  Editor round-trip is guaranteed only for registered types; the boundary is
  asserted explicitly.
- Golden fixtures cover: empty document, paragraphs, headings, all marks,
  links, images, anchors, mentions, bullet/numbered/check lists with nesting,
  tables with spans/header cells, line breaks, tabs, and a custom block.

## Production pipeline

### Stage 1 — derive on demand (first delivery)

Extend the existing headless projection in
`packages/server/src/tree/section-projection.ts` (or a sibling canonical
module) to emit the canonical document. Add a canonical read endpoint for the
first consumer. No new persistence, no new worker.

- Reuse the document lock/live-room path already used by `projectDocument`.
- Enforce a canonical byte cap; return 413 before building an unbounded JSON
  string.
- Cache within the request only. No cross-request cache yet.
- Keep `projectDocument`/`BlockProjection` for review digests; add a separate
  canonical projection so review stability is not coupled to canonical
  completeness.

### Stage 2 — persist a hashed snapshot when a consumer needs it

When a consumer needs canonical content without opening a room (export at
scale, search index, agents, Go services), persist:

```
document_canonical (
  document_id     text not null,
  state_sha256    text not null,
  schema_version  integer not null,
  bytes           bytea not null,
  created_at      timestamptz not null default now(),
  primary key (document_id, state_sha256)
)
```

- Write after the existing debounced store, from the same state snapshot.
- Deduplicate by `state_sha256`; no write when the content hash is unchanged.
- Retention follows `document_versions`; a canonical row is immutable.
- Do not write on every keystroke; use the same coalescing window as history.
- If the JSON is large, store it in object storage and keep a pointer + hash in
  Postgres. The first implementation can use `bytea` until a size threshold is
  measured.

### Stage 3 — FlowDoc transfer v2 (per content document)

Add a canonical document entry to the per-document transfer archive, for
example `document.canonical.json`, and set the FlowDoc `formatVersion` to 2.
Canonical history snapshots use the same converter per version.

- The archive remains per content document, matching the current
  `source.documentId`/`source.revision` contract. A tree-level canonical
  document is a separate endpoint/format, not a new archive profile.
- There is no v1 import path. Existing dev archives are reset; the importer
  accepts v2 only. If durable archives are reintroduced later, they start at
  v2.
- Export defaults to v2 after the converter conformance suite and a browser/CLI
  migration proof pass.
- Drop `lexicalVersion` and Lexical node-type metadata from v2 unless a
  consumer still needs them for diagnostics.
- Never rewrite an existing archive in place.

### Stage 4 — move consumers

Move consumers one at a time, behind tests:

- **Search**: build the search text from canonical blocks instead of
  `BlockSummary`. Keep the existing budgets and the 100-match cap.
- **Diff**: every block has an `id`; structural changes are add/remove/move,
  text changes are block-local. Section labels come from tree metadata.
- **Transfer/import**: read canonical v2; use `fromCanonical` to build a fresh
  Y.Doc/Yjs state on import.
- **Agents/Go**: read canonical JSON through an authorized endpoint; generate
  Go types from the schema.
- **Export renderers** (HTML/Markdown/docx/PDF): read canonical. Markdown
  remains a derived export view, not the canonical source.

## Versioning and compatibility

- `schemaVersion` is a positive integer. Consumers reject an unknown major
  version with a clear error; they must not silently drop fields.
- Upgrades are small pure functions:
  `migrateCanonical(document, fromVersion, toVersion)`.
- Additive optional fields do not require a bump; renamed/removed fields and
  semantic changes do.
- `meta` and unknown `type` values are preserved verbatim.
- The FlowDoc `formatVersion` and the canonical `schemaVersion` are separate.
  A FlowDoc v2 archive records both.
- There is no v1 compatibility surface. The first shipped format is v1
  canonical; the first shipped archive is v2. Existing dev data is reset rather
  than migrated.

## Security

- Canonical reads go through the same document/tree authorisation as the
  existing document APIs. The canonical store is not a public content cache.
- Object-store keys are opaque and bucket-scoped; the content hash alone must
  not grant access.
- Canonical JSON at rest follows the document's encryption policy. If stored in
  Postgres, either encrypt the bytes or rely on the same storage protections as
  `documents.state`; do not weaken the current policy.
- Asset references (`assetId`, `sha256`) are not signed URLs. Asset bytes still
  use the existing asset authorisation.
- Canonical exports inherit the existing redaction/feature policy
  (`FlowdocFeatures`; comments/history inclusion).

## Limits and performance

- Canonical projection holds the per-document lock; keep it to one pass and
  avoid large intermediate strings.
- Define `maxCanonicalBytes` (for example 8 MiB) and reject with 413 before
  serializing beyond it.
- Measure conversion cost on the largest legal document; if it exceeds the
  request budget, move persistence to the debounced store path rather than
  blocking reads.
- Search and diff remain bounded by the existing input budgets.

## Testing

- Schema validation for every golden fixture.
- Round-trip property tests (editor side and server side).
- A registry test that every node type has a handler.
- Unknown-type preservation tests.
- Asset hash integrity tests (canonical image references match the CAS).
- Conformance tests comparing server and client canonical output.
- Budget tests: oversized document rejected; search/diff keep their caps.
- A transfer test: a v2 archive exports and re-imports; a v1 archive is
  rejected with a clear error.
- A browser proof: edit a document with every block type, export, re-import,
  and confirm the canonical document and the live content agree.

## Rollout

1. Add the canonical types/schema and converters for the built-in node set;
   land round-trip and registry tests. Keep the existing projection unchanged.
2. Add the on-demand canonical projection and one read endpoint. Ship it dark.
3. Move one consumer (recommended: export or diff) and prove it in a browser
   proof.
4. Add persistence only if the chosen consumer needs it.
5. Add FlowDoc v2 and move import/export.
6. Move the remaining consumers and generate Go types.

Do not bundle this with the section-title permission work. The title feature is
a small, independent change to `document_nodes.label` and the tree authoring
policy.

## Decisions left to the builder

- The exact nested representation for tables and lists (nested `children` is
  recommended; it maps cleanly to ProseMirror and is less lossy than the
  current flattened `ProjectedTable`).
- Where the shared schema/types live (a new package vs `packages/react` plus a
  server-side mirror) and how Go types are generated.
- Whether the first persisted form is Postgres `bytea` or object storage.
- The `maxCanonicalBytes` value and retention policy.
- Whether image annotations are included in the review digest (recommendation:
  no, keep the digest stable; include them in canonical).
- When to default FlowDoc export to v2.
- The exact generator string format and the final predicate set for container
  nodes (the existing 21-character base64url ID and `resetOnCopyNode` behavior
  are the starting point).

Settled by this design (do not reopen without cause): every block, including
containers, has a required ID; IDs are client/server generated at creation and
never synthesized at export; level 1 is flat; there is no v1 compatibility and
dev data is reset; the server must mirror the client node set; FlowDoc v2 is
per content document; the tree-level form is content-only; tree-level reads
report per-section `stateSha256`; missing asset hashes are explicit.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| Dual-model drift | High | Registry completeness test, round-trip fixtures, shared conformance suite. |
| Lossy custom nodes | High | `meta` extension point, opaque preservation, unknown-type tests. |
| Container-ID coverage | High | Extend the client and server `$isIdentifiedBlock` predicates, registry test, duplicate-ID validation. |
| Transfer-format change | High | One v2 format, dev data reset, explicit rejection of v1 archives. |
| Conversion cost / lock time | Medium | One-pass projection, byte cap, persist on the debounced store path if needed. |
| Storage growth | Medium | Content-hash dedupe, retention tied to versions, object storage for large docs. |
| Schema evolution | Medium | Versioned schema, pure upgrade functions, reject unknown majors. |
| Search/diff regressions | Medium | Move consumers one at a time behind existing budget tests. |
| Security side channel | Medium | Same authorisation, encrypted at rest, opaque object keys. |
| Scope creep | High | This is its own project; do not bundle it with title permissions or editor migration. |

## Success criteria

- A document with every supported block type round-trips canonical → editor →
  canonical without losing identity or content.
- Export, import, diff, and search read canonical JSON, not Lexical JSON.
- A FlowDoc v2 archive can be imported into a fresh Y.Doc through
  `fromCanonical`.
- A future editor migration can be described as "new editor + new converters +
  batch conversion of stored Yjs documents"; no export/diff/search/agent
  consumer needs a rewrite.
- The live editing path (Yjs, Hocuspocus, Lexical) is unchanged in latency and
  behavior.
