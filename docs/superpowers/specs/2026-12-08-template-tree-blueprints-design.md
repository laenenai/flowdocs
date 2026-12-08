# Template-defined tree blueprints with host-rendered sections

**Status:** draft for review
**Date:** 2026-12-08
**Related:** [`2026-12-07-document-tree-architecture-design.md`](2026-12-07-document-tree-architecture-design.md), [`2026-12-08-tree-history-time-travel-design.md`](2026-12-08-tree-history-time-travel-design.md), [`2026-12-04-host-anchors-images-annotations-design.md`](2026-12-04-host-anchors-images-annotations-design.md)
**Decision in one line:** every schema-3 tree template is a complete standalone
manifest with an explicit ACL matrix and structural policy; cloning the built-in
default is only a one-time authoring copy, each tree pins an exact immutable
version, and restore never replays policy or ACLs.

## Intent

A template should describe a complete work artifact: its initial hierarchy,
repeatable section types, required and optional structure, who may read or edit
each section, what an owner may add/rename/move/remove, and host-owned surfaces
such as tasks and events. Instantiating the template produces an ordinary
FlowDoc tree with stable node IDs and exact structure history. It does not
produce a second, hand-maintained policy or ACL system alongside the template.

The tree is the composition boundary. FlowDoc owns hierarchy, labels,
content-document pointers, template provenance, derived section access,
structural policy, history, and restore. A host owns its renderer, records, and
record-level authorization. A FlowDoc section grant never grants host data.

This supersedes the earlier schema-3 sketch in the tree architecture document
that put recursively nested `sections` and blocks in the same manifest. A tree
blueprint is a distinct template kind; schema-1 and schema-2 document templates
retain their current meaning.

## Current state and constraints

- `TemplateManifest` is currently a schema-1/2 superset type with required
  `blocks` and `checks`. Published registry rows are immutable by
  `(template_id, version)`, carry a manifest hash, and documents pin their
  creating template ID and version.
- A tree has one real root. Every current `document_nodes` row has `parentId`,
  integer `position`, `kind: "section"`, a label, a non-null
  `contentDocumentId`, and a materialized node ACL.
- The filtered tree projection is the security boundary. Parent access bounds
  child access, hidden subtrees are omitted, and visible positions are
  reindexed. The owner bypass lets the owner administer every node.
- Tree moves use `If-Match: "tree-N"`. Every mutation appends one durable event
  and one immutable full-tree snapshot in the same transaction.
- Phase 1a history and restore are owner-only. Restore never restores section
  content or historical ACLs. This design migrates every legacy tree to the
  built-in default template and derives all restored-node ACLs from the
  **current** pin; the legacy non-owner-empty re-add rule is not carried forward.
- The web tree page assumes every visible node has a content document and
  mounts a collaborative editor. Host sections need an explicit content
  discriminator, not a fake content document.
- Existing host anchors establish the integration boundary: opaque config is
  untrusted, the host renderer uses its own session, the editor does not fetch
  host records, and failures use an error boundary and label-only fallback.

## Goals

- Ship a working, versioned built-in default tree template and let deployments
  configure which exact standalone default template new trees receive.
- Define initial structure, repeatable section types, authoring policy, and a
  complete ACL role matrix in one standalone immutable tree-template version.
  Clone-from-default is a one-time copy with no retained lineage.
- Compile initial placements into ordinary flat nodes with stable IDs, then
  permit only template-authorized structural mutations.
- Derive every templated node's effective policy and capabilities from the
  current pin; return action hints with the filtered tree and enforce them again
  on every mutation and content admission.
- Make add, rename, reorder, reparent, removal, required/optional presence,
  allowed child types, and child-count limits template-controlled.
- Retain section content documents on removal so history can reattach them.
- Keep structure, policy, and ACL history exact for audit without making
  historical policy or ACLs live again during restore.
- Give hosts a narrow rendering contract that cannot turn a FlowDoc grant into
  host data access.
- Migrate every existing tree to the built-in default with stable node/content
  IDs and new audit history; old snapshots remain readable, but legacy trees
  need no ongoing backwards-compatible policy or ACL path.

## Non-goals

- Host data storage or rendering by FlowDoc.
- A third-party section marketplace or executable manifest renderer.
- A versioned shared section-type library in this phase.
- Host-record events over FlowDoc tree SSE.
- Tree-wide acceptance, host completion aggregation, or cross-system atomic
  transactions.
- Recursive tree-in-tree instantiation. A document content descriptor may
  reference only a schema-1 or schema-2 document template.
- Per-node ACL editing, cross-template composition, and lineage tracking in v1.
  Every custom template is standalone; cloning never creates a persistent link.
- Content-document GC before history retention rules exist.
- Replacing per-document content history with tree history.

## Anti-goals

- Re-rendering live structure from the newest template on every read.
- Treating `kind: "tree"` as a schema-2 block document.
- Creating fake Yjs documents for host sections.
- Treating manifest `edit` as document-policy `write` inside a tree node ACL.
- Mutating a templated node's ACL independently of its pinned template.
- Hardcoded legacy/ACL/policy fallbacks outside the current standalone template,
  including inherited grants or silently substituting the default for a missing
  pin.
- Returning restricted placeholders for hidden nodes.
- Putting host credentials, API responses, or signed URLs in `hostConfig`,
  events, or snapshots.
- Replaying historical ACLs, authoring policy, or template pins during restore.
- Deleting a content document as a side effect of removing its tree node.

## Approaches considered

### A. Extend document templates with recursive sections

Reuse schema 2, allow sections to contain sections, and represent host surfaces
as special blocks.

- **Pros:** one manifest family and one instantiation pipeline.
- **Cons:** conflates Yjs blocks with ACL-bound tree nodes and weakens the
  document/tree lifecycle boundary.
- **Verdict:** rejected. A distinct `schema: 3, kind: "tree"` keeps both models
  explicit.

### B. Keep a fully live template projection

Store only a template reference and derive hierarchy and ACLs from the newest
version on every read.

- **Pros:** little instance metadata and automatic propagation.
- **Cons:** publication silently changes every instance; stable identity,
  intentional upgrades, and exact structure history become unsafe.
- **Verdict:** rejected. Only policy resolution is live against the **pinned**
  version; structure is compiled once and changed explicitly.

### C. Materialize policy and ACLs on nodes, then edit them independently

Copy all policy and grants at instantiation and expose per-node policy/ACL
writes.

- **Pros:** reads need no manifest and arbitrary exceptions are easy.
- **Cons:** creates competing authorities, stale template rules, silent access
  divergence, and difficult upgrade/restore semantics.
- **Verdict:** rejected for template-pinned trees. Snapshot copies are audit
  evidence, not authority. The cost of loading a small pinned manifest on reads
  is preferable to two writable sources of truth.

### D. Compile structure; derive policy and ACLs from the current pin (chosen)

Allocate stable node/content-document IDs at instantiation. Persist structure,
content bonds, and provenance. Every manifest is standalone and carries its own
complete default ACL/policy; section-type or placement ACLs select complete
same-manifest replacements. Resolve against the exact pin on every read or
mutation. New immutable versions and explicit preview/apply are the only upgrade
path. Clone-from-default copies bytes once for authoring convenience and records
no source relationship.

- **Pros:** one self-contained policy authority, deterministic pinning, stable
  identity, exact history, deny-on-omission security, and no propagation or
  manual ACL drift.
- **Cons:** reads need the pinned manifest; complete matrices are more verbose;
  clones intentionally duplicate policy and need explicit version upgrades.
- **Verdict:** chosen. Small tree/manifest budgets make lookup cost and explicit
  duplication acceptable; propagation would make independent trees surprising.

## Domain model

### 1. Manifest identity and a real discriminated union

Schemas 1 and 2 remain document manifests and do not gain `kind`. Schema 3
requires `kind: "tree"`; schema 3 without it, or `kind: "tree"` on schema 1/2,
is invalid. Registry identity, SemVer, scope, immutable versions, and manifest
hashes are unchanged.

The TypeScript domain must reflect that distinction rather than making blocks
optional:

```ts
type DocumentTemplateManifest =
  | Schema1DocumentTemplateManifest
  | Schema2DocumentTemplateManifest;

type TreeTemplateManifest = {
  schema: 3;
  kind: "tree";
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Complete standalone default; overrides replace a whole node ACL map. */
  acl: Record<string, TreeTemplateRole>;
  /** Complete template-level policy baseline declared in this manifest. */
  authoring: TreeAuthoringPolicy;
  sectionTypes: Record<string, TreeSectionType>;
  /** Required on the built-in only; inert after the one-time backfill. */
  legacyMigration?: {rootPlacement: string; sectionType: string};
  tree: {root: TreePlacement};
};

type TemplateManifest = DocumentTemplateManifest | TreeTemplateManifest;
```

`schema` is the primary discriminator; `kind` is required and checked for
schema 3. `parseTemplateManifest` branches before reading any document-only or
tree-only field and preserves schema-1/2 normalization byte-for-byte.

This is a deliberate consumer refactor, not only a parser addition:

- registry `summarize()` branches: document manifests retain block counts;
  tree manifests report required/optional **placement** counts plus
  `kind: "tree"`;
- the document-create route branches and sends only document manifests to
  `buildTemplateState`; schema 3 goes to tree compilation;
- `buildTemplateState`, requirements, checks, reviews, locks, document restore,
  and document policy APIs accept `DocumentTemplateManifest`, preventing a tree
  manifest from entering block/workflow code;
- tree policy/ACL resolution accepts `TreeTemplateManifest`;
- manifest hashing accepts the union without changing canonical JSON rules.

### 2. Standalone default template and no hidden fallbacks

**Design principle: every manifest is self-contained.** Runtime reads the exact
standalone pinned manifest. Same-manifest defaults are allowed only where this
document defines them; there is no cross-template lookup, grant inheritance,
legacy policy, implicit non-owner grant, or fallback section type.
Creation-time selection of the configured default and one-time legacy migration
choose a template explicitly; an unavailable or invalid pin never substitutes
the default or any other manifest.

The deployment registry ships an immutable deployment-scoped template
`flowdoc/default-tree@1.0.0`. Its complete conceptual baseline is:

```yaml
schema: 3
kind: tree
id: flowdoc/default-tree
version: "1.0.0"
defaultLocale: en
label: {en: Default tree}
acl:
  owner:
    label: {en: Owner}
    capabilities: [read, comment, edit, review, manage_tree]
  editor:
    label: {en: Editor}
    capabilities: [read, comment, edit]
  viewer:
    label: {en: Viewer}
    capabilities: [read]
  commenter:
    label: {en: Commenter}
    capabilities: [read, comment]
  reviewer:
    label: {en: Reviewer}
    capabilities: [read, comment, review]
authoring:
  presence: optional
  removal: subtree
  addChildren: any
  minChildren: 0
  maxChildren: null
  renamable: true
  movable: {reorder: true, reparent: true}
sectionTypes:
  document:
    label: {en: Section}
    content: {kind: document}
legacyMigration:
  rootPlacement: root
  sectionType: document
tree:
  root:
    key: root
    type: document
    label: {en: Tree}
    authoring:
      presence: required
      removal: forbid
      addChildren: any
      minChildren: 0
      maxChildren: null
      renamable: true
      movable: {reorder: false, reparent: false}
    children: []
```

This works out of the box: an owner can add ordinary document sections anywhere,
rename/reorder/reparent them, and remove them with retained-content `subtree`
semantics; the root is required and immovable; all listed role mappings are in
the manifest. `legacyMigration` explicitly identifies the root placement and
section type used by the one-time backfill; it is not a live legacy policy.
There is no separate baseline in server code.

The deployment configuration surface is one environment/config value,
`FLOWDOC_DEFAULT_TREE_TEMPLATE`, whose value is a compact JSON object with
exactly two keys:

```json
{"id":"acme/project-brief","version":"1.0.0"}
```

The parsed internal field is named `defaultTreeTemplate`. Startup validation
rejects malformed JSON, missing/extra keys, blank IDs, invalid SemVer, ranges,
`latest`, and wildcard versions. When the variable is unset, the fallback is
exactly `{"id":"flowdoc/default-tree","version":"1.0.0"}`. When it is set but
invalid, startup/readiness fails; there is no secondary fallback. Before
accepting creation traffic, the server resolves that exact deployment-visible
registry row and requires status `published`, schema 3, `kind: "tree"`, a
standalone manifest, and a valid canonical hash. A missing, deprecated, or
wrong-kind configured default fails readiness.

Configuration is **template identity**, not inline policy or a floating alias.
Changing the configured ID/version is an explicit deployment change and affects
only trees created after that change has loaded. Existing trees and clones keep
their pins, and the publication of a newer version of the configured ID changes
nothing until configuration names that version. Existing ordinary non-tree
documents created without a template are unchanged. A configured custom default
must independently declare every required field.

**Clone-from-default is a one-time authoring copy.** An authoring
CLI/service/publish workflow may copy the built-in's complete normalized
manifest into a new draft, requiring the author to assign a new template ID and
initial SemVer before editing and publication. The clone contains the copied
ACLs, policy, types, placements, and content descriptors in full. It stores no
source pointer, source hash, lineage, subscription, or merge behavior. Registry
identity and the canonical hash belong only to the new standalone manifest.

Consequences are intentional: editing or publishing a clone never changes the
built-in or another clone; publishing a new default version never changes an
existing clone or any tree pin; and each clone improves only by publishing its
own new immutable version and explicitly upgrading trees. Clone operations do
not create a runtime dependency and are not part of tree reads, instantiation,
upgrade, restore, or history snapshots.

Every optional static placement declares `initial`. Every host type declares
`hostTypes` (`[]` denies every host type), and every host descriptor declares
`hostConfig`, using `{}` when no configuration is needed. Missing security-
relevant fields are publish errors rather than values filled by runtime code.

### 3. Conceptual custom manifest

```yaml
schema: 3
kind: tree
id: acme/project-brief
version: "1.0.0"
defaultLocale: en
label: {en: Project brief}

# Complete role declarations and template-default grants, not inherited grants.
acl:
  owner:
    label: {en: Owner}
    capabilities: [read, comment, edit, review, manage_tree]
  editor:
    label: {en: Editor}
    capabilities: [read, comment, edit]
  viewer:
    label: {en: Viewer}
    capabilities: [read]
  commenter:
    label: {en: Commenter}
    capabilities: [read, comment]
  reviewer:
    label: {en: Reviewer}
    capabilities: [read, comment, review]
  contributor:
    label: {en: Contributor}
    capabilities: [read, comment]

authoring:
  presence: optional
  removal: subtree
  addChildren: none
  minChildren: 0
  maxChildren: null
  renamable: false
  movable: {reorder: false, reparent: false}

sectionTypes:
  narrative:
    label: {en: Narrative}
    content: {kind: document}
    authoring:
      presence: optional
      removal: subtree
      addChildren: [narrative]
      renamable: true
      movable: {reorder: true, reparent: true}
    # Complete ACL replacement for narrative nodes, including owner explicitly.
    acl:
      owner: [read, comment, edit, review, manage_tree]
      viewer: [read]
      contributor: [read, comment, edit]
  work:
    label: {en: Work}
    content:
      kind: host
      hostType: tasks
      hostConfig: {view: project}
      hostRoleExpectations: {read: [project-member], edit: [project-editor]}
    hostTypes: [tasks]
    authoring:
      addChildren: none
      renamable: false
      movable: {reorder: false, reparent: false}
    # Every other declared role is denied on work nodes.
    acl:
      owner: [read, comment, edit, review, manage_tree]
      viewer: [read]
      contributor: [read, comment, edit]

tree:
  root:
    key: brief
    type: narrative
    label: {en: Project brief}
    authoring:
      presence: required
      removal: forbid
      addChildren: [narrative, work]
      minChildren: 0
      maxChildren: null
      renamable: true
      movable: {reorder: false, reparent: false}
    children:
      - key: overview
        type: narrative
        content:
          kind: document
          template: {id: acme/narrative, version: "2.1.0"}
        authoring: {presence: required}
        children: []
      - key: tasks
        type: work
        authoring:
          presence: optional
          initial: omitted
          removal: promote
        children: []
```

`tree.root` is one placement. `children` is ordered and compilation uses array
order as contiguous sibling positions. Placement keys are unique across the
whole manifest, so provenance, ACL overrides, and upgrade diffs never need
path-dependent identity.

### 4. Section types and content defaults

A template-local section type supplies:

- a default localized label and optional instructions;
- a default `content` descriptor used by type-driven additions;
- structural `authoring` overrides on this manifest's explicit template baseline;
- an optional **complete replacement** `acl` map for nodes of that type;
- for host-backed types, a mandatory `hostTypes` allowlist.

A placement may override label, instructions, policy, ACL, and content within
the same content kind. A static placement content override is necessary for a
specific nested document template or host config; a type-driven addition uses
the type's default descriptor and never accepts one from the request body.

`hostTypes` is default-deny inside the manifest: each host type must declare the
list, `[]` permits no host type, and every host descriptor must name a member.
`hostConfig` is mandatory on every host descriptor, with an empty config written
as `{}`; `hostRoleExpectations` is optional non-authoritative metadata. A host
type eligible for
additions must therefore have a complete, valid default descriptor; clients
cannot invent host types, configs, or nested content-template pins.

Types are local to this manifest version. Nodes retain `sectionTypeKey` and,
when based on a static placement, `placementKey`. There is no runtime global
section-type registry.

### 5. Authoring policy fields and defaults

Every standalone template declares all top-level `authoring` fields explicitly.
That same-manifest baseline then applies per field, followed by section-type and
placement replacements on individual fields. Root declares its complete
authoring policy. There is no cross-template policy source and no server-filled
default. The built-in values below provide the required baseline; restrictive
custom values must be stated in that custom manifest.

| Field | Values | Built-in default baseline | Meaning |
| --- | --- | --- | --- |
| `presence` | `required` / `optional` | `optional` | Required static placements exist exactly once; optional ones may be absent or removed. |
| `initial` | `included` / `omitted` | explicit on each optional static placement; the built-in has none and its required root omits it | Initial selection only, not lifetime presence. Forbidden on required placements. |
| `removal` | `subtree` / `promote` / `forbid` | `subtree` | Remove the selected node/subtree, promote its direct children, or never remove it. |
| `addChildren` | `any` / ordered section-type IDs / `none` | `any` | Which declared section types may be admitted directly beneath this node; new additions also require add eligibility. |
| `minChildren` | non-negative integer | `0` | Minimum direct-child count after every ordinary mutation, apply, or restore. |
| `maxChildren` | positive integer or `null` | `null` | Template-specific direct-child ceiling; global tree budget still applies. |
| `renamable` | boolean | `true` | Whether an owner may change the label, including at creation. |
| `movable.reorder` | boolean | `true` | Whether an owner may change order within the current parent. |
| `movable.reparent` | boolean | `true` | Whether an owner may insert the subtree under another parent. |

`addChildren` names **type admission**, not a set of add buttons. `any` admits
all declared section types for an existing-child move; an explicit list admits
only those types; `none` admits no incoming child. For a new type-driven add,
the type must also have effective `presence: optional`; required identity belongs
to a unique static placement and cannot be duplicated. An existing required or
other static node may still reparent by its `sectionTypeKey` when its own
`movable.reparent` and the target's `addChildren` allow it. A static omitted
optional placement can be added by `placementKey` when the parent admits its
type, even if that type is not offered for general type-driven adds.

Required nodes cannot be removed by ordinary commands. They **can** reorder or
reparent when their effective `movable` flags allow it and all parent/count
checks pass. Root is always required and is never removable, reorderable, or
reparentable, regardless of manifest flags. Root may be renamable only by an
explicit template opt-in.

`removal: forbid` differs from required presence: an optional static placement
may start omitted, but once present it cannot be removed. A `subtree` removal
is rejected atomically if any descendant is required or has `removal: forbid`;
otherwise descendants could bypass their own protection. `promote` removes only
the selected node, so descendant removal policies are not invoked.

For `promote`, direct children move to the removed node's parent at its former
position, retaining their order, IDs, content bonds, and descendants. The
target parent must admit each promoted child, and resulting depth/count limits
must pass. The children's own `movable` flags do not block promotion because
the selected node's declared removal behavior authorizes that consequence.

The publish validator requires `0 <= minChildren <= maxChildren` when a maximum
is set and proves every allowed initial include selection satisfies the direct
child bounds. Initial static children are legal at their declared blueprint
parent even when `addChildren: none`; that field controls later additions and
non-blueprint reparenting. A required static placement cannot descend from an
optional static placement, avoiding an initially omittable required subtree.

### 6. Effective policy and provenance

The resolver inputs are the current tree pin, the node's `sectionTypeKey`, its
optional `placementKey`, its parent/current siblings when computing actions,
and the immutable root-security invariants. Precedence is:

1. the standalone manifest's explicit top-level `authoring` baseline;
2. `sectionTypes[type].authoring`;
3. `tree` placement `authoring` when `placementKey` is present;
4. immutable root protections and current graph checks for action availability.

Root protections reject an invalid manifest at publish and reject unsafe runtime
commands even if stored data is corrupted; they are invariants, not missing-
field defaults.

Type-driven nodes have `placementKey: null`; static nodes retain their key when
moved. Moving a static node does not make its original blueprint parent a
structural requirement, but a non-blueprint destination must admit its section
type through `addChildren`.

No effective policy blob on `document_nodes` is authoritative. Snapshots may
record one for audit, and responses may return one as a hint, but mutations
re-resolve under the row lock from the current pin. If a pin is missing, has
the wrong hash/kind, or cannot resolve a node's type/placement, there is no
fallback to a stored snapshot or the newest template.

### 7. Compiled node shape and content bond

The existing structural fields stay authoritative: `id`, `parentId`,
`position`, `kind: "section"`, and `label`. New persisted fields are the
nullable content-document pointer, content descriptor, and provenance. Policy
and ACLs are derived rather than independently editable node state.

```json
{
  "id": "node-overview",
  "parentId": "node-brief",
  "position": 0,
  "kind": "section",
  "label": "Overview",
  "contentDocumentId": "doc-overview",
  "content": {
    "kind": "document",
    "template": {
      "id": "acme/narrative",
      "version": "2.1.0",
      "manifestHash": "sha256:..."
    }
  },
  "placementKey": "overview",
  "sectionTypeKey": "narrative"
}
```

A host node has `contentDocumentId: null` and a host descriptor. At rest,
`content_document_id` becomes nullable under the invariant
`document content <=> non-null document ID` and `host content <=> null ID`.
Document content IDs remain unique across tree nodes. Host nodes never receive
fake document IDs.

Compilation allocates random collision-checked IDs; placement keys are not
addresses. The owner-facing creation response includes a placement-key-to-node
ID map so the host can issue node-scoped grants. Non-owner responses expose
provenance only for visible nodes.

The content bond is stable for a live node ID. Switching document/host kind,
changing host type/config, rebinding a document, or changing nested-template
provenance requires a new node in an explicit upgrade plan. An authored document
descriptor names `{id, version}`; instantiation resolves that exact published
record and stores `{id, version, manifestHash}` in the live descriptor. `null`
means the content document was created empty without a nested document template.
The reference describes creation as well as identity for restore validation;
renaming/moving never reseeds, rekeys, upgrades, or resolves it through latest.

### 8. Document and host sections

| Concern | Document section | Host section |
| --- | --- | --- |
| Body source | Ordinary FlowDoc Yjs document | Host application |
| `contentDocumentId` | Stable document ID | `null` |
| Body transport | Existing Hocuspocus/REST content path | Host renderer's authorized calls |
| Content history | Existing `document_versions` | Host-owned |
| Tree snapshot | Pointer and nested-template provenance | `hostType`, validated config, optional role expectations |
| Web body | `CollaborativeEditor` | Registered component in a section frame |
| Node removal | Document retained | No host action |
| Restore | Existing document reattached | Descriptor reattached; no host call |

## Template lifecycle

### 1. Publish validation

Tree templates use the existing YAML/JSON authoring path, portable YAML, SemVer,
scopes, and service/ops publication. The registry remains read-only over HTTP.
Clone-from-default finishes before this step and leaves no metadata for the
validator. The built-in and every clone/custom manifest pass through exactly the
same standalone validation and canonical self-hash. There is no source lookup,
source hash, merge validation, or alternate validator path.

**Mandatory security/structure fields.** A publish fails closed when any of the
following is absent, unless this document explicitly defines a same-manifest
fallback:

- `schema: 3`, `kind: "tree"`, `id`, exact SemVer `version`, `defaultLocale`,
  template/role/type/placement labels, `sectionTypes`, and exactly one
  `tree.root`;
- a complete top-level `authoring` object (`presence`, `removal`, `addChildren`,
  `minChildren`, `maxChildren`, `renamable`, and both `movable` flags) and a
  complete explicit root authoring policy;
- each placement's `key`, `type`, and `children` (empty array permitted);
  each type's `content`; `initial` on every optional static placement and its
  absence on required placements;
- every document/host content bond required for instantiation; every host
  section type explicitly includes `hostTypes`, and every host content descriptor
  explicitly includes `hostConfig` (empty values permitted);
- a complete top-level default ACL plus every supplied section-type/placement
  ACL replacement. Every map explicitly grants owner all five canonical
  capabilities. Omitted roles/capabilities are denial and missing owner
  administration is an error, not a repaired default.

Only presentation metadata is optional-cosmetic: manifest/type/placement
`instructions` and additional localized variants of a required label. A nested
document `content.template` is an optional **creation-content choice** whose
absence explicitly means an empty document. `hostRoleExpectations` is optional
non-authoritative integration metadata, never an access rule. No omitted field
silently grants access, permits a structural action, or selects another
manifest.

Publish then rejects, with a path-qualified error:

- unknown fields, role names, or capability names, including tree `write`;
- missing owner, an owner grant without all capabilities/`manage_tree`, or any
  non-owner `manage_tree` grant;
- missing or duplicate roots, duplicate placement IDs/type definitions, invalid
  placement type references, cycles, excessive depth/budgets, and unreachable
  section types;
- invalid `presence`, `initial`, `movable`, or root invariants, and every removal
  value outside `subtree`, `promote`, or `forbid`;
- unknown `addChildren` types, add-ineligible required types, invalid
  `minChildren > maxChildren`, impossible sibling counts, and any allowed
  initial include selection that violates child-type/count rules;
- invalid content descriptors/schema-3 nesting, unregistered/disallowed host
  types, missing required host fields, or configs rejected by the trusted host
  validator;
- an invalid `legacyMigration` mapping when present; it must name this
  manifest's root placement and a valid document section type.

Reachability is computed from the root through declared static children and
allowed `addChildren` edges, including optional parents that can be added. A
type that can neither be instantiated nor subsequently added is an authoring
error rather than dead policy. Security-relevant ACL/policy maps are not read
until all validation succeeds.

The v1 budgets are fixed constants, not deployment-tunable policy:
`MAX_TREE_DEPTH = 16`, `MAX_TREE_SECTION_TYPES = 32`,
`MAX_TREE_PLACEMENTS = 128` (recursive static definitions),
`MAX_TREE_NODES = 128` (live nodes including root), and
`MAX_TREE_ACL_ROLES = 50`. Publish checks the full placement graph, not only the
initial include selection. Instantiation, add, apply, and restore enforce the
live-node ceiling on the resulting graph. Role-claim limits remain the separate
stricter token limits in the ACL model.

An optional placement beneath an omitted ancestor is also omitted.
Instantiation include/exclude lists are normalized before validation: naming a
required or unknown key or the same key in both lists is an error; including an
already `initial: included` optional or excluding an already omitted optional is
an accepted idempotent selection, not a second node.

Publishing never invokes a host backend. Published versions are immutable.
Deprecation excludes a version from new-instance selection but not from an
existing pin. A dedicated loader for tree and nested content-document pins
resolves exact ID, version, scope, and manifest hash with status `published`
**or** `deprecated`; public “latest published” lookup is never a pinned loader.
Registry versions referenced by pins must be retained.

### 2. Instantiation transaction

The existing bucket document-create route recognizes schema 3 and selects tree
compilation. A create body with `kind: "tree"` also requests tree compilation.
When a request names any template, `templateId` and `templateVersion` are both
mandatory and version must be exact SemVer. A bare `templateId` returns
`422 TreeTemplateVersionRequired`; a version without ID, an unknown field, a
version range, or `latest` returns `422 TreeTemplateReferenceInvalid`. The
server never substitutes latest for an omitted explicit version. An explicit
schema-3 pin implies tree kind; a schema-1/2 pin with `kind: "tree"` is a
mismatch. A default-constructed tree omits both template fields; omitting both
`kind` and template still creates an ordinary non-tree document as today.

A tree-creation request without an explicit template resolves the configured
`defaultTreeTemplate` exact ID/version (or built-in fallback when unset) before
this transaction. The selected exact `{id, version, manifestHash}` is recorded
as the pin and returned in the response; it is not a runtime fallback. One
transaction:

1. Resolve the selected published standalone tree template and verify its own
   exact ID/version/manifest hash, resolve all nested document templates in
   bucket scope, and validate the normalized include selection. No other tree
   template is consulted.
2. Revalidate host descriptors against the current trusted registry. Unknown
   types or newly invalid configs reject before any write.
3. Create the tree container and one content document per included document
   placement, with tree-owner ownership and nested-template seeding.
4. Write root-first nodes with resolved labels, contiguous positions, stable
   IDs, content descriptors, and provenance. Each nested document descriptor
   persists its resolved registry manifest hash beside ID/version; an
   intentionally empty document persists `content.template: null`.
5. Pin only `{templateId, templateVersion, manifestHash}` on the tree. Nested
   document pins remain on their own document rows; no source-template identity
   exists.
6. Append `tree.instantiated` and the exact version-1 schema-2 snapshot with
   `source: "instantiate"`.
7. Commit before publishing a wake-up or returning IDs.

`instantiate` is a deliberate additive snapshot-source value, not a misuse of
`mutation`; the DB constraint and TypeScript source union must include it.
Document/content-history helpers must accept the transaction client. Failure
rolls back the container, documents, nodes, document-history rows, event, and
snapshot. No host rollback is needed because instantiation makes no host call.

Child document key/title policy is fixed:

- every content document belongs to the tree owner's identity and the tree's
  bucket;
- keys use a server-only reserved namespace containing tree ID and node ID, for
  example `.flowdoc-tree/<tree-id>/<node-id>`, so parallel sections cannot
  collide and no title-based retry loop is needed;
- the content document title is the resolved node label **at creation**; later
  tree rename does not rewrite key or title, and the tree label is the displayed
  authority;
- internal section documents are excluded from ordinary bucket listings and
  user key allocation. Renaming/moving a tree container does not silently rekey
  them;
- the content document's creation history records the actual caller as actor,
  while ownership/`createdBy` is the tree owner. The tree event records the same
  creator as its history actor.

### 3. Ordinary structural mutations

| Operation | Authorization and policy | Effect |
| --- | --- | --- |
| Add omitted static placement | Owner with `manage_tree`; optional and absent; parent admits type; counts/depth pass | Compile that placement and initially included descendants; allocate new node/document IDs. |
| Add type-driven section | Owner; parent `addChildren` permits optional type; counts/depth/budget pass | Create one node from type defaults and, for document content, one owner-owned content document. |
| Rename | Owner; node `renamable` | Change only label and append `tree.node.renamed`. |
| Reorder | Owner; node `movable.reorder`; valid same-parent index | Preserve IDs/content and append `tree.node.moved`. |
| Reparent | Owner; node `movable.reparent`; target admits type; graph/source/target/count/depth checks pass | Move whole subtree and append `tree.node.moved`. |
| Remove | Owner; non-root optional node; effective removal behavior and descendant protections pass | Apply `subtree` or `promote`; retain every content document; append `tree.node.deleted`. |
| Change ACL/policy | No independent node operation | Change the template version through preview/apply. |
| Change host data | Not a FlowDoc tree operation | Host authorizes and persists independently. |

Re-adding a previously removed placement allocates a new node and new content;
it does not silently select an orphaned document. Restoring the historical
version that contains the old node is the way to reattach that old content.

All writers lock the tree row, recheck `If-Match`, derive current policy under
that lock, and use one version/event/snapshot helper. Sibling positions are
zero-based and contiguous after every mutation. Add `position` is an insertion
index in current siblings; move `position` is evaluated after excluding the
moving node, matching the existing move semantics. Out-of-range high indexes
clamp to the available end; negative, fractional, wrong-parent, self/descendant,
and depth-violating requests are rejected. Manifest order controls initial
compilation, not later additions.

A same-label rename or exact same-parent/same-index move is a no-op returning
the current version without an event/snapshot. A no-op is never used to bypass
policy: the requested operation must still be permitted.

### 4. Explicit template upgrades

Templates change only by publishing a new immutable version of that standalone
ID. Trees retain their exact old pin until an owner uses preview/apply for a
target version of the same ID. Publishing, cloning, or deprecating either the
default or a custom version never propagates a change. Changing template ID
outside the one-time built-in legacy migration requires a later migration
design.

1. **Preview:** resolve a target published version and deterministically
   reconcile current provenance. Return added/removed/moved/renamed/retyped
   nodes, content consequences, policy changes, **template-default/type/placement
   ACL selection diffs and effective per-node capability changes**, plus conflicts and a plan
   hash.
2. **Apply:** submit target identity and plan hash with current `If-Match`;
   recompute under the row lock, reject drift, validate the final graph and all
   node policy resolution, change the pin, and append history atomically.

Rules:

- Matching is by placement key; type-driven nodes match by stable node ID and
  section type. Existing nodes retain IDs/content bonds. New IDs/documents are
  allocated only for additions. Removal retains content.
- Required constraints are relative to the target pin. An explicit plan may
  retire an old required placement only when the target removes or demotes that
  exact placement and preview calls it out. Current `removal: forbid` still
  blocks automatic removal; an intermediate version must make it removable.
  Other removals use the current pin's declared `subtree`/`promote` behavior.
- Surviving-node ACLs are **not preserved as exceptions**. At commit the target
  mapping becomes authoritative for every surviving and new node. This can
  reopen or revoke access only through the reviewed policy diff, never as an
  invisible side effect of publishing.
- Every existing and added node must resolve its placement/type in the target
  manifest. Unknown-type “grandfathering” is rejected. The target graph must
  satisfy required presence, content bonds, parent admission, counts, depth,
  and budgets.
- `tree.template.applied` records old/new identities and plan hash but no secret
  config. The new snapshot records the target pin and newly derived effective
  policy/ACLs for audit. Non-owners receive `tree.changed`.
- After commit, close affected content-document collaboration connections and
  refresh visible trees so revocations and read-only changes take effect on
  re-admission. REST checks need no delayed propagation.

**Rejected alternative:** recompile and replace all nodes, or merge stored node
ACLs with the target. The first destroys stable identity; the second recreates
manual override drift. Preview/apply costs more reconciliation code but keeps a
single explicit authority.

## ACL model

### 1. Template-only role mapping and precedence

The current standalone manifest is the sole role-to-capability authority. The
only legal tree capability strings are:

```text
read, comment, edit, review, manage_tree
```

A schema-3 tree manifest containing document-policy `write` is a publish error
with a path-qualified “use `edit`” message; it is never normalized into a value
that `parseNodeAcl` can silently discard. Schema-1/2 document templates retain
their existing `edit -> write` normalization in their separate parser. Tree
examples, effective ACLs, and audit snapshots contain only canonical tree names.

**Grants are exact, not implied by another grant.** Within the selected ACL map,
an omitted role receives no capabilities and an omitted capability is false.
`edit` alone does not add `read` or `comment`; an editor must declare all three.
There is no implicit base-role floor. Parent capability intersection still
bounds children, so a visible/editable child also needs those capabilities on
its ancestors.

**Required resolver touchpoint.** The existing
`packages/server/src/tree/visibility.ts:resolveNodeCapabilities` calls
`expandCapabilities` while iterating grants, which adds `read` for
`comment`/`edit`/`review` and `comment` for `edit`. It must not resolve schema-3
standalone-template ACLs unchanged. Add a dedicated
`resolveExactTemplateNodeCapabilities` in the tree visibility/policy layer that:

- returns the reserved full owner set;
- for non-owners, unions only capabilities literally present in the selected
  map for the verified base/node roles, then intersects that set with the exact
  parent set;
- never calls `expandCapabilities`, normalizes aliases, or infers mode from a
  capability name.

`filterTree` receives the resolver/mode explicitly rather than defaulting to the
legacy behavior, and callers pass that same mode through recursive visits. The
tree projection in `tree/tree-db.ts` and the REST/Hocuspocus tree-content
authorizers select exact mode from the schema-3 pin/migration state, not from
request data. There is no mixed-mode tree in which an implied parent ACL is
combined with an exact child ACL.

Pre-migration legacy trees continue to call the existing implied resolver, so
legacy `edit` keeps implying `read` and `comment`, and legacy
`comment`/`review` keep implying `read` until their migration cutover closes
access. Schema-1/2 **document-template** content policy likewise keeps its
existing `write`-based behavior; there are no schema-1/2 schema versions of the
new tree-manifest kind. A history snapshot's schema number does not select an
ACL mode: after built-in migration, live nodes use the current schema-3 pin;
old unpinned snapshots remain audit data and never become a live ACL fallback.

Resolver unit tests pin both sides: schema-3 `[edit]` yields only edit and is
outline-hidden without explicit read; schema-3 `[read, edit]` grants read but no
comment; schema-3 `[comment]` and `[review]` alone yield no read; and reserved
owner receives all. Parallel legacy fixtures retain `edit -> read+comment` and
`comment`/`review -> read`. Tree-DB mode selection, parent intersections, direct
REST, and Hocuspocus tests prove schema-3 cannot accidentally enter the implied
path during reads, mutation authorization, or content admission.

Top-level `acl` declares every role key and its default complete capability
list. Section-type and placement ACL maps may reference only role keys declared
there. Unknown ACL role keys and capability strings are publish errors, including
keys supplied only in an override; host-only `hostRoleExpectations` are separate.
Unknown role names in a verified token grant nothing at runtime rather than
becoming new template roles.

ACL selection chooses **one complete map**:

1. if the static placement declares `acl`, use it;
2. otherwise, if the section type declares `acl`, use it;
3. otherwise, use the manifest's top-level default `acl`;
4. intersect the selected capabilities with parent capabilities during the
   filtered projection.

An override replaces the entire lower-priority map; there is no per-role or
per-capability merge. If a placement omits `acl`, its type replacement or the
template default applies exactly as written. `acl: {}` cannot be used as a
shortcut because it omits required owner administration. Deny every non-owner
by declaring only the required owner entry. Repeating the full owner entry in
an override is deliberate explicitness and lockout protection.

`owner` is reserved and **every** top-level or override ACL map must explicitly
list `owner: [read, comment, edit, review, manage_tree]`. Publish rejects a map
where owner is absent, incomplete, or lacks `manage_tree`; it also rejects
`manage_tree` in any non-owner role. At runtime, the reserved owner always
resolves to all capabilities as a final lockout guard even if stored data is
corrupt, but this guard never supplies or repairs a non-owner grant. Structural
policy may further restrict owner actions without reducing section visibility.
`manage_tree` is tree-wide and no other role can receive it in v1.

A templated node's persisted `document_nodes.acl`, if retained for storage
compatibility, is neither read nor mutated as an authority. There is no
`PUT /acl` or ad hoc instance visibility override. Placement overrides are
complete ACL maps authored inside the standalone manifest.

### 2. `nodeRoles` signed claim contract

Base role keys and named template role keys resolve through the existing
`TreeClaims.nodeRoles` seam, but the JWT surface must be completed explicitly.
The host-signed claim is:

```json
{
  "nodeRoles": {
    "node-overview": ["contributor"],
    "node-tasks": ["reviewer"]
  }
}
```

`AccessClaims.nodeRoles?: Record<string, string[]>` receives only verified,
strictly parsed values. The parser uses own-property iteration, rejects
non-object/non-array/wrong-type values, control characters, invalid role slugs,
and excessive sizes, and throws a dedicated claim error so verification fails
closed rather than dropping grants. Limits are:

- at most 64 node IDs per token;
- at most 32 role keys per node;
- node IDs 1–200 UTF-16 code units with no C0/C1/DEL controls;
- role keys matching `^[a-z][a-z0-9-]{0,63}$`;
- at most 16 KiB for the canonical `nodeRoles` claim value.

`toTreeClaims` returns `{role: claims.role, nodeRoles: claims.nodeRoles}` for
tree reads, events, and content intersection. Unknown node IDs and roles are
inert after token verification; roles count only when the current template
declares them and the resolved node mapping grants them. Request bodies never
supply role assignments. The dev-token path uses the same strict parser and
limits for local/browser proofs. Hosts learn initial IDs through the owner-only
placement map and later IDs after authorized additions.

### 3. Two independent authorities

**FlowDoc section ACL** answers whether the caller may receive and use this
node in FlowDoc. It uses container scope, ancestor visibility, current template
role mappings, and verified base/`nodeRoles` assignments.

**Host component ACL** answers whether the person may read or mutate underlying
host records. The host enforces it on every call. Optional
`hostRoleExpectations` in a host descriptor are integration metadata passed to
the registered renderer; they are not credentials, evidence, or a FlowDoc
grant. A template may say which host roles a view expects, but only the host's
current backend policy grants them.

| Operation | FlowDoc requirement | Host requirement |
| --- | --- | --- |
| See outline node/label/anchor | Container scope plus section `read` through every ancestor | None |
| Read document section | Base/document read plus effective section `read` | None |
| Comment/edit/review content | Existing document policy plus corresponding section `comment`/`edit`/`review` | None |
| Mount host frame | Section `read` and registered renderer | None until data is requested |
| Read host data | Visible host section | Host grants each requested record/view |
| Mutate host data | Section `edit` may enable UI | Host independently authorizes every write |
| Change structure or template pin | Owner with `manage_tree`, then operation-specific policy | None |
| History/restore | Tree owner | None; restore never calls host |

### 4. Tree-aware content REST enforcement

Knowing a section content-document ID is not a bypass. A shared tree-aware
content authorizer wraps the existing `requireDocumentAccess` scope/base check
and all `requireBlockAccess`/comment/template access helpers; there must be no
raw “document exists” content route around it.

For a content document with a current owning node it:

1. Authenticates claims and verifies the content document's current bucket/key
   or `documentId` narrowing exactly as today.
2. Loads the owning node, ancestors, tree pin, and tree location. All section
   documents must remain in the tree's bucket. For a scope token, the tree
   container must also be in token scope. For a token narrowed to the content
   document, do **not** call `requireDocumentAccess` again on the container—the
   deliberate document binding would fail; reuse its verified base role and
   `nodeRoles` for the owning tree instead.
3. Resolves section capabilities from the current template mapping with parent
   bounds. It intersects them with the requested document capability using
   `read -> read`, `comment -> comment`, `write -> edit`, `review -> review`,
   and `owner -> manage_tree`.
4. Runs existing schema-1/2 block/section/action policy afterward where that
   route already does so. Both sides must allow.

This guard covers direct document metadata/access/rename/delete, assets,
Markdown import/export, block reads/writes/insert/delete, translations,
comments/replies/resolution/deletion, content history/detail/restore, template
requirements/review/workflow routes, and FlowDoc content export/import/staging.
Tree-container control routes still use their own owner/read checks. A node
removal, visibility loss, or template apply takes effect on the next REST call.

Detached content has no current owning node, so ordinary content URLs and
collaboration admission deny it even though the document is retained. A future
owner orphan-inspection UI needs an explicit owner-only route; it must not
reopen the normal direct-document path.

Migrated legacy trees use the same intersection against the built-in default's
current template mapping. Their old per-node ACL rows are not consulted after
migration. Direct content routes become tree-aware for every tree, closing the
old container-unaware bypass without creating an ACL editing feature.

### 5. Hocuspocus enforcement and revocation

`authorizeCollaborationConnection` performs the same lookup after token and
room/scope verification:

- no current visible owning node or no section `read`: reject admission;
- no section `edit`: force `connectionConfig.readOnly = true`, regardless of
  base document write capability;
- `canEditAnySection` grants write only when both the existing nested document
  policy and tree section `edit` allow it;
- loader/database/policy failures fail closed for read admission; an edit-only
  resolution failure is read-only;
- `contentDocumentId: null` never creates a provider/token.

After node removal, built-in legacy migration, or template apply, the mutation
publisher closes affected content-document connections after
commit. Reconnection repeats current admission. Tree SSE simultaneously resets
visible UI. Existing sockets are therefore not left with stale write access
until their token expires.

### 6. Visibility filtering

Section visibility is resolved before descriptors, policy hints, host config,
or counts are returned. Hidden nodes and their whole subtrees are omitted;
visible positions are reindexed. Non-owners receive effective section
capabilities, not role maps, policy provenance beyond the visible node, or
hidden add/remove reasons. A host denial does not remove a visible FlowDoc node;
the body shows the host's safe no-access state.

## Outline authoring UX

Structural authoring lives in the **outline**, not in each section body. Only a
caller with `manage_tree` gets authoring affordances. In v1 that caller is the
owner, but the server still enforces each operation's policy.

### Server-driven row state

For every visible node, `GET /tree` returns capabilities and, for an owner, the
effective authoring policy plus server-computed action state:

```json
{
  "capabilities": {"read": true, "comment": true, "edit": true, "review": false, "manage_tree": true},
  "authoring": {
    "presence": "optional",
    "removal": "subtree",
    "renamable": true,
    "movable": {"reorder": true, "reparent": true},
    "minChildren": 0,
    "maxChildren": 8,
    "addChildren": {
      "mode": "types",
      "sectionTypeKeys": ["narrative", "work"]
    },
    "addOptions": [
      {"sectionTypeKey": "narrative", "placementKey": null, "label": "Narrative"},
      {"sectionTypeKey": "work", "placementKey": "tasks", "label": "Tasks"}
    ],
    "actions": {
      "addChild": true,
      "rename": true,
      "reorder": true,
      "reparent": true,
      "remove": false,
      "removeReason": "required-descendant"
    }
  }
}
```

`addChildren` is normalized for **admitting existing or new direct children**:
`mode` is `any`, `types`, or `none`, and `sectionTypeKeys` is the concrete list
accepted at this version (`any` expands to all currently declared section types;
`none` is empty). `addOptions` is narrower: it lists only legal **new**
add operations after repeatable-type presence, optional-placement uniqueness,
current parent/count/depth, and omitted-state checks. A required or already
present static placement never appears in `addOptions`; an omitted optional
static placement can appear alongside repeatable types. Node-level
`sectionTypeKey`/`placementKey` identifies an existing drag source.

The UI does not infer permissions from container role, duplicate manifests in
JavaScript, or guess whether required descendants/counts make an action valid.
It renders the returned policy and action state; the server remains the final
authority. Non-owners receive only their content capabilities and no authoring
menu; the shared row model treats this absence as `removeReason: "not-owner"`
without manufacturing any other policy values.

### Add child/sibling

Each authored row has an add-child affordance and a `…` menu with add above /
add below when the relevant parent exposes `addOptions`. Add child inserts at
the end by default; add sibling inserts immediately before/after that row.
Choosing an option sends only its parent, placement/type identity, and position.
The server applies the default descriptor and label; an initial inline custom
label is offered only when `renamable` is true. Optional static placements and
repeatable types appear only when the current policy allows them.

### Rename and move

- **Inline rename:** Enter commits one PATCH, Escape cancels, and the input is
  absent/read-only when `actions.rename` is false. Root rename follows the same
  returned policy.
- **Drag:** a visible handle is enabled only when reorder or reparent is
  possible. Same-parent drops need only `movable.reorder` and do not re-evaluate
  `addChildren`. A cross-parent target is offered only when the target's
  normalized `addChildren.sectionTypeKeys` contains the source's
  `sectionTypeKey`, source `actions.reparent` is true, and the snapshot's graph,
  source/target counts, and depth make the move possible. This works for an
  existing required/static node without requiring it in `addOptions`. A
  `mode: "none"` target enables no add or cross-parent drop; existing children
  remain legal and may still reorder within that parent when permitted. The
  server repeats all checks under the row lock.
- **Keyboard/menu:** the `…` menu provides Move up, Move down, Indent, Outdent,
  and a parent picker when applicable. These issue the same move command as
  drag. Indent/outdent targets are disabled when graph, type, count, or depth
  rules reject them. Root never shows move controls.

### Remove confirmation

Delete is always confirmed and uses the returned `removal` behavior—never a
client-selected mode:

- `subtree`: “Remove this section and its N descendants? Their content documents
  will be retained for history.” N comes from the owner's complete current
  snapshot; hidden-descendant ambiguity does not exist for owners.
- `promote`: names the number of direct children that will move to the selected
  node's parent and confirms content retention.
- required, root, `forbid`, or protected-descendant cases have no enabled delete
  action and show the server-provided reason where appropriate.

When `actions.remove` is true, `removeReason` is `null`. Otherwise the closed
reason-token set and required UX are:

| `removeReason` | UI behavior |
| --- | --- |
| `root` | Hide Delete for the root; other independently enabled add/rename actions remain available. Never send a root DELETE/move. |
| `required` | Show a disabled Delete/lock affordance with “Required by this template.” |
| `policy-forbidden` | Disable Delete with “Removal is forbidden by this template.” |
| `required-descendant` | Disable subtree Delete and explain that a required descendant prevents it. |
| `forbidden-descendant` | Disable subtree Delete and explain that a descendant has `removal: forbid`. |
| `child-count` | Disable Delete when removal/promotion would violate source or destination `minChildren`/`maxChildren`. |
| `invalid-promotion` | Disable a `promote` Delete when the parent cannot admit a direct child or promotion would exceed the depth limit. |
| `not-owner` | Hide all structural controls (the server normally omits the whole authoring block for non-owners). Forged commands return `403 TreeForbidden`. |

These are shared action-state tokens, not free-form explanations. Owner rows
use the server's exact token; only the non-owner row adapter creates `not-owner`.
Disabled/remove-hidden UI never submits a command or offers a client override of
the declared removal mode. After success, removed document editors/providers are unmounted; no host
delete is called. Failures leave selection and labels unchanged.

### Live updates and conflicts

The existing `tree.node.created`, `renamed`, `moved`, `deleted`,
`tree.template.applied`/`tree.changed`, and restore wake-ups trigger filtered
tree reset/refetch. Durable events and catch-up remain authoritative; SSE is
not permission to apply an unfiltered payload locally. A mutation response
returns the new `treeVersion`; `409 TreeVersionConflict` refreshes before retry
instead of replaying blindly. Policy changes replace affordances and close or
read-only affected content providers as described above.

## Content-document lifecycle

1. **Create in the node transaction.** Static-subtree and type-driven document
   sections create their content documents, nested seeds, initial document
   history, nodes, tree event, and tree snapshot atomically. Failure creates no
   retrievable orphan and requires no best-effort cleanup.
2. **Ownership.** Every section document is owned by the tree owner, including
   service-assisted instantiation. The actual creator is the document/tree
   history actor. Adding a section does not make the creator a separate content
   owner with authority beyond the tree.
3. **Move/rename.** Preserve document ID, pointer, key, title, content, and
   nested document history.
4. **Remove.** Never delete content or call the host. A durable tree-content
   retention marker survives detachment, so ordinary document deletion is
   rejected for both currently attached and retained tree content. Content REST
   and collaboration deny detached content through the normal path.
5. **Restore.** Reattach the exact historical document ID for a re-added node;
   do not restore its body. Missing documents cause
   `409 TreeRestoreMissingContent` before any tree write. A descriptor/content
   mismatch for a surviving node is also an atomic conflict.
6. **Unavailable/corrupt descriptors.** Unknown stored content kinds fail closed:
   no editor/provider or host call, only a label-only unavailable body. Mutations
   depending on that descriptor and restore of an invalid descriptor are
   rejected rather than guessed.
7. **GC later.** GC is considered only after a history-retention design proves
   no retained snapshot can reference the document, with an explicit owner
   action and audit record. No garbage collector ships with this phase.

## History and restore

### 1. Schema-2 snapshots are audit records, not a second authority

New snapshots use an additive schema-2 envelope. Existing schema-1 rows are
unchanged and dual-read.

```json
{
  "schema": 2,
  "source": "mutation",
  "template": {
    "id": "acme/project-brief",
    "version": "1.1.0",
    "manifestHash": "sha256:..."
  },
  "policySource": "pinned-template",
  "rootId": "node-brief",
  "nodes": [
    {
      "id": "node-overview",
      "parentId": "node-brief",
      "position": 0,
      "kind": "section",
      "label": "Overview",
      "contentDocumentId": "doc-overview",
      "content": {
        "kind": "document",
        "template": {
          "id": "acme/narrative",
          "version": "2.1.0",
          "manifestHash": "sha256:..."
        }
      },
      "placementKey": "overview",
      "sectionTypeKey": "narrative",
      "authoring": {
        "presence": "required",
        "removal": "subtree",
        "addChildren": ["narrative"],
        "minChildren": 0,
        "maxChildren": null,
        "renamable": true,
        "movable": {"reorder": true, "reparent": true}
      },
      "acl": {
        "viewer": ["read"],
        "contributor": ["read", "comment", "edit"],
        "owner": ["read", "comment", "edit", "review", "manage_tree"]
      }
    }
  ]
}
```

`template`, `authoring`, and `acl` record what was effective **when this version
was written**, for audit and diffs. Within each node's `content` descriptor,
`content.template` records the exact nested document-template provenance
`{id, version, manifestHash}` used to seed that content document. It is `null`
only for a deliberately empty, non-nested-templated document. The parser requires
all three fields when non-null; a bare ID/version historical value is not a valid
schema-2 content bond. These provenance values are content identity, not the tree
policy/ACL authority.

The parser/validator accepts snapshot schemas 1 and 2, nullable document IDs only
for host nodes, descriptor/provenance invariants, and null-skipping
content-document uniqueness checks. Web version detail accepts both schemas.

A snapshot records no host query results, host ACL decisions, or section body.
History/version routes remain owner-only and unfiltered. Historical host
sections render descriptor metadata without mounting a renderer or fetching
host data. Diffs keep added/removed/moved/renamed categories and add
content-descriptor, template identity, policy, and capability-change indicators;
a policy diff is never delivered to non-owners.

### 2. Version and diff appearance of authoring operations

- Add yields one `tree.node.created` version and `added` IDs for the entire
  static subtree when applicable. The actor is the owner who created it.
- Rename yields `tree.node.renamed` with old/new labels and one `renamed` ID.
- Move yields `tree.node.moved` with old/new parent/index and one `moved` ID;
  descendants are not spuriously listed as moved when their parent ID did not
  change.
- Remove yields one `tree.node.deleted`, removal mode, removed IDs, promoted
  IDs where applicable, and retained document IDs in the owner-only audit
  payload. The snapshot contains only the resulting live nodes.
- Template apply yields `tree.template.applied` and the full resulting snapshot;
  ACL/policy diffs describe the explicit pin change.
- Restore yields `tree.restored` and a new `source: "restore"` snapshot. It is
  append-only and never rewrites the target version.

Non-owners receive safe `tree.changed` wake-ups where detailed events could
reveal hidden structure. Ordinary visible add/rename/move/remove events can use
existing filtering; clients still refetch rather than trust hidden payloads.

### 3. Restore keeps the current pin and current policy

Restore retains Phase 1a's owner check, tree row lock, stale-version rejection,
graph validation, content existence checks, immutable append, and no-op at the
current version. Its template rules are deliberately different from restoring
an old pin:

1. **Current pin stays current.** Restore never changes `template`, authoring
   policy, or ACL authority to the target snapshot's values. It restores node
   IDs, hierarchy, positions, labels, and content bonds only. It never restores
   section content or host state.
2. **Load the current, not historical, template.** The current pinned loader
   must resolve the exact current standalone ID/version/manifest hash, including
   deprecated status. An unavailable current pin fails
   `TreeRestoreTemplateUnavailable`; an old snapshot's unavailable historical
   pin does not cause a default-template fallback or policy rollback.
3. **Resolve every target node under current policy.** A static placement must
   still exist with the same section type; a type-driven node must reference an
   existing current section type. If a restored node's type or placement no
   longer exists, restore fails `409 TreeRestorePolicyConflict` naming safe
   owner-only details. Historical policy is never used as a substitute.
4. **Validate the final graph and every content bond.** Root identity and
   content bond remain stable; current required placements occur exactly once;
   optional uniqueness, document ownership, parent admission, min/max children,
   depth/budget, and content kind/nested descriptor compatibility pass.
   `addChildren` admission is required for type-driven or non-blueprint parent
   relationships. Current `removal: forbid` nodes cannot be omitted. Restore is
   one explicit history operation, so `movable` and `renamable` govern later
   commands rather than blocking reconstruction of an otherwise valid final
   graph. Descriptor validation is exact:
   - for each surviving node ID, compare historical and current
     `contentDocumentId` plus canonical `content` descriptor. Document template
     equality compares ID, version, manifest hash, and the `null` versus
     non-null choice; host comparison includes host type, config, and role
     expectations. Any difference returns `409 TreeRestoreContentBondConflict`;
   - for every target node, require its descriptor to equal the current pinned
     placement/type content contract after resolving that contract's declared
     nested document version to its immutable registry hash. An older nested
     version/hash cannot ride back in beneath a newer content contract;
   - for each re-added document node, load the retained content document and
     verify that its recorded nested-template ID/version and registry manifest
     hash equal the target descriptor, or that both sides are null. Deprecated
     exact nested pins remain loadable. A missing document uses the existing
     missing-content error; an unavailable nested registry definition returns
     `TreeRestoreTemplateUnavailable`; a mismatch uses
     `TreeRestoreContentBondConflict`.
   No comparison resolves latest, upgrades/reseeds a document, or rewrites a
   descriptor to make restore succeed. All failures occur before any write.
5. **Derive ACLs anew.** Every restored node selects its complete ACL map from
   the current pinned placement/type/template default. Surviving-node ACLs are
   not preserved as per-node exceptions, and re-added nodes do not receive either
   their historical ACL or a hand-authored empty override. The new snapshot
   records the ACLs actually derived now for audit.
6. **Migrated history has no legacy policy branch.** Every live tree has a pin.
   Old schema-1 snapshots remain owner-readable audit records, but restoring one
   after migration returns `409 TreeRestoreProvenanceRequired` because restoring
   it would require inventing template provenance or reviving old ACL rules.
   The migration writes a new schema-2 baseline from which normal restores work;
   no compatibility exception is required.
7. **No host calls.** Host descriptors are restored structurally only. A
   currently unknown/disallowed host type blocks restore; a host authorization
   denial does not. Current content-document collaboration admissions follow
   the newly current visibility.

The UI confirmation must say: “Structure, order, and labels will change.
Section content and the current template's permissions are not replaced with
historical values. Re-added sections receive access from the current template.”
There is no separate legacy confirmation or ACL behavior after migration.

**Rejected alternative:** restore the target pin and stored node ACLs so the
whole historical composition looks self-consistent. That silently replays old
policy and permissions, violating Phase 1a's security boundary and the
single-current-template rule. The trade-off is that some historical graphs are
not restorable after their type/placement leaves the current manifest; the
owner gets an explicit conflict rather than a silently weakened policy.

## Host integration contract

### 1. Trusted registration and config validation

A deployment registers each host type twice:

- a server definition `{hostType, validateConfig(config, context), limits}`
  returning path-qualified safe errors; it is used at publish, instantiate,
  type/static add, apply, and restore;
- a web renderer registry keyed by `hostType`, supplied by the embedding
  application at the tree-page composition root and used only for filtered
  visible nodes.

Registries are trusted deployment code, not executable manifest content.
Unknown fields default-deny, config depth/size/string/control characters are
bounded, and credential-like fields are rejected. `hostConfig` and role
expectations are readable by section readers and history owners, so neither may
contain secrets. Changed validators that make a descriptor invalid reject new
writes before mutation; a type removed later leaves existing outline/label
readable with an unavailable body.

### 2. Renderer context

```json
{
  "treeId": "tree-document-id",
  "nodeId": "node-tasks",
  "hostType": "tasks",
  "hostConfig": {"view": "project"},
  "hostRoleExpectations": {"read": ["project-member"], "edit": ["project-editor"]},
  "capabilities": {"read": true, "comment": true, "edit": true, "review": false, "manage_tree": false},
  "readOnly": false,
  "locale": "en"
}
```

`readOnly` is `!capabilities.edit || hostOwnReadOnlyDecision`. Tree/node IDs,
config, and role expectations are correlation inputs, not authorization claims.
The renderer uses host credentials and fixed host endpoints; the host backend
authorizes every list, count, read, and mutation. FlowDoc issues no host token,
proxies no host traffic, and puts no host payload in tree history or SSE.

### 3. Outline, anchors, and failure modes

Both content kinds use the same ordered outline and stable `nodeId` anchors.
Hidden nodes produce no entry or anchor. Historical previews mount no renderer.
Host-rendered sections remain distinct from inline host anchors serialized in
Yjs content.

| Failure | Required behavior |
| --- | --- |
| Unknown type/invalid config at publish/instantiate/add/apply/restore | Reject atomically with a safe manifest/owner path. |
| Type removed after instantiation | Keep tree/outline/label; body says unavailable; no fallback fetch. |
| Renderer missing/throws or host offline | Isolate to an error boundary and label-only/retry body. |
| Host denies read/write | Keep FlowDoc frame when section-visible; host returns no records/counts/secrets; tree version unchanged. |
| Section ACL denies read | Omit whole subtree, renderer request, anchor, position gap, and policy hints. |
| Host denies restore | Not consulted and does not block. Unknown FlowDoc host type does block atomically. |

## API and route sketch

These are conceptual contracts. Existing route names, safe error envelope, and
optimistic concurrency remain the baseline; create/rename/delete are the Phase
1b commands now defined against template policy.

### Registry and creation

```text
GET  /api/templates
GET  /api/templates/:id/versions/:version
POST /api/buckets/:bucket/documents
```

Template summaries branch by manifest kind. Explicit tree creation requires
both `templateId` and exact `templateVersion`; a bare ID fails with
`TreeTemplateVersionRequired`, and `latest`/ranges/a version without ID fail with
`TreeTemplateReferenceInvalid`. A create body with `kind: "tree"` and neither
template field selects the configured default's exact ID/version (the built-in
exact version when unconfigured). Omitting `kind` and both template fields
retains ordinary non-tree document creation.

Tree creation accepts optional `includePlacements`/`excludePlacements` using the
selection rules above and returns the ordinary summary plus `treeVersion`,
`rootId`, the selected standalone `template: {id, version, manifestHash}`, and
owner-only placement map. Tree-only lists on a document template are validation
errors. A later configured-default ID/version change does not alter this
response's pin or any existing tree.

### Current tree and authoring mutations

```text
GET    /api/documents/:id/tree
POST   /api/documents/:id/tree/nodes
PATCH  /api/documents/:id/tree/nodes/:nodeId
DELETE /api/documents/:id/tree/nodes/:nodeId
POST   /api/documents/:id/tree/move
```

There is deliberately **no** `PUT /:nodeId/acl`, per-node policy route, or
client-selected removal mode.

`GET` returns `treeVersion`, `rootId`, visible nodes with content descriptors,
nullable content IDs, visible provenance, effective section capabilities, and
owner-only effective authoring/action state. It never returns full role maps or
hidden policy to non-owners.

**Add**:

```http
POST /api/documents/:id/tree/nodes
If-Match: "tree-12"

{
  "parentId": "node-brief",
  "sectionTypeKey": "narrative",
  "placementKey": null,
  "position": 2,
  "label": "Optional custom label"
}
```

- `placementKey: null` selects a repeatable type; a non-null key selects one
  omitted static placement and its type must match. Exactly the manifest's
  descriptor/policy/ACL applies; the body cannot supply content, config, ACL,
  policy, or role claims.
- `label` is optional and allowed only when effective `renamable` is true;
  otherwise the resolved default label is mandatory behavior.
- Success `201` returns `{treeVersion, node, nodes, placementMap?}` where
  `nodes` includes all newly created descendants for a static subtree and
  `node` is its root. All positions in the response are actual normalized ones.

**Rename**:

```http
PATCH /api/documents/:id/tree/nodes/:nodeId
If-Match: "tree-13"

{"label": "Legal review"}
```

Only `label` is patchable in v1. Success returns `{treeVersion, node}`.

**Move** keeps `{nodeId, parentId, position}`. Success returns
`{treeVersion, node, from, to}` with normalized positions. The server chooses
reorder versus reparent from old/new parent; clients do not supply a mode.

**Remove** has an empty body and only `If-Match`. The server resolves `subtree`,
`promote`, or `forbid`. Success returns
`{treeVersion, removal, removedNodeIds, promotedNodeIds,
retainedContentDocumentIds}` and performs no content/host deletion.

Every non-no-op mutation increments exactly once and emits its existing event
type plus one snapshot. Every write requires owner/`manage_tree` before parsing
sensitive placement details, a valid `If-Match: "tree-N"`, and row-locked
policy/graph rechecks. Missing/malformed validators return
`428 TreeVersionRequired`; staleness returns `409 TreeVersionConflict` with
`currentVersion`. Non-owners receive `403 TreeForbidden`.

Representative deterministic errors are:

| Condition | Status/code |
| --- | --- |
| Root removal/move | `409 TreeRootMutation` |
| Required removal or required final-state absence | `409 TreeRequiredPlacementViolation` |
| Rename/reorder/reparent/remove forbidden by policy | `409 TreeRenameDenied`, `TreeMoveDenied`, or `TreeRemoveDenied` |
| Parent does not admit type | `409 TreeChildTypeDenied` |
| Add not enabled on parent/type | `409 TreeAddDenied` |
| Source/target child bounds | `409 TreeChildBoundsViolation` |
| Valid placement is present/already claimed, or required placement is submitted for ordinary add | `409 TreePlacementConflict` |
| Unknown/malformed placement/type reference, or supplied placement type mismatches its declaration | `422 TreeTemplateReferenceInvalid` |
| Explicit template ID has no exact version | `422 TreeTemplateVersionRequired` |
| Unknown parent/node | `404 TreeNotFound` (after owner check) |
| Cycle, depth, malformed position | `422 TreeCycle`, `TreeDepth`, `TreeInvalidPosition` |
| Missing current pin/hash mismatch | `409 TreeTemplateUnavailable` |
| Policy-invalid restore | `409 TreeRestorePolicyConflict` |
| Surviving/re-added content identity or nested-template pin differs | `409 TreeRestoreContentBondConflict` |
| Pre-migration snapshot lacks current provenance | `409 TreeRestoreProvenanceRequired` |
| Missing retained content on restore | `409 TreeRestoreMissingContent` |
| Migration has not successfully committed | `503 TreeMigrationRequired` plus `Retry-After` |

`TreePlacementConflict` means the request identifies a real pinned placement but
current live state or operation type conflicts: it is already instantiated,
claimed by another live node, or required and therefore unavailable for ordinary
add-by-owner. `TreeTemplateReferenceInvalid` means request/reference resolution
failed before policy: unknown placement/type key, a supplied `sectionTypeKey`
that differs from the placement's declared type, a version without an ID,
`latest`, a range, or other malformed reference. A known type/placement rejected
because additions are disabled is `TreeAddDenied`; a known child type rejected by
the target parent is `TreeChildTypeDenied`, not a reference error.

Policy errors may include owner-safe `policyPath` and machine-readable reason;
no route returns hidden details before authorization.

### Template upgrade and history

```text
POST /api/documents/:id/tree/template/preview
POST /api/documents/:id/tree/template/apply
GET  /api/documents/:id/tree/history
GET  /api/documents/:id/tree/versions/:version
POST /api/documents/:id/tree/restore
```

Upgrade preview takes `{templateVersion}` for the same ID and returns target,
operations, policy/ACL diffs, conflicts, and `planHash`. Apply takes the same
target plus hash/current `If-Match`. Empty or conflicting plans cannot apply;
preview never skips recomputation.

Restore takes `{version}` and the existing `If-Match`; it returns new version,
`restoredFrom`, and no-op flag. Its target snapshot is not authority to alter
the current pin, policy, or ACLs.

## Migration and compatibility

### 1. Registry, storage, and document templates

- Schema-1/2 document manifests retain their current normalized representation;
  only the TypeScript union and consumer branches change. Schema 3 is rejected
  as a nested document-template reference. Ordinary non-tree documents created
  without a template remain ordinary documents.
- Ship and publish `flowdoc/default-tree@1.0.0` before enabling new tree reads or
  writes. Deployment `defaultTreeTemplate` configuration changes only creation-
  time template selection; the mandatory legacy migration below always uses the
  built-in identity so its node mapping is deterministic.
- `content_document_id` becomes nullable under the document/host invariant.
  Conceptual additive storage includes content descriptor, placement/type
  provenance on nodes and exact standalone template identity/version/hash on
  containers. Effective policy/ACL columns are not a second authority, and no
  source-template/lineage columns exist.
- After migration, existing `document_nodes.acl` values are not read or updated
  by the tree projection or content guards. They may be dropped after rollout;
  old snapshots retain their historical ACLs for owner audit only.
- Snapshot `source` adds both `instantiate` and `migration` alongside the
  existing values. `TreeEventType` and history summaries add
  `tree.instantiated` and `tree.template.applied`; the migration uses the latter
  with its explicit migration marker.

### 2. One-time legacy-tree migration

Every existing/seeded tree is migrated to the built-in default in an explicit,
resumable backfill before the new application paths open. There is no permanent
untemplated-tree read mode and no backwards-compatibility requirement for old
node ACLs. Each tree migration is one row-locked transaction:

1. Preserve every current node ID, parent, position, label, content-document ID,
   document body, and document history.
2. Stamp the root as `{placementKey: "root", sectionTypeKey: "document"}` and
   every non-root as `{placementKey: null, sectionTypeKey: "document"}`. These
   values are read from the built-in's explicit `legacyMigration` mapping. Build
   ordinary document descriptors from the existing pointers; no server-side
   legacy policy supplies the mapping.
3. Pin exact `flowdoc/default-tree@1.0.0` and that standalone manifest's own
   canonical hash.
4. Stop consulting old node ACL rows. The built-in global role mapping governs
   all current nodes; this deliberate migration can change prior per-node
   visibility and must be called out in rollout/audit rather than silently
   preserving exceptions.
5. Increment `treeVersion`, append `tree.template.applied` with migration marker
   `default-v1`, and append a complete schema-2 `source: "migration"` snapshot
   containing the new pin/provenance and effective built-in policy/ACLs.

After commit, close that tree's content collaboration connections and emit safe
tree resets so REST/Hocuspocus re-admission and web reads use the new mapping.
The built-in permits owner add/rename/reorder/reparent/subtree removal, so Phase
1a owner moves do not regress.

Each tree carries a migration state `pending`, `running`, `complete`, or
`failed`. Before cutover marks a tree pending, the legacy resolver keeps its
current behavior. Once pending/running/failed, every new template-aware tree
read, history/detail/restore, structural mutation, section-content REST request,
and tree SSE subscribe returns `503 TreeMigrationRequired` with
`Retry-After: 30` after the normal authentication/scope check. Out-of-scope IDs
remain indistinguishable 404s; authenticated owner error details may include
state and retry guidance, while non-owners receive no manifest/provenance data.
There is no “read-only legacy access” inside this cutover gate.

At cutover start, close that tree's collaboration connections. New Hocuspocus
authentication rejects with the same retryable migration reason; clients
reconnect after successful migration rather than retaining legacy or partially
migrated ACLs. Internal service-only migration retry/readiness operations are
not a public bypass. Ordinary non-tree documents and health endpoints are
unaffected. A rollback or failed migration never substitutes the built-in,
old ACL rows, or a partially written descriptor; retry is safe and idempotent.
Only `complete` reopens normal routes.

Old schema-1 snapshots remain owner-readable historical evidence and are never
rewritten. They are not restore targets after migration because their nodes have
no template provenance; restore returns `TreeRestoreProvenanceRequired` instead
of inventing one or replaying legacy ACLs. The new migration snapshot is the
first normal restore point. This is the accepted no-backwards-compatibility
trade-off of mandatory migration.

### 3. Remaining compatibility rules

- Existing document deletion protections extend from current nodes to retained
  tree-content markers so detach cannot make a document deletable out from
  under history.
- Older web builds that cannot handle `content.kind` and nullable content IDs
  must not open host-containing trees.
- Deprecated pins use the exact pinned loader; no read/restore falls back to
  latest or the configured default. Missing pinned rows are a fail-closed
  availability error, not a reason to trust snapshot policy or ACLs.

## Required/optional semantics

**Chosen:** `presence` is structural only. Required means the unique static
placement must be present after instantiation and in every valid final graph;
it cannot be removed by an ordinary command. Optional means the placement may
be omitted/added/removed subject to its other policies. Required does not mean
complete, non-empty, approved, or populated with host records.

Document completion remains nested document-template policy. Host completion
remains host-owned. `initial` is separate because “may be absent over the
lifetime” and “is absent at creation” are different decisions.

**Rejected alternative:** one `required` flag controlling both structure and
completion. It would require a generic host completion protocol and make delete
or restore depend on live host state.

## Root strategy

**Chosen:** one real root placement and one real compiled root node. It uses
the same content descriptor, label, ACL, history, and anchor machinery as other
nodes but has immutable identity/content bond and is never removable/movable.
It may point to an empty document when only a titled grouping section is
needed. Root rename is template-opt-in.

**Rejected alternative:** a synthetic template root outside `document_nodes`.
That adds a second ACL/parent floor and special history, outline, and restore
rules. The trade-off accepted is one explicit visible root section in exchange
for current one-root invariants.

## Testing strategy

### Manifest, policy, and ACL unit tests

- Discriminated-union schema/kind matrix; every document consumer rejects or
  cannot receive schema 3; tree summaries and document summaries use their own
  counts.
- The built-in exact version is standalone and fully explicit: complete owner/
  editor/viewer/commenter/reviewer mapping, permissive non-root add/rename/move
  and subtree removal, required immovable root, and document type/placement.
- Clone-from-default creates a byte-complete new ID/version with a deterministic
  self-hash and no stored lineage. Editing/publishing a clone leaves default and
  sibling clones unchanged; publishing a new default leaves every clone and pin
  unchanged; manifests carrying source-link fields fail unknown-field validation.
- Unconfigured tree creation selects the built-in; configured creation selects
  exactly the configured standalone custom default; neither changes an existing
  pin or reads another tree template during instantiation.
- Creation requires explicit ID plus exact version: bare IDs, version-only,
  latest/ranges, and wrong-kind pins fail with their specified codes. Default
  config JSON parsing/startup registry validation fails closed, unset config uses
  only built-in `1.0.0`, and changing default config affects only later creates.
- Exact budget-boundary tests pin 16 levels, 32 section types, 128 static
  placements/live nodes, and 50 ACL roles on both valid and over-limit graphs.
- Every mandatory-field omission fails: default/root policy, default ACL, owner,
  type content, placement key/type/children, optional `initial`, root, host
  allowlist/config. Optional-cosmetic omissions remain valid changes only to
  instructions/localization metadata.
- Unknown fields/roles/capabilities, duplicate/missing roots, duplicate placement
  IDs/types, cycles, unreachable types, depth/budgets, content/type mismatch,
  nested schema-3 rejection, invalid removal modes, and unregistered host types
  all fail closed with an exact error path.
- Default/section-type/placement structural policy precedence for every field;
  root invariants, required/optional ancestry, initial inclusion combinations,
  add-type validation, and all child-count violations.
- `addChildren: any`/IDs/`none`, required-type add exclusion, static omitted
  placement eligibility, and all movable/renamable combinations.
- Removal default `subtree`, explicit `promote`/`forbid`, required and
  forbidden descendants, promotion ordering and destination constraints.
- ACL placement -> section-type -> template-default **whole-map selection**:
  omitted placement/type ACL selects the next map; a supplied override replaces
  the entire map; omitted roles and capabilities deny; no implication grants;
  empty maps fail owner validation; parent bounds and reserved owner guard hold.
- Unknown roles in overrides and non-owner `manage_tree` are publish errors;
  missing/incomplete owner at every default/override level fails even though
  runtime owner lockout protection still resolves all capabilities.
- Tree manifest `write` is an explicit publish error directing the author to
  `edit`; document manifests still use their separate `write` normalization.
- `visibility.ts` exact/implied resolver tests cover schema-3 `[edit]`,
  `[read, edit]`, comment-only, review-only, and owner cases alongside legacy
  edit/comment/review implication fixtures, proving no schema-3 caller enters
  `expandCapabilities` and parent modes cannot mix.
- Strict `nodeRoles` parsing at every limit/type/control-character boundary,
  prototype-safety, fail-closed verification, and `toTreeClaims` propagation.
- Deterministic upgrade plans including whole-map ACL/policy diffs; publication
  of unrelated/default/clone versions never changes the plan or current pin.

### Policy-matrix and server integration tests

Use a table over static/type-driven nodes, required/optional presence, all three
removal modes, add modes, count limits, rename/move flags, root/non-root, and
owner/non-owner:

- each allowed add/rename/reorder/reparent/remove succeeds with exact positions
  and one version/event/snapshot; each denied cell returns the specified code
  and changes nothing;
- same-parent reorder needs only reorder, cross-parent move needs reparent and
  normalized target admission, required/static sources use their section type
  without appearing in add options, and `none` targets reject adoption without
  blocking legal existing-child reorder;
- unknown placement/type and type mismatches return
  `TreeTemplateReferenceInvalid`; present/required valid placements return
  `TreePlacementConflict`; disabled additions and parent admission return their
  distinct add/child-type codes;
- subtree protection cannot be bypassed through an ancestor; promote preserves
  children and content while enforcing final parent/depth/count limits;
- all mutations require owner/`manage_tree` and current `If-Match`, recheck
  policy under lock, and handle no-ops/stale versions correctly;
- add of a static subtree and nested document seeding are atomic; induced
  document/history/event failures create no partial nodes/documents/orphans;
  new documents have tree-owner ownership, reserved unique keys, creator actor,
  and no ordinary bucket listing;
- removal and upgrade retain document rows/history and perform zero host calls;
  detached content is denied on direct REST/WebSocket and protected from normal
  deletion;
- template-only ACL has no per-node mutation route, GET role-map data stays
  owner-safe, and policy/action hints match independent server enforcement;
- preview/apply detects drift, validates existing nodes against target policy,
  never leaves unknown-type survivors, applies reviewed ACL changes without
  preserving stored exceptions, and closes affected collaboration connections;
- deprecated exact pins load, missing/hash-mismatched/latest-only/default
  replacement lookups fail closed;
- legacy migration preserves all IDs/content/history, stamps built-in
  provenance/pin, appends exactly one version/event/`migration` snapshot per
  tree, resumes idempotently after induced failure, closes providers, and
  applies default rather than old node ACLs;
- pending/running/failed migration trees return authenticated
  `503 TreeMigrationRequired` with `Retry-After: 30` on tree/history/mutation/
  section REST/SSE, out-of-scope calls stay 404, Hocuspocus rejects until
  completion, and no implicit old/default ACL path reopens;
- migrated owners retain add/rename/reorder/reparent/subtree behavior, old
  schema-1 history remains readable, and its restore fails explicitly for
  missing provenance while the new migration snapshot restores normally.

### Content authorization tests

- Full role/capability matrix across selected template-default/type/placement
  maps, omitted-role denial, named node roles, visible/hidden ancestors, direct
  document URLs, block/thread helpers,
  FlowDoc transfer, and host sections.
- Scope and content-document-narrowed tokens both enforce the owning tree;
  document narrowing does not accidentally produce a container-scope 404 before
  section evaluation or bypass section checks.
- Hocuspocus rejects no-read nodes, forces read-only without tree `edit`, and
  re-authenticates after detachment/template ACL apply; database/policy failures
  fail closed.
- Migrated legacy direct content routes intersect the built-in current mapping,
  never their pre-migration node ACL rows.
- A FlowDoc grant or host-role expectation never makes a denied host read/write
  succeed; hidden host nodes make no renderer or backend request.

### History and restore tests

- Add/rename/move/subtree-remove/promote-remove versions and diffs have exact
  actor, IDs, old/new values, retained documents, and schema-2 audit policy/ACL.
- Snapshot descriptors preserve nested `{id, version, manifestHash}`; a null
  nested pin appears only for intentionally empty documents, and parser tests
  reject a non-null pin missing any component.
- Restore keeps the **current** pin, derives current ACLs for surviving and
  re-added nodes, never replays snapshot ACL/policy, preserves content bodies,
  and writes a new restore snapshot containing actual current audit values.
- Restore rejects unknown restored section types/placements, missing content,
  invalid current parent admission/required presence/child bounds/forbid,
  unavailable current pin, and invalid host descriptors atomically.
- Surviving-node differences in content ID, kind, nested ID, nested version,
  nested manifest hash, null/non-null state, or host descriptor return
  `TreeRestoreContentBondConflict`; re-added retained documents undergo the same
  exact pin check, and no nested seeding/latest lookup/descriptor rewrite occurs.
- A deprecated current pin restores; an unavailable old historical pin does not
  trigger policy replay; host denial does not block restore.
- Schema-1 pre-migration restore returns `TreeRestoreProvenanceRequired` without
  writes or ACL replay; the schema-2 migration baseline and later versions use
  the current built-in/custom pin normally.
- Owner receives detailed restore event; non-owners receive only safe wake-ups.

### Web interaction and browser proof

- Unit/component tests verify owner/non-owner affordances, every
  `actions.*: false` state, no client policy recomputation, normalized
  `addChildren` versus narrower add options, required/static cross-parent
  admission, `none` targets, inline rename keyboard behavior, drag and keyboard
  move parity, and subtree/promote confirmation counts/copy.
- Every `removeReason` token has a disabled/hidden rendering and server-request
  assertion; `null` appears only when removal is allowed, and non-owners never
  receive or synthesize policy data beyond `not-owner`.
- SSE create/rename/move/delete/template/restore refreshes preserve selection
  where valid, unmount vanished providers/renderers, and update read-only state.
- **Browser proof:** as owner, add a document section and a host section, rename,
  reorder, reparent, remove with subtree and promote variants, and confirm
  retained content can be reattached by history; verify two tabs update over
  SSE and stale writes get a version conflict.
- Repeat under a restrictive pinned policy: add disabled, rename disabled,
  drag/keyboard move disabled, removal forbidden, and required rows locked.
  Attempts to forge each request are denied by the server, not merely hidden in
  the browser.
- Repeat as a non-owner with section edit rights: document editing may work,
  but no authoring controls appear and structural requests return 403.
- History preview mounts no editors/host renderers; host denial and unknown
  renderer remain node-local with no host data leakage.

## Acceptance criteria

1. The versioned built-in default works without configuration and contains the
   full baseline role map, add-any/rename/move/subtree policy, default document
   type, and required immovable root. A deployment can select another exact
   default for new trees without changing existing pins.
2. Every custom template is a complete standalone manifest with its own hash.
   Clone-from-default retains no lineage and creates no propagation in either
   direction; runtime has no hidden policy, ACL, or legacy fallback.
3. A schema-3 template compiles its initial mixed hierarchy into ordinary flat
   nodes with stable IDs, correct positions, content bonds, and provenance.
4. Every structural action is controlled by effective pinned-template policy;
   the built-in default removal is `subtree`, and no hardcoded API removal mode
   exists.
5. Every node's ACL is one complete current placement/type/template-default map;
   omission denies, unknown roles/capabilities fail publication, and no manual
   per-node authority or `edit`/`write` disappearance remains.
6. Structural authoring is owner-only through `manage_tree`; templates can
   restrict operations further but cannot grant `manage_tree` to another role.
7. Add and nested content creation are atomic, owner-owned, audited, and never
   partially persisted; removal never deletes content or host data.
8. The outline uses server effective policy/actions for add, inline rename,
   drag/keyboard move, and accurate removal confirmations; restricted policies
   are both disabled in UI and enforced by the server.
9. Template publication changes no existing tree. Explicit apply previews
   policy/ACL diffs, validates all current nodes, and revokes/refreshes live
   access safely.
10. Direct content REST and Hocuspocus paths intersect tree section and document
    authorization, including document-narrowed tokens and migrated trees.
11. History is exact for audit. Restore keeps the current pin, restores structure
    and labels only, derives current template ACLs, and never replays historical
    ACLs, policy, content, or host state.
12. Every legacy tree migrates to the built-in with stable content/node IDs and
    a new migration history point; owner moves continue, old snapshots remain
    readable, and no legacy per-node ACL or policy authority survives.
13. Host-role expectations and FlowDoc capabilities never substitute for host
    authorization; host failures degrade locally without hidden data leaks.

## Risks

- **Pinned manifest on read/admission.** Small manifests and bounded trees keep
  resolution cheap; registry pins need reliable indexed loading. Never trade
  correctness for latest-version or snapshot fallback.
- **Token size.** Node-role claims can outgrow JWTs. Limits are mandatory; a
  later signed grant-reference design must not become an unbounded fallback.
- **Upgrade policy drift.** Existing types and final graph constraints can make
  upgrades/restores conflict. Detailed owner-only plans and atomic rejection
  are preferable to silent grandfathering.
- **Live ACL revocation.** A template apply that only changes the pin is not
  enough; connection close/re-admission and visible-tree reset are required.
- **Content retention growth.** Detached documents are intentionally retained
  and excluded from direct access/listings. GC waits for history retention and
  an explicit owner workflow.
- **Internal document addressing.** Reserved keys and listing exclusions must be
  consistent across bucket APIs so internal section documents neither collide
  with user keys nor become a direct authorization bypass.
- **Migration changes access.** Built-in migration deliberately replaces old
  node ACLs and retires pre-migration restore targets. Maintenance cutover,
  resumable transactions, audit markers, and explicit release notes are required;
  a permanent frozen legacy ACL path is not an acceptable shortcut.
- **Deliberate clone divergence.** Standalone clones duplicate policy and do not
  receive later default fixes. Treat upgrades as new immutable versions with
  explicit whole-tree ACL/policy previews, never as background propagation.
- **Config sensitivity.** Host config and role expectations are visible to
  section readers/history owners and must contain no secrets.
- **False completeness expectations.** Required presence is not content or host
  completion; readiness remains separate.

## Open questions

1. **Should instance-specific ACL exceptions ever be allowed?** Default and
   chosen v1 answer: no. Every grant comes from the selected complete ACL map in
   the standalone template. The deferred alternative—template defaults with
   owner-authored per-node overrides—would require a second authority, explicit
   precedence, upgrade conflict rules, audit UI, and a new human decision;
   nothing in this design implements around that possibility.
2. **What are the exact config schemas and backend mappings for initial host
   types?** Each deployment supplies narrow validators/renderers; no generic
   URL-driven component or invented host fields.
3. **Must future tree-level readiness include host completion, and how is it
   attested?** Not in this phase; require a later signed/versioned host evidence
   design rather than storing live host state in tree history.
4. **What freshness do hosts need for external data changes?** Default to
   host-owned polling/subscriptions with disposal on unmount; tree SSE remains
   composition-only.
5. **When should repeated section types become a shared library?** Keep them
   template-local until namespacing/review/deprecation governance exists, then
   copy immutable definitions into standalone versions rather than resolving a
   shared latest definition at runtime.
