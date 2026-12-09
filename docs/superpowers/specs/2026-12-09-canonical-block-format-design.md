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
- Breaking existing FlowDoc archives or making old exports unreadable.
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
- FlowDoc archives are durable. `formatVersion: 1` (Lexical JSON) must remain
  importable forever, or until an explicit deprecation policy says otherwise.
- Block IDs and section IDs are the identity spine. They must survive edits,
  moves, restores, and template upgrades.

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
  "the canonical, reviewable shape of one live document block".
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

## The format

The canonical format has two levels.

### 1. Canonical section document

One content document, the unit stored in `documents.state` and converted to a
Y.Doc today:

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
      "blocks": [ ... ]
    }
  ]
}
```

Section labels and tree positions come from `document_nodes`, not from the
Y.Doc. This keeps the title/permission feature independent.

### Block shape

```ts
type CanonicalBlock = {
  id: string;
  type: string;
  attrs: Record<string, unknown>;
  content?: CanonicalInline[];
  children?: CanonicalBlock[];
  /** Type-specific data a consumer may not understand. */
  meta?: Record<string, unknown>;
};
```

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

### Inline shape

```ts
type CanonicalInline =
  | { type: 'text'; text: string; marks?: CanonicalMark[] }
  | { type: 'linebreak' }
  | { type: 'tab' }
  | { type: 'link'; href: string; title: string | null; content: CanonicalInline[] }
  | { type: 'image'; assetId: string; sha256: string; alt?: string; title?: string }
  | { type: 'anchor'; anchorType: string; ref: string; label: string; display: string; pinnedVersion?: string }
  | { type: 'mention'; id: string; label: string }
  | { type: 'unknown'; nodeType: string; meta: Record<string, unknown> };

type CanonicalMark =
  | { type: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'code' | 'subscript' | 'superscript' | 'highlight' }
  | { type: 'link'; href: string; title: string | null }
  | { type: string; attrs?: Record<string, unknown> };
```

Notes:

- Text marks may be a string list or typed objects. Typed objects are preferred
  going forward; a v1 parser accepts strings for the built-in marks.
- Images carry `assetId` and `sha256` so the canonical document is
  self-verifying against the CAS. Asset bytes never live in the canonical JSON.
- Mentions are important: they are user-visible content and currently lost by
  the review projection. They must be a first-class inline token.
- Comments are **not** inline marks. Comment threads already reference block
  IDs in `comment_threads` and the FlowDoc comments file. Canonical documents
  do not embed them; a tree-level canonical export can include comments as a
  separate file, matching today's archive.
- Image annotations (alt/title) are included in canonical but excluded from the
  review digest, preserving approval stability.

### Identity rules

- Block `id` is the live block ID (`$getBlockId`) and is stable across edits,
  moves, and restores. It is the join key for comments, locks, review digests,
  search, and diff.
- A copy/paste creates new block IDs in the destination; two blocks with the
  same `id` in one document are invalid.
- A split/merge follows the existing editor's ID rules; the canonical
  converter preserves whatever IDs the live document carries.
- Section `nodeId` is the tree node ID, not the Y.Doc section key. The Y.Doc
  section key is an editor-internal detail and must not leak into the canonical
  transfer format.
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
- `fromCanonical` must set the block ID explicitly; it must not generate a new
  ID when the canonical block has one.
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
- `canonical -> Lexical -> canonical` preserves `id`, `type`, `attrs`,
  `content`, `children`, and `meta`.
- Unknown blocks round-trip through `meta` without loss.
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

### Stage 3 — FlowDoc transfer v2

Add a canonical document entry to the transfer archive, for example
`document.canonical.json`, and bump the FlowDoc `formatVersion` to 2.

- Import accepts both v1 (Lexical JSON) and v2 (canonical).
- Export defaults to v2 only after the converter conformance suite and a
  browser/CLI migration proof pass.
- Keep `lexicalVersion` and node-type metadata for v1 compatibility.
- Never rewrite an existing archive in place.

### Stage 4 — move consumers

Move consumers one at a time, behind tests:

- **Search**: build the search text from canonical blocks instead of
  `BlockSummary`. Keep the existing budgets and the 100-match cap.
- **Diff**: compare canonical blocks by `id`; structural changes are
  add/remove/move, text changes are block-local. Section labels come from tree
  metadata.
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
- A migration test: FlowDoc v1 archive imports; v2 exports and re-imports.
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
- Whether canonical snapshots are per section document or per tree; the
  recommendation is per section document for storage and a tree-level join for
  transfer.
- How strongly to validate unknown blocks: preserve + validate `meta` only, or
  reject unknown types at import.
- The `maxCanonicalBytes` value and retention policy.
- Whether image annotations are included in the review digest (recommendation:
  no, keep the digest stable; include them in canonical).
- When to default FlowDoc export to v2.

## Risks

| Risk | Severity | Mitigation |
|---|---|---|
| Dual-model drift | High | Registry completeness test, round-trip fixtures, shared conformance suite. |
| Lossy custom nodes | High | `meta` extension point, opaque preservation, unknown-type tests. |
| Transfer-format migration | High | New FlowDoc `formatVersion`, keep v1 import forever, never rewrite archives. |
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
