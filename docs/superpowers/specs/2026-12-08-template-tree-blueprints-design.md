# Template-defined tree blueprints with host-rendered sections

**Status:** draft for review
**Date:** 2026-12-08
**Related:** [`2026-12-07-document-tree-architecture-design.md`](2026-12-07-document-tree-architecture-design.md), [`2026-12-08-tree-history-time-travel-design.md`](2026-12-08-tree-history-time-travel-design.md), [`2026-12-04-host-anchors-images-annotations-design.md`](2026-12-04-host-anchors-images-annotations-design.md)
**Decision in one line:** every schema-3 tree template is a complete standalone
manifest with explicit ACL/policy; independently signed tree claims and
non-widening migration govern access, every content path is centrally
authorized, live sessions expire and revoke across instances, and restore never
replays policy or ACLs.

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
  content or historical ACLs. Legacy migration must first prove a non-widening
  old-versus-new effective-principal diff. Restricted trees use an owner-only
  migration template pending explicit grant review; unrepresentable trees stay
  unavailable. Restored-node ACLs always come from the **current** pin.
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
- Migrate with stable node/content IDs and no silent widening: only an exact
  effective-principal equivalence permits the default; restricted trees become
  owner-only pending owner approval, and unrepresentable trees remain blocked.
- Make independent tree grants, centralized content authorization, expiring and
  revocable live sessions, bounded data retention, erasure tombstones,
  tamper-resistant storage privileges, and log/metric minimization release gates.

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
- Unlimited audit/backup retention or unobserved destructive cascades. Finite
  lifecycle jobs and the reviewed erasure path below are part of v1.
- Hash-chain/non-repudiation claims. v1 records a transactional activity log,
  not tamper-evident audit proof; externally anchored evidence is a later choice.
- New runtime dependencies. Existing dependencies are sufficient; any transitive
  update requires separate security review and an intentional lockfile-only diff.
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
- Treating content-document ownership, foreign `nodeRoles`, or an opaque ID as a
  tree grant, or widening legacy access by applying the default automatically.
- Relying on browser teardown, client filtering, a UX role fallback, or one
  instance's connection close as an authorization boundary.
- Embedding tree/node identifiers or target-derived labels in user anchors, or
  treating comments, labels, manifests, and host responses as trusted markup.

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
  /** Required on registered migration templates; inert after migration. */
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
  user key allocation. Generic relocation of tree participants is forbidden in
  v1, so section keys and grant locations cannot drift; renaming a container
  alone does not silently rekey them;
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
outside the non-widening legacy migration and its fresh-diff owner grant-review
path (which can approve a custom template ID) requires a later migration design.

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
  policy/ACLs for audit. Non-owners receive only projection-driven
  `tree.invalidated` under the recipient-projection delivery policy.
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

`owner` is reserved and means the exact selected **tree grant** role, never the
content-document role. **Every** top-level or override ACL map must explicitly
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

### 2. Independent signed tree grants and `nodeRoles`

Document authorization and tree authorization are separate inputs. A production
JWT uses the existing verified `doc`/bucket/prefix and document `role` for
schema-1/2 content policy, and adds an explicit `treeGrants` array for tree
policy. A content-document `role: "owner"` never enters the tree resolver or
activates its reserved owner bypass.

```json
{
  "bucket": "contracts",
  "prefix": ".flowdoc-tree/tree-container-uuid/",
  "role": "editor",
  "treeGrants": [
    {
      "treeId": "tree-container-uuid",
      "bucket": "contracts",
      "prefix": "projects/acme/",
      "role": "editor",
      "nodeId": "node-overview",
      "documentId": "doc-overview",
      "nodeRoles": {"node-overview": ["contributor"]}
    },
    {
      "treeId": "tree-container-uuid",
      "bucket": "contracts",
      "prefix": "projects/acme/",
      "role": "viewer",
      "nodeId": "node-appendix",
      "documentId": "doc-appendix",
      "nodeRoles": {}
    }
  ]
}
```

**Canonical schema (the only supported representation):**

```ts
type TreeGrant = {
  treeId: string;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  /** Both absent = tree-wide. At least one present = section-scoped. */
  nodeId?: string;
  documentId?: string;
};
```

The example above mints one N-section token with two section entries in the one
`treeGrants` array. This is also the canonical contract for tree-section feature
work; alternate singular `treeGrant`, `scope`, `treeRole`, or
`contentDocumentIds` forms and second parsers are forbidden and rejected as
unknown fields/claims. A scoped entry with `role: owner` is invalid. Only a
tree-wide entry (both bindings absent) with that independently signed role can
activate the reserved tree-owner guard and structural/history administration.
No scoped or node-role assignment manufactures `manage_tree`.

Each grant is meaningful only when the requested tree container has exact
`treeId` and bucket and its current key is within that folder-boundary prefix.
There is no implicit tree role inherited from `claims.role`, a content-document
ID, a different grant, or a wildcard bucket role. `toTreeClaims(claims, treeId,
{nodeId, documentId})` selects exactly one entry for that exact resource and
returns only its role and nested roles. Missing matches deny; known IDs never
substitute for grants. A section-scoped entry is ineligible for a tree-wide
projection, structural operation, sibling, descendant, another node, or a
different content document. When both bindings are present, the current
attachment must join exactly that node, document, tree, bucket, and prefix; a
mismatch, missing attachment, detachment, or tombstone denies rather than
falling back to either binding alone.

For a single `treeId`, a token uses exactly one form: either one tree-wide grant
or 1–8 distinct section grants. Mixed forms, repeated tree-wide grants, repeated
`treeId+nodeId` or `treeId+documentId` bindings, and different
role/bucket/prefix/twin representation of the same binding are duplicate or
conflict errors. A `documentId`-only entry and a `nodeId` entry resolving to the
same attachment are rejected before use. Different roles never create capability
union or first-match-wins behavior. Different section entries are independent
resources, never additive grants on parent, sibling, or descendant nodes.

`AccessClaims.treeGrants` accepts only verified, strictly parsed values using
own-property iteration, canonical tree role keys, UUID tree IDs, existing bucket
and prefix validation, and the same strict role parser everywhere. Duplicate
roles, control characters, wrong types, unknown base-role values, and excessive
sizes fail verification closed. The reserved string `owner` is forbidden in every
`nodeRoles` array, whether nested in a signed tree grant or in a legacy top-level
assignment, and a node-role assignment containing it makes the whole token
invalid. Only `treeGrants[].role = "owner"` can request the independent reserved
tree-owner guard. A base viewer plus nested `owner` therefore remains viewer or
fails token parsing, never a full owner, and no node assignment can manufacture
tree-wide `manage_tree`. The dev parser runs the identical rejection path.

Scoped `nodeRoles` may name only the bound node (resolved from `documentId` when
needed); another node ID is an invalid foreign assignment and grants nothing.
Unknown non-owner role names remain inert only when the selected current
manifest does not declare them; malformed or foreign assignments are never a
fallback to base-owner/tree-wide behavior.

Per-grant `nodeRoles` limits are 64 node IDs,
32 role keys per node, 200 UTF-16 code units per node ID, and 16 KiB canonical
JSON. A token has at most 8 tree grants and 64 KiB of canonical `treeGrants`.
Top-level legacy `nodeRoles` remains meaningful only to the pre-migration legacy
resolver; schema-3 resolvers never read it. Roles in another tree's entry are
foreign and inert. Unknown names in the selected tree grant nothing.

A scoped grant authorizes exactly its bound resource after the central parent
check, not its subtree. For each ancestor, the signed base role is evaluated only
as a **predicates-only admission requirement** against that ancestor's current
ACL, so a `read`/action denial at any parent blocks the target and foreign
`nodeRoles` cannot repair it. This path check never authorizes returning or
mounting an ancestor, sibling, or descendant. A scoped tree response returns only
the bound visible node/descriptor with `rootId: null`, no parent/descendant rows,
sibling positions, global version, or hidden-count errors. Document REST,
comments, assets, search, host calls, and Hocuspocus likewise resolve only the
bound node/document.

For N-section providers, top-level `doc` narrowing is omitted because it would
permit only one content document. The issuer instead signs each distinct
node/document entry and also a compatible **document-authorization** bucket/
prefix or explicit per-document scope. A reserved internal-document prefix such
as the example's `.flowdoc-tree/<tree>/` can supply that document scope without
turning it into tree scope. If a caller presents a top-level `doc` that differs
from a section entry's `documentId`, selection fails. Independent schema-1/2
content policy still sees the original document `role` (for example content
owner versus tree viewer), not the tree-grant role. Up to eight distinct
sections can therefore share one array while every request resolves exactly one
entry; larger provider sets require separately issued bounded tokens. Cross-tree,
cross-bucket, cross-prefix, renamed-prefix, and foreign-role bindings fail closed.

The same parser and this negative matrix are normative for both design
workstreams:

| Case | Required result |
| --- | --- |
| Tree-wide plus section entry for the same tree | Reject token; no union or preferred scope. |
| Duplicate section binding with differing role/bucket/prefix | Reject token as duplicate/conflict. |
| `nodeId`-only and `documentId`-only entries resolving to one attachment | Reject at attachment resolution before use. |
| `role: owner` on a section entry, or viewer with nested `owner` | Reject token; no full owner or `manage_tree`. |
| Both bindings present but node/document not currently bonded | Deny resource; never select by only one binding. |
| Entry names another tree, bucket, prefix, foreign node role, sibling, or descendant | No match/assignment; generic denial with no resource oracle. |
| Section grant plus separate document-owner role | Keep document ownership plus exact section capability; no tree-owner bypass. |
| Visible target beneath a `read`-denying parent | Deny target content and projection despite exact binding. |
| Nine entries, ninth repeated binding, >64 KiB array, >16 KiB roles, 65 role-bearing IDs, or 33 roles on one node | Reject at the applicable limit; no truncate-then-grant behavior. |
| Expired/>15-minute token, or open socket reaches admission+15 minutes | Verification fails or socket closes; reconnect reruns exact attachment and grant selection. |

Production verification requires the configured issuer and audience, accepted
algorithm, valid `nbf`/`iat` when present, and an `exp` represented by
`expiresAt`; missing/invalid expiry is not accepted. Tokens have a maximum
15-minute lifetime. Every REST check and WebSocket admission verifies these
properties anew; weak production credentials never fall back to dev claims.
Request bodies never supply grants. The loopback-only dev minting path accepts
the same shapes and bounds, but cannot create production authority. For local
compatibility only, the verified dev wildcard may synthesize a resource-local
owner tree grant after loopback/socket and central-coverage checks; it is never a
production claim, never crosses a proxy/public bind, and never relaxes the
independent tree-node mapping tests.

Hosts learn initial IDs through the owner-only placement map and later IDs after
authorized additions. An ID is only a lookup key inside an explicitly signed
tree grant, never a capability by itself.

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

### 4. Central content authorizer and release gate

**The centralized tree-aware content authorizer is a hard prerequisite for any
tree page, history UI, comments, anchors, or search that claims per-node
confidentiality.** Until the coverage gate passes, those product surfaces and
per-node hidden semantics remain disabled; the previous container-only route
behavior is not an acceptable production confidentiality boundary.

The only content authorization entry point is a central
`requireTreeContentAccess` integrated into `requireDocumentAccess` itself, so a
future route cannot accidentally call the old scope-only helper. Block/comment/
template helpers must layer on that same result rather than fetch their own
base authorization. For a content document with a current owning node it:

1. Verifies JWT signature, issuer/audience/expiry, current document
   bucket/key/`doc` narrowing, and the requested schema-1/2 content capability.
2. Loads its owning node, complete ancestor chain, tree location/pin, migration
   state, attachment/content bond, and required tree grant. The tree ID, bucket,
   and prefix must match that grant exactly. Document role never substitutes for
   this grant.
3. Resolves exact tree/node capabilities with the standalone template resolver
   and full parent bounds, or the explicit pre-cutover legacy mode where still
   applicable. Missing matching grants, attachments, registry rows, or migration
   completion fail closed.
4. Intersects independently computed document and tree capabilities as
   `read -> read`, `comment -> comment`, `write -> edit`, `review -> review`, and
   `owner -> manage_tree`. The document-side schema-1/2 action/lock/self-approval
   policy then runs unchanged. Both authorities must allow every operation.
5. Repeats this check against current state on every request/message, and uses
   safe generic denial without node IDs, ancestor IDs, hidden labels, counts, or
   differentiated skip reasons.

A versioned **route-coverage inventory** enumerates actual Express routes and
Hocuspocus hooks, each with its required central wrapper/action. Deployment
readiness fails with `TreeAuthorizerCoverageIncomplete` for an unregistered or
incorrectly wrapped route; an unlisted runtime route defaults to deny. The
required inventory includes:

- document metadata/detail/access, rename/delete, and direct-document lookups;
- generic document relocation `POST /api/documents/:id/move`, every
  collection/by-key move alias, every source/destination namespace lookup used by
  those variants, and reserved `.flowdoc-tree/<tree>/<node>` namespace handlers;
- every direct Yjs/Hocuspocus authenticate, read/load, update/store, and
  disconnect/revalidation hook;
- comments/threads/list/create, replies, resolve, delete, blocking review;
- assets upload/read/original/all renditions/delete and asset-linked comments;
- requirements, reviews, sign-offs, locks, workflow/status/submit/accept/return;
- block lists/detail/markdown/read/insert/replace/delete;
- Markdown import/export, translations list/read/create/delete;
- document history/list/detail/content restore/version export;
- FlowDoc import/export/transfer/staging/finalization/approval paths;
- search/find/snippets/replace/replace-all and any cached result/index fan-out;
- debug/development state/Yjs/cache/support-bundle routes and dev-token minting;
- tree reads/SSE replay, host mounting paths, and live/browser-cache reset paths.

**Generic document relocation is forbidden for tree participants in v1.** This
is a product rejection, not a successful mutation with optional revocation:

- For a tree container at `/api/documents/:id/move` or a collection/by-key alias,
  the central move action loads the current tree classification and requires an
  exact matching `treeGrants.role = "owner"` plus `manage_tree`, never a
  bucket/document `owner` role or a viewer grant. Missing/wrong-prefix grants
  return `403 TreeForbidden`; a valid tree owner then receives
  `409 TreeContainerMoveNotSupported`.
- For attached **or retained** tree content, the same action uses
  `requireTreeContentAccess` with the owner/manage action and rejects with
  `409 TreeContentMoveNotSupported`. A content-document owner plus tree viewer
  fails the central owner/manage check instead. Direct content IDs and internal
  node keys provide no bypass.
- No move helper/alias copies the row, changes bucket/key, increments an epoch,
  appends history, or touches a room when the target is a tree participant. The
  rejected attempt therefore creates no stale-but-legitimate post-move access.
  Ordinary non-tree documents retain their existing scoped relocation rules but
  cannot enter `.flowdoc-tree/`: creating/moving into that reserved prefix
  returns `409 TreeNamespaceReserved` after normal bucket-write authorization.
- Collection listings always exclude all internal section documents, including
  retained ones. Reserved-namespace collection/by-key metadata/content lookups
  return 404; other generic lookup/list routes must filter or invoke the central
  authorizer rather than reveal existence and then authorize a subsequent move.
  Tree containers themselves appear only when their root/read projection is
  visible through the selected matching tree grant. Cross-scope return codes do
  not disclose an alternate bucket for a known document ID.
- A later product requirement to relocate a tree container needs a new reviewed
  design, not a loosened generic guard: it must be a tree generation mutation
  under the tree row lock, append a durable event/snapshot, close every attached
  content room on every instance after commit, and make reconciliation and late
  stores observe that epoch. It is not implemented under the v1 ban.

Development-only routes must still be wrapped or absent from production, not
omitted because a caller is ostensibly local. One test starts a second server
with each wrapper intentionally removed and requires either readiness failure or
a totally failed request. Static source-string checks alone are not coverage.

The transitional role fallback is **UX-only**. It may decide whether an early
client should show an editor while credentials are being loaded, never which
identity or capability a server accepts. It expires at the effective capability
API/feature-flag boundary: enabling tree content, history, comments, or search
removes the fallback from token issuance and route authorization in the same
release. All protected projections use recipient-bound validation and
`Cache-Control: private, no-store`; shared/CDN cache keys never include tree
content. Visibility resets clear browser projections/providers and cached
resolved links, which is defense in depth behind server denial.

Detached or erased content has no current visible owning node, so normal direct
URLs and collaboration admission deny it. Orphan inspection uses a separate
owner-tree-grant route. Migration does not reopen old node ACLs: the current
standalone migration map applies after the non-widening decision below. Direct
IDOR tests exercise every inventory row with known IDs and IDs learned from
comments, anchors, errors, history, FlowDoc exports/staging names, storage/revision
IDs, and stale browser/server caches.

### 5. Hocuspocus expiry, admission, and cross-instance revocation

`authorizeCollaborationConnection` performs the central check with a selected
matching tree grant after token/room/scope verification:

- no current visible owning node or no section `read`: reject admission;
- no section `edit`: force `connectionConfig.readOnly = true`, regardless of
  document write capability;
- `canEditAnySection` grants write only when both existing nested document policy
  and exact tree section `edit` allow it;
- loader/database/policy/grant failures fail closed for read admission, not to
  an owner or writable fallback;
- `contentDocumentId: null` never creates a provider/token.

**Token expiry is server-enforced.** For every authenticated Hocuspocus timer,
not only tree content, the server schedules a hard close at `min(verified exp,
admission + 15 minutes)`, with no grace period and any long-timer remainder
rescheduled as needed. Cancellation on disconnect must not cancel the close
deadline of another connection sharing a token. Admission and every update hook
also verify `Date.now() < expiresAt` and a still-open authorization generation.
A client that never refreshes is disconnected no later than expiry. Reconnect
requires a newly valid token and reruns document/tree grant, attachment,
ancestor, template, and migration checks; old socket identity does not survive.

After **every successful tree mutation**, the post-commit invalidator closes all
content rooms for that tree on all collaboration instances. Closing the entire
tree is the chosen rule for the fixed 128-node bound and avoids error-prone
partial invalidation. This applies to create, rename, reorder, reparent,
promote/subtree removal, restore, template apply, explicit grant approval,
migration, anchor/content-bond changes, and any current/future ACL or attachment
mutation. A rename is included even though it normally preserves grants, so a
new mutation cannot accidentally skip the only reliable invalidation path.

The durable `document_tree_events` sequence is the invalidation source. The
existing Redis event bus provides wake-ups, not the sole guarantee:

1. A post-commit writer closes its local tree rooms and publishes the durable
   sequence wake-up. Every remote instance tracking that tree closes all its
   rooms on receipt; no hidden node IDs are needed.
2. Each instance keeps a durable-event cursor and reconciles every 30 seconds
   per tree with active rooms, plus immediately after Redis reconnect or a
   suspected sequence gap. A wake-up is parsed as a hint and verified against
   the event table.
3. On any gap, stale floor, missed-notification state, database error, or cursor
   uncertainty, the instance **closes affected rooms immediately and pauses new
   admission** until catch-up establishes a current cursor. Closed rooms never
   remain merely writable/read-only while uncertain. A constant-frequency sweep
   bounds stale access even if every notification was lost.
4. Reconnection uses the current DB/event generation and central authorization.
   Clients must discard their previous Yjs provider, refetch the filtered tree,
   and reconcile content before presenting edits. Every attached content
   revision store and remote-origin update application also carries the
   connection's admitted `treeVersion` and transactional attachment check. An
   older version is rejected and its room closed instead of being merged after
   an ACL/graph/content-bond epoch changed. Browser cache/provider teardown is
   defense in depth only.

Two-instance release tests drive writes and reads on both connections while
mutating the other instance: reparent beneath a hidden parent, restore that
removes a node, subtree detach, template/migration grant revocation, content-bond
change, and token expiry. Dropping the Redis notification and restoring the bus
later still closes remote rooms by the 30-second reconciliation deadline, pauses
admission during cursor repair, and never replays an update admitted before the
revocation epoch.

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
  remain restorable for the configured retention window (default 90 days)
  unless a legal hold or earlier erasure applies.” N comes from the owner's
  complete current snapshot; hidden-descendant ambiguity does not exist for
  owners.
- `promote`: names the number of direct children that will move to the selected
  node's parent and shows the same finite-retention explanation.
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

Detailed owner activity and non-owner projection-driven `tree.invalidated`
trigger filtered tree reset/refetch. Durable events and recipient-aware catch-up
remain authoritative; SSE is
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
4. **Remove.** Never delete content or call the host as a side effect. A durable
   tree-content retention marker survives detachment, starts the default 90-day
   content-retention clock, and blocks ordinary unreviewed deletion. Direct
   content REST and collaboration deny detached content even while retained;
   only reference-aware retention or the reviewed erasure path may remove it.
5. **Restore within retention.** Reattach the exact historical document ID for a
   re-added node; do not restore its body. Missing documents cause
   `409 TreeRestoreMissingContent`, and erased/tombstoned documents cause
   `409 TreeRestoreContentErased`, before any write. Expired activity snapshots
   and descriptor/content mismatches likewise fail closed.
6. **Unavailable/corrupt descriptors.** Unknown stored content kinds fail closed:
   no editor/provider or host call, only a label-only unavailable body. Mutations
   depending on that descriptor and restore of an invalid descriptor are
   rejected rather than guessed.
7. **Finite retention and erasure.** Reference-aware retention, legal holds,
   tombstoned erasure, backup expiry, and administrative receipts are v1
   requirements, not deferred cleanup. Restore of expired/erased content fails
   closed as described in the lifecycle section.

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

Non-owners receive only projection-driven `tree.invalidated`, including when
hidden-only details would reveal activity. No invalidation is sent when their
visible projection is unchanged. Clients refetch rather than trust hidden or
version-bearing event payloads; owner-only details use separate authorization.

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

### 3. User-content host refs and untrusted text

User-authored tree/host anchors must not contain structured refs such as
`tree:<treeId>/section:<nodeId>`, target ancestry, or target-derived persisted
labels. The host creates a random opaque reference with at least 128 bits of
entropy, encoded as 1–64 URL-safe base64url characters, and stores the actual
target mapping only in its own server-side record. That mapping ref is neither an
IDOR-proof credential nor a URL, filename, host name, or route fragment. Source
Yjs, comments, exports, history, and caches may contain only the opaque ref and
an optional explicitly author-written display string, never an automatically
copied target label.

Before resolution and for every unauthorized/missing/expired result, clients
render only a generic “Linked section”/“Unavailable link” placeholder. They do
not fall back to a target-derived stored label because source history survives
permission changes. Resolved target IDs, titles, route metadata, and host
responses are discarded on tree generation, ACL/attachment change, token expiry,
and provider teardown. Disposing these artifacts is defense in depth; the host
still repeats its own authorization on each lookup.

A ref is never interpolated into an arbitrary URL or fetched directly. A
trusted host server definition resolves it through a fixed record lookup with
the caller's host credentials and, when FlowDoc-owned, the current tree/node
grant. Navigation uses a bounded route ID from that definition, a fixed
allowlisted HTTPS origin, and server-side record identifiers validated by the
host. Only local development may allow an explicit loopback HTTP origin. No
`javascript:`, `data:`, `file:`, unexpected-protocol, protocol-relative,
credential-bearing, encoded-redirect, or internal/network-metadata URL is
resolved or followed. A host response cannot supply a successor origin, DNS name,
IP literal, redirect target, or iframe URL; other non-host records are not
requested. Renderer links remain within the static route allowlist.

Labels, instructions, comments, quotes, replies, search strings, replacement
text, snippets, host config/errors, manifest text, and persisted author display
strings are untrusted data at every sink. React uses text nodes; no
`dangerouslySetInnerHTML`, raw HTML Markdown rendering, raw SVG/HTML injection,
or string-built host markup is permitted. Escaping is structural and does not
need a new sanitizer dependency. Length/byte caps and cache limits are
centralized below and enforced independently at input, projection, export,
logging, and response boundaries.

### 4. Outline, anchors, and failure modes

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

`GET` returns `rootId`, visible nodes with content descriptors,
nullable content IDs, visible provenance, and effective section capabilities.
Only the explicit tree owner additionally receives `treeVersion` and effective
authoring/action state. Non-owners receive only a recipient-projection ETag and
no global version, full role map, or hidden policy.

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
| Generic tree-container relocation, after verified tree-owner grant | `409 TreeContainerMoveNotSupported` |
| Generic attached/retained content relocation, after central owner/manage check | `409 TreeContentMoveNotSupported` |
| Ordinary document create/move into tree-reserved namespace | `409 TreeNamespaceReserved` |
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
| Migration evidence cannot produce a safe non-widening target | `503 TreeMigrationUnrepresentable` |
| Restore target was erased/tombstoned | `409 TreeRestoreContentErased` |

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

## Lifecycle retention, erasure, and activity-log integrity

### 1. Data classes and finite schedules

“Indefinite retention” is not a v1 policy. Active/attached content remains while
it is in active use and while its tree is open; closure, detachment, or last live
reference starts the retention clock. Defaults below are configurable only to
finite positive day counts within stated maxima, and every override is validated
and recorded by deployment without content/tenant identifiers in metrics.

| Data class | Default after detachment/closure/creation | Configuration and hard ceiling |
| --- | --- | --- |
| Detached section Yjs state, nested document versions, comments/replies, assets/renditions, translations, retained exports/staging | 90 days after last live reference/detachment | `TREE_CONTENT_RETENTION_DAYS`, 1–365 |
| Tree snapshots/events, labels, descriptors, actor names, ACL and principal-diff evidence | 365 days | `TREE_ACTIVITY_RETENTION_DAYS`, 1–3650 |
| Operational structured logs | 30 days | `TREE_LOG_RETENTION_DAYS`, 1–90 |
| Aggregated low-cardinality operational metrics | 90 days | `TREE_METRICS_RETENTION_DAYS`, 1–365 |
| Encrypted database/media backups | 35 days, with key/media destruction verified | `TREE_BACKUP_RETENTION_DAYS`, 1–90 |
| Debug/support bundles | 7 days | `TREE_SUPPORT_RETENTION_DAYS`, 1–30 |
| Non-content erasure tombstones/receipts | Until the last possibly referencing backup is expired plus 30 days; long enough to prevent revival | Computed, never disabled |

Once attached content is detached, its 90-day content deadline applies even if a
365-day activity snapshot still references it. The reference graph records that
fact and renders that older snapshot as a pointer to an erased/expired body, not
as permission to retain the body secretly. Snapshots older than their activity
schedule cannot be restore targets. An active tree is not auto-erased merely for
being old; closing the container starts a definite post-closure clock.

A legal hold is an explicit privileged record with hold ID, reason code, scope,
requesting authority, creator, start, and `reviewAfter <= now + 90 days`. It
blocks every content/backup/log deletion for that scope only while authorized.
Legal/privacy administration must renew after documented review; releasing the
hold resumes the original deadlines rather than restarting them silently. Holds
and releases append activity receipts with no section text. There is no default
hold or indefinite privileged reservation.

### 2. Reference-aware GC and audited erasure

The retention worker builds a reverse-reference graph over current nodes,
retained/detached tree content, every live snapshot and schema,
`document_versions`, comments/replies, assets/renditions, translations, content
and template descriptors, anchors/opaque refs, search indexes/caches, FlowDoc
transfers/staging, support bundles, backups, and legal holds. Every candidate is
checked again for active references, migration state, deadlines, and holds in
the same transaction as its destructive work. There is no unobserved DB cascade:
the job emits a dry-run count, uses bounded batches and low-cardinality metrics,
and commits the destructive operation plus a receipt atomically or neither.

An erasure request has two authorities: an owner request identifying the exact
resource and an independently authenticated privacy/service administrator
approving it. `POST /api/privacy/erasures` accepts only a bounded resource kind,
resource locator, idempotency key, and allowlisted reason code. Content cannot be
modified by a caller-supplied restore patch as a disguised erase. Immediately
requested erasure need not wait for retention expiry; it still validates scope,
ownership/privacy roles, references, and legal holds.

Successful erasure first writes a non-content tombstone containing target kind,
pseudonymous target lookup, timestamp, reason code, request/approver IDs, and a
receipt hash, then removes/crypto-shreds body/comment/asset/export/cache copies
through the administrative function. Target text, quote, label, response, token,
or raw request is never copied into the tombstone. Future direct access and
normal content authorization return a generic unavailable response; owner-only
history displays “Content erased.” Any restore touching that target fails before
writing with `409 TreeRestoreContentErased`; no empty document is fabricated or
substituted. Actor-PII redaction similarly replaces the authorized payload field
with a tombstone, never a guessed identity.

Every erasure path covers hot replicas, search/index entries, caches and browser
reset, generated exports/staging, support bundles, log/analytics redaction, and
backup expiry. Restoring a backup requires loading the current tombstone ledger
before any content route opens and refuses keys/material whose tombstone covers
them. Ledger retention beyond backup expiry prevents erased content from being
silently revived. Host records remain host-owned; a host erasure notification
contains only a fixed-resolution request, not authority to delete unrelated host
records automatically.

### 3. Storage-enforced transactional activity log

Snapshots and events are described as an **append-only transactional activity
log**, not tamper-evident/non-repudiation audit evidence: v1 has no hash chain or
external anchor. PostgreSQL privileges enforce the boundary rather than merely
writer convention:

- the runtime application DB role has `SELECT` and `INSERT` only on tree
  snapshots/events, tombstones, corrections, and administrative receipts;
  `UPDATE`, `DELETE`, `TRUNCATE`, ownership, and DDL grants are revoked;
- `BEFORE UPDATE OR DELETE` triggers reject writes outside the dedicated
  SECURITY DEFINER retention/redaction procedures, which are callable only by a
  separate retention DB role. The application role cannot set that role or its
  trusted function context;
- retention/redaction can run only with an authenticated service request,
  expected reference/deadline/hold state, and bounded statement input. Each
  destructive batch and receipt commits atomically and emits an alarm on an
  unattended failure;
- ordinary semantic corrections append a corrective record linked to the old
  activity ID. They never edit history silently. Physical redaction required by
  privacy/retention uses only the controlled administrative function and leaves
  a tombstone/receipt instead of an undetectable raw edit. PostgreSQL
  superuser/break-glass access is a separately approved and monitored operational
  event, not an application path;
- restoring from backup also restores the append-only administrative ledger and
  replays current retention checks before reopening access. If explicit
  tamper-evident audit becomes a requirement, externally anchored hash chaining
  needs a separate human decision and implementation design.

Tests connect as the **actual runtime role** and prove direct `UPDATE`, `DELETE`,
and `TRUNCATE` fail on every activity/tombstone table; a trigger context cannot
be forged by application SQL. Retention tests force missing receipt insertion,
excess batch scope, stale reference recheck, legal-hold changes, backup restore,
and DB rollback, and demonstrate that no content disappears or survives without
its matching committed receipt and current tombstone ledger.

## Migration and compatibility

### 1. Registry, storage, and document templates

- Schema-1/2 document manifests retain their current normalized representation;
  only the TypeScript union and consumer branches change. Schema 3 is rejected
  as a nested document-template reference. Ordinary non-tree documents created
  without a template remain ordinary documents.
- Ship and publish standalone `flowdoc/default-tree@1.0.0` and
  `flowdoc/owner-only-migration-tree@1.0.0` before enabling new tree reads or
  writes. Deployment `defaultTreeTemplate` configuration changes only new-tree
  selection. Legacy migration selects equivalent-default or owner-only strictly
  through the effective-principal proof above; it is never automatic default
  substitution.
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
  `tree.instantiated`, `tree.template.applied`, `tree.migration.applied`, and
  `tree.migration.grants.approved` with explicit owner-only review evidence.

### 2. Non-widening legacy migration and grant review

**Chosen:** use the broad default only for a proven-equivalent tree; migrate all
other representable trees to a standalone owner-only migration template pending
explicit grant review. This deliberately revokes non-owner access temporarily
rather than manufacturing a per-tree exception. It preserves the single
standalone-template authority and avoids unbounded per-instance template
governance. The trade-off is temporary loss of availability for restricted
non-owners, accepted instead of any confidentiality widening.

**Rejected alternative:** automatically apply the default to every tree, or
materialize every old ACL as an exact per-node exception. The first silently
reopens restricted content with release notes only; the second creates an
unreviewable long-lived second ACL system. There is no legacy fallback.

Before any write, a migration planner computes an owner-only
`effectivePrincipalDiff` for the default and for the owner-only target. For every
current node ID, it evaluates the old implied legacy resolver through the full
ancestor chain and the proposed exact schema-3 resolver. The finite principal
grid contains `owner`, all four non-owner base roles, and every named role key
appearing in any legacy node ACL. For deployments with actor-specific or other
externally issued grants, the issuer supplies a signed migration manifest of all
currently valid principals/claim assignments and the diff expands those grants
per affected actor. Unknown issuer assignments or incomplete evidence is an
`unrepresentable` blocker rather than a widening estimate. Each cell records
old/new capability sets,
old/new visibility, `gained`, and `lost`. It is old role/principal access, not
withheld content, and is available only to the migration service and tree-owner
reviewer, never to non-owners or logs/metrics. The canonical diff and node set
are hashed into `diffHash` and retained with the migration activity record.

Migration proceeds as follows:

1. **Validate and close.** Authenticate the service migration operation, suspend
   tree/content access as below, and close all tree content rooms on every
   instance. Malformed/unknown legacy ACLs, duplicate content bonds, cross-tree
   or cross-bucket attachments, graph cycles/depth/budget violations, unknown
   content kinds, or incomplete evidence make the tree
   `failed/unrepresentable`. It receives no pin and remains unavailable; no
   default or owner-only map is guessed around the evidence failure.
2. **Compare old and proposed access.** If every node/principal cell is exactly
   equal to `flowdoc/default-tree@1.0.0`, the tree is `equivalent` and may adopt
   that exact default. A restrictive/custom difference is expected and sends
   the tree to `flowdoc/owner-only-migration-tree@1.0.0`. Any remaining
   `gained` capability in the owner-only diff is itself a blocker.
3. **Compile the selected standalone pin.** Preserve all node/content IDs,
   labels, positions, bodies, and document history. Root receives
   `{placementKey: "root", sectionTypeKey: "document"}` and non-roots receive
   `{placementKey: null, sectionTypeKey: "document"}` from the registered
   `legacyMigration` mapping. Both target templates declare compatible mapping,
   root, document type, and baseline structural policy. The owner-only
   template's complete default ACL has exactly the reserved full owner entry
   and no other role; its equivalent baseline allows owner moves/adds/renames.
4. **Record the actual result.** In one row-locked transaction, stop consulting
   old node ACL rows, pin the chosen exact standalone manifest/hash, increment
   `treeVersion`, append `tree.migration.applied` containing only target and
   `diffHash`, and append a schema-2 `source: "migration"` snapshot containing
   actual new provenance and derived policy/ACLs. Commit before global room
   invalidation and reopening. Stable IDs and release notes are not a substitute
   for the non-widening proof.

An owner-only tree stays non-public indefinitely if the owner does nothing.
Grant expansion occurs only through an owner-only **migration grant review**:

- Preview selects an explicit target `{id, version}` (default or custom),
  recomputes the current-versus-target effective-principal diff under the
  current graph, and returns owner-only `gained`/`lost` cells plus a fresh
  `diffHash`. Publication alone never changes the owner-only pin.
- Approval sends `{target, diffHash}` with `If-Match`. Under the row lock the
  server requires a state-changing affirmative approval, recomputes the diff,
  rejects any drift, requires intended role/capability additions to be wholly
  visible in that diff, validates the target graph, and appends
  `tree.migration.grants.approved` and a new snapshot in the same transaction.
- Approval is the only migration ID-changing adoption path. An ordinary template
  upgrade cannot silently move an owner-only migration pin to broader grants.
  Every affected content room is then invalidated across all instances.

The owner-only artifact does not use or replay old snapshot ACLs, so there is no
hidden path that restores initial legacy restrictions later. Unrelated old
history remains owner-readable audit data but cannot be restored into broader
access without a reviewed current-pin diff.

Each tree carries `pending`, `running`, `complete`, `failed`, or
`unrepresentable`. Before cutover marks it pending, the legacy resolver keeps
current behavior. Once pending/running/failed, tree reads,
history/detail/restore, structural mutation, section-content REST, comments,
assets, search, and SSE return `503 TreeMigrationRequired` with
`Retry-After: 30` after authentication/scope checks. Out-of-scope IDs remain
indistinguishable 404s. An unrepresentable tree instead returns
`503 TreeMigrationUnrepresentable` without a retry guarantee and requires an
explicit reviewed repair/migration rerun. Non-owner errors reveal only the
generic migration state, never hidden-node or principal-diff details.

New Hocuspocus authentication fails with the same retryable reason and rooms
closed at cutover start. Internal service-only migration retry/readiness work is
not a public bypass. Ordinary non-tree documents and health endpoints are
unaffected. Rollback/failure never substitutes the built-in, old ACLs, or a
partial descriptor, and retry is idempotent. Only `complete` reopens routes with
the actual selected map.

Adversarial migration tests create a hidden child and nested subtree with
comments, assets, history, exports, and search hits. After owner-only cutover,
every non-owner—including a content-document owner and foreign node-role
holder—gets no tree row/position, content/body, comments/replies,
assets/renditions, document history/restore, search index/snippet/count/skip
reason, SSE detail/cache entry, or Hocuspocus room. Direct requests with known
IDs and replayed events fail the same way. Equivalent migration hashes prove no
principal gains, all broader migrations require a new owner-approved diff, and
unrepresentable fixtures never become readable.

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

## Deployment, observability, and abuse controls

### 1. Dev-auth containment and production credentials

- `AUTH_MODE=dev` is loopback-only by default in both configuration and actual
  deployment binding. Startup rejects `0.0.0.0`, `::`, public hostnames,
  forwarded/proxy-exposed binds, and any non-loopback socket unless the second
  explicit `ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true` override is present. Middleware
  checks the socket peer too; a spoofable forwarding header cannot establish
  loopback. `NODE_ENV=production` refuses dev mode even with that override.
- The production/JWT server does not mount the dev-token route, so
  `/api/dev/token` and its aliases return a generic 404. Dev minting is capped
  at 10 requests/minute/peer and 16 KiB body and uses the same bounded tree and
  node-role parsers as production. Anonymous wildcard minting never listens on
  a public bind by default. Minted bearer values, request bodies, claim sets,
  and raw token headers are excluded from logs and error payloads.
- Production requires validly signed, audience/issuer-validated, accepted-alg,
  unexpired tokens with explicit document and tree scopes. There is no dev
  wildcard fallback on verification failure, missing key, or expired credentials.
- Deployment tests cover public binds, proxy forwarding, JWT-mode dev-route
  probing, body/rate caps, loopback success, unsafe override visibility, expired
  tokens, wrong issuer/audience, and a scan proving no minted token appears in
  application/proxy logs.

### 2. Recipient-projection invalidations and permitted metadata

Non-owner change delivery is version-free. Owner readers of full history may
receive tree versions, `restoredFrom`, actors, and detailed activity because they
already hold the explicit tree-owner grant. A non-owner `GET /tree` omits global
`treeVersion`, source/history versions, upgrade/migration diff IDs, and raw event
sequence numbers; its ETag is a digest of only that recipient's visible
projection. Non-owner `tree.invalidated` is also node-free and version-free.

The SSE hub tracks each recipient's last acknowledged filtered projection. After
a durable event or replay it recomputes that projection before notifying:

- if structure, visibility, policy, descriptors, or capabilities visible to that
  recipient did not change, it emits nothing;
- if they changed, it emits only generic invalidation and the client refetches
  the filtered projection. Detailed owner events never get downgraded into a
  hidden-label/count diff for non-owners;
- replay/resume uses an opaque random subscription cursor mapped server-side to
  durable event state, not the raw global sequence. Authorization is rechecked
  on every replay. Delivery coalesces per recipient/tree for 250 ms and discards
  cache/cursor state after token expiry or grant/migration change.

The residual side channel is deliberate and limited: a recipient can observe an
invalidation within the coalescing window only when its own visible projection
changed, along with ordinary request latency/failure and the need to refresh.
Hidden-only activity produces no invalidation, global version gap,
restored-from, per-node error, count, authorization-pending coverage, or timing
difference based on hidden subtree size. Tests vary hidden subtree sizes and
replay orders, compare recipient byte streams and coarse timings, and verify that
no source IDs, revisions, positions/gaps, detailed errors, or durable hidden
client projections are emitted.

### 3. Central redaction and metric cardinality

One structured logging boundary uses a per-event allowlist: timestamp,
deployment region, bounded route ID, status/class, latency bucket, low-
cardinality error code, and operation result. Recursive deny/redact rules also
strip `Authorization`, cookies, bearer/dev tokens, JWT claims, API keys, signed
URLs, arbitrary URLs/query strings, credentials, host configs/responses,
manifests/policy blobs, section Yjs/text, comments/quotes/replies, search and
replacement strings, target/user labels, actor identities, raw errors/stacks,
support payloads, and full request/response bodies. Request headers, failed
manifests, and DB rows are never serialized wholesale, including nested fields,
arrays, encoded forms, or error causes. Content/ID hashes are not a workaround
for high-cardinality log labels.

Metrics accept only bounded route/status/method/result enums and static
low-cardinality deployment dimensions. Document/tree/node/actor/template/plan/
principal IDs, token fingerprints, tenant IDs, raw errors, host names/refs, and
user-controlled labels are forbidden. External API errors are generic; safe
manifest/policy paths are returned only to an already authorized owner/publisher
and do not echo rejected values. Support bundles pass the same sanitizer and
retention/deletion policy. Redaction tests inject nested secrets, Unicode,
encoded URLs, template and comment text, object prototypes, and raw DB errors,
then inspect application, proxy, analytics, and support output.

### 4. Byte, result, rate, and concurrency bounds

All checks run before materialization/recursive validation/hashing where
possible and use UTF-8 byte length after normalization. Fixed v1 bounds are:

| Input/output | Limit and behavior |
| --- | --- |
| Raw YAML or normalized manifest JSON | 256 KiB each; aliases disabled; YAML depth 64; existing type/placement/depth limits still apply |
| Locales | Existing `en`/`ar` pair only; no arbitrary locale map growth |
| Node/role/placement label | 256 bytes; instructions 4 KiB per locale; no target-derived stored labels |
| Host descriptor/config | 16 KiB JSON, depth 8, opaque ref 64 base64url characters plus trusted validator limits |
| Comment/reply body | Existing 5,000 UTF-16 code units and 20 KiB UTF-8; quote 2,000 units and 8 KiB |
| Search query / replacement / snippet | 512 bytes / 16 KiB / 512 bytes; early stop at 2,000 matches and 1 MiB result projection |
| Aggregate inserted/replacement text per Replace All or mutation | 64 KiB total UTF-8 bytes after normalization across all targeted sections; chunking, match counts, or separate replacements do not reset the per-operation budget. |
| Encoded Yjs update per section | 256 KiB binary update bytes per section/message, measured on the actual received update before decode/apply, not an estimate inferred from text or JSON size. |
| Resulting live content document after merge | 16 MiB encoded state bytes using the same encoding used by revision persistence; measure the post-merge result, not the incoming request body or compressed transfer size. |
| External error body / owner-policy detail | 256 bytes generic error / 4 KiB authorized path detail, without rejected values |
| JSON API response | 4 MiB via streaming precheck; no full projection built before the result cap |
| Single asset/rendition | 10 MiB each with fixed validated media type and existing asset parsing limits |
| FlowDoc export / support bundle | 64 MiB / 16 MiB with explicit over-limit failure, never a silent partial dump |

The three collaboration limits have distinct mandatory enforcement stages:

1. **Client preflight before staging.** Before Replace All or a mutation is
   staged, the client computes normalized UTF-8 aggregate inserted/replacement
   text across all targets and the expected encoded update sizes. It does not
   stage, schedule, poll additional targets, or emit an update when the total
   exceeds 64 KiB or 256 KiB per section. This is UX and early-abort only, never
   an authorization or measurement authority. Hidden/disposed targets do no work.
2. **Independent server admission before expensive work.** The central
   authorizer, attachment/generation checks, and byte guards run before Yjs
   decoding, Lexical projection, history work, fan-out, or revision persistence.
   The server measures the received 256 KiB update and the full 64 KiB aggregate
   itself, rejecting `413 YjsUpdateTooLarge` or `413 ReplacePayloadTooLarge`.
   A hostile client can send no alternate `estimatedBytes` claim to bypass them.
   Early admission does not allow compressed/base64 overhead multiplication and
   must use an already bounded connection/request envelope before buffer
   allocation.
3. **Post-merge resulting-state validation.** Under the existing document
   revision/room serialization lock, the server stages the update on an isolated
   candidate derived from the current committed document revision, merges it,
   and measures the resulting encoded live state using revision-persistence
   encoding. If it exceeds 16 MiB, return `409 DocumentSizeLimitExceeded` before
   publish/broadcast/history/index/cache/revision writes. The shared live Yjs
   document, its prior valid revision, and other actors' subsequent valid work
   are not mutated. Debounced/remote-origin store paths repeat this check so a
   late merge cannot bypass it. Below the limit, commit once and continue normal
   authorization and revision behavior. Over-limit Replace All mutates no earlier
   target because its aggregate is rejected before staging; rejection of an
   individual post-merge overflow corrupts no target document.

The generic 4 MiB JSON/response limit, 60 writes/minute rate limit,
FlowDoc import/export ceilings, and HTTP body envelopes address different attack
surfaces. None substitutes for the 64 KiB aggregate, 256 KiB encoded-update, or
16 MiB post-merge content-state check, and no lower-level library default is
asserted without these release tests.

Comment threads paginate at 50 per page and replies at 100 per page; there is no
unbounded “all comments plus all replies” route. Query pages and response byte
caps apply simultaneously. Search scans at most 2 MiB of currently visible text
per section operation, early-stops at 2,000 matches, chunks/cancels stale work,
and enforces a two-second browser/server work budget. Replacement and Markdown
admission enforce payload caps again, and every target rechecks current
registration, attachment, tree/content generation, root editability, expected
text, and current central authorization. Hidden/disposed targets do no late work.

A tree scheduler coalesces invalidations and staggers initial fan-out with
0–500 ms jitter, pauses hidden tabs, avoids overlapping polls, permits at most
one poll per visible section and eight in-flight requests per tree/tab. It does
not poll hidden nodes or include them in counts. Collaborative/expensive writes
are limited to 60/minute per principal/document, comments to 30/minute, search to
60/minute, Replace All to 5/minute, and dev minting to 10/minute; these limits
are shared through the existing cross-instance rate-limit state, not solely per
IP. Limit keys are short-lived and never metric labels. Load tests use a
128-section tree, many tabs/instances, maximum-host fixtures, 100+ page threads,
repeated-character queries, huge replacements, cancellation, lost requests, and
malicious large documents. Over-limit work fails with a bounded generic result;
hidden work cannot change the counts.

### 5. Supply-chain release gate for tree blueprints and section features

This work and the related tree-section feature work add **no new runtime
dependency**. Search, sanitization, schema validation, JWT parsing, YAML, host
rendering, and collaboration use the existing repository stack; adding one as a
convenience is prohibited without a new security review. Any intentional direct
or transitive package update requires that review and a lockfile-only diff
explaining it.

CI installs reproducibly from the committed `package-lock.json` with `npm ci`
(not `npm install`), uses the repository's supported pinned runtime/toolchain
versions, verifies the lockfile diff, and publishes dependency vulnerability and
license results. Violations of the repository security/license policy are
release-blocking. No lockfile/package manifest change is expected or authorized
by this design. These checks are acceptance gates for both design workstreams,
in addition to the central authorizer and adversarial security tests below.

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
- Strict `treeGrants`/nested `nodeRoles` parsing at every limit/type/duplicate/
  control-character boundary, prototype-safety, fail-closed issuer/audience/exp
  verification, and exact tree-ID/bucket/prefix `toTreeClaims` selection. Nested
  and legacy-top-level `owner` assignments invalidate the whole token; a base
  viewer plus nested `owner` never becomes full owner or gains `manage_tree`.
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
- migration fixtures prove that exact effective-principal equivalence alone
  permits the default; custom/restricted root, child, and subtree ACLs always
  choose owner-only with zero gained capabilities, preserve IDs/content, and
  produce a deterministic old/new diff/hash plus one migration event/snapshot;
- unrepresentable ACL/graph/content fixtures stay unavailable without a pin,
  default substitution, partial descriptor, implicit old/new ACL fallback, or
  late readable window; failed and retrying operations are atomic/idempotent;
- broader adoption accepts only owner-approved target plus fresh `diffHash` and
  `If-Match`; stale/changed diffs, blind config changes, ordinary upgrades, and
  service/publication actions cannot expand owner-only grants;
- adversarial owner-only migration keeps restricted children/subtrees wholly
  unreadable to non-owners through filtered tree, direct metadata/content REST,
  comments/replies, assets/renditions, requirements/reviews/workflow, history,
  import/export/staging, snippets/counts/search, replayed SSE/cache, and
  Hocuspocus on a second instance, including content-owner and foreign-role
  holders with known IDs;
- pending/running/failed returns are authenticated
  `503 TreeMigrationRequired` with `Retry-After: 30`; unrepresentable returns
  `503 TreeMigrationUnrepresentable`, out-of-scope calls stay 404, Hocuspocus
  rejects until completion, and no broad fallback path opens.

### Content authorization tests

- Full role/capability matrix across selected template-default/type/placement
  maps, omitted-role denial, named node roles of the matching tree, visible and
  hidden ancestors, direct document URLs, block/thread helpers, FlowDoc transfer,
  and host sections. Content-owner/tree-viewer receives no tree-management or
  broader section rights; content-owner beneath a hidden parent remains denied.
- Content editor plus foreign `nodeRoles`, duplicate mismatched tree grants,
  N-section tokens with missing owning-tree entries, cross-tree/bucket/prefix
  IDs, wrong issuer/audience/algorithm/expiry, and scope-versus-document grant
  mismatches all deny without owner fallback or resource-probing detail.
- Hocuspocus rejects no-read nodes, forces read-only without tree `edit`, and
  reauthenticates after expiry, detachment, reparent, restore, migration, or
  template apply. Database/policy/grant failures fail closed and never skip the
  central authorizer.
- Migrated direct content routes intersect the actual equivalent/owner-only
  current migration mapping, never pre-migration or foreign document ACLs.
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

### Generic document relocation and node-role hardening tests

- Two instances have attached rooms open, including related content-document
  IDs not equal to the container ID. A whole-bucket/document `owner` plus tree
  `viewer` receives `403 TreeForbidden` on every ID and by-key move alias; a
  source-scoped tree owner attempting to move the container outside its signed
  bucket/prefix instead reaches the product rule and receives
  `409 TreeContainerMoveNotSupported`. Neither attempt copies rows, changes a
  key, appends an event/version, or relocates/closes a room.
- Direct section-content relocation, retained-content relocation, and moves into
  `.flowdoc-tree/` are rejected after central authorization/namespace checks with
  their specified codes. Content `owner` plus tree viewer never satisfies the
  owner/manage action. Removing the generic wrapper from any alias causes
  readiness to fail `TreeAuthorizerCoverageIncomplete`.
- After an attempted destination move, destination-scoped lookup/reconnect has
  no matching tree grant and denies instead of opening a room; a permitted
  original-location reader keeps only the still-valid original grant. Stale
  destination reads cannot infer that an internal document exists. A late
  debounced store is accepted only if its original attachment and admitted
  `treeVersion` are still valid and independently authorized. Follow the rejected
  move with a real reparent/template change: queued writes from the old epoch on
  either instance are rejected and their rooms close, proving no subsequent
  namespace state can legitimize them.
- Collection listings never include attached or retained internal content;
  collection/by-key and reserved-namespace lookup returns 404 for those records,
  with no destination bucket/key or hidden-node count leak. Tree containers are
  included only after the selected tree grant permits root read. Ordinary
  documents cannot enter the reserved namespace through create, collection,
  move, or key aliases.
- Verification rejects a base viewer token with nested `nodeRoles` containing
  `owner`, including a legacy top-level assignment, and never synthesizes a full
  owner or `manage_tree`. `treeGrants[].role = "owner"` remains the only signed
  entry point to that reserved guard. Dev minting follows the same rejection.

### Shared security release-gate tests

These tests are shared release gates for the tree blueprint/history and section
comment/anchor/search work, not optional post-rollout hardening:

1. **One authorizer, no IDOR.** The actual router/hook coverage inventory is
   complete and startup refuses one intentionally unwrapped route from every
   category. Previously visible IDs and IDs leaked by comments, opaque-ref test
   doubles, safe/unsafe errors, document/tree history, exports/staging,
   revisions, cache keys, and browser/storage artifacts all fail direct REST,
   Yjs, snippet/count, rendition, import/export, debug, and cache lookups after
   revocation. Hidden nodes create no rows, position gaps, skip reasons,
   cached projections, host calls, or detailed differential errors.
2. **Resource-bound credentials.** Expiring audience/issuer-validated document
   tokens cannot create tree authority. Content owner/tree viewer, content
   owner/hidden parent, content editor/foreign node roles, N-section reuse with
   one omitted tree grant, duplicate grant conflicts, cross-tree IDs, and
   foreign bucket/prefix IDs deny without expensive fallback calls. Wrong
   signing algorithm and tokens above 15 minutes fail too.
3. **Live expiry/revocation across instances.** Two real collaboration instances
   start rooms on both sides, then reparent under hidden ancestry, restore a
   removal, subtree-detach, change content bonds/template ACLs, and apply
   owner-only/migration review. Every successful mutation closes all rooms on
   both. Expiry-tampered client clocks do not delay server closure. Deliberately
   dropped Redis messages recover by reconciliation within 30 seconds, close
   affected rooms before reopening, never leave a permanently stale writer, and
   reject late pre-revocation updates at the persistence-generation check.
4. **Route coverage is a prerequisite, not a client promise.** Tree/history/
   comments/search flags are tested both before and after enabling the central
   gate. Before coverage, those surfaces are disabled/readiness fails. After
   coverage, replacing the UX role fallback cannot change a single allow/deny
   answer and direct requests remain independently checked.
5. **Host separation and injection safety.** Host-issued refs are random opaque
   bounded values without serialized tree/node paths or target labels. Refs
   such as `javascript:`, `data:`, URL-shaped strings, redirectors, IP literals,
   DNS names, internal metadata URLs, and crafted credentials never resolve.
   Every backend call uses a fixed allowlisted host/origin plus host and tree
   authorization. Labels/comments/manifests containing markup render only text,
   caches purge on generation/grant changes, and hidden nodes emit zero backend
   calls. A stored target label from a malicious fixture never becomes fallback
   content.
6. **Lifecycle/privacy.** Retention clocks skip live references and legal holds;
   reference rechecks cover snapshots, comments/assets, anchors, indexes,
   staging/support, and backups. Owner request plus independent privacy approval
   writes a tombstone/receipt, erases every current copy, denies direct/room
   access, and makes restore fail `TreeRestoreContentErased`. Expired backups
   and key destruction are verified; restoring older backups cannot revive an
   erased body once its current tombstone ledger loads.
7. **Activity-log boundary.** As the runtime DB role, direct snapshot/event
   update/delete/truncate fails and administrative context cannot be forged.
   Controlled jobs perform only bounded due work; missing receipt, rollback,
   changed legal hold, or late active-reference state changes nothing without a
   receipt. Normal corrections append; privacy redaction uses only the
   controlled path and leaves a tombstone. No design/test labels the result
   hash-chained or tamper-evident.
8. **Dev containment and observability.** Insecure dev auth on public/proxy
   binds refuses startup absent an explicit unsafe override; JWT-mode dev
   routes return 404, dev minting/body limits hold, and no logs contain
   credentials/content/host payloads/high-cardinality IDs. Generic errors,
   recursive redaction, support bundles, and metrics-label fuzzers verify the
   centralized allowlist. Manifest/label/comment/query/response byte boundaries
   fail before unbounded allocation/hash/materialization.
9. **Abuse limits under maximum load.** At 128 nodes with many tabs/instances,
   polling is coalesced/staggered/paused with ≤8 in flight and hidden nodes
   contribute zero requests. Comments paginate at 50/100, scans early-stop,
   oversized replacements and payloads reject at admission, stale/cancelled
   jobs do no late writes, and per-principal/document rates hold across
   instances, not just per IP.
    **Collaboration payload proof.** A hostile raw client bypassing browser
    estimates and legitimate-size claims is rejected before expensive decode/
    staging; an encoded update over 256 KiB returns `413 YjsUpdateTooLarge`;
    aggregate replacements over 64 KiB return `413 ReplacePayloadTooLarge`,
    including chunks that fit smaller limits individually. A near-limit document
    crossed to 16 MiB + 1 byte after merging several under-limit updates returns
    `409 DocumentSizeLimitExceeded` and remains byte-for-byte at its prior valid
    revision with no partial live mutation, broadcast, history, cache/index
    update, or late debounced store. Valid under-limit updates, including exact
    64 KiB/256 KiB boundaries and a post-merge result exactly 16 MiB, commit once
    and remain readable/merged without false rejection. These prove that JSON
    response, write-rate, and FlowDoc import limits cannot substitute for wire
    and post-merge checks.
10. **Reproducible supply chain.** CI performs a clean `npm ci` using the
    committed lockfile and pinned toolchain, verifies no unexpected package or
    transitive lockfile changes, and reports vulnerability/license results.
    A deliberate new dependency or unpinned/unreviewed update is rejected;

Both design workstreams are disabled rather than released when a required
central authorization, credential, revocation, lifecycle, or supply-chain gate
fails. Browser teardown and client filtering are exercised only as defense in
depth after all server assertions pass.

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
   omission denies, unknown roles/capabilities fail publication, no manual
   authority exists, and schema-3 never enters legacy implication expansion.
6. Structural authoring is owner-only through `manage_tree`; templates cannot
   grant it to another role, and a content-document owner role never activates
   the reserved tree-owner bypass.
7. Add and nested content creation are atomic, owner-owned, audited, and never
   partially persisted; structural removal alone never deletes content or host
   data, while reviewed retention/erasure follows the finite lifecycle policy.
8. The outline uses server effective policy/actions, disabled states,
   version-free non-owner invalidations, and no client-derived authority.
9. Template publication changes no existing tree. Explicit apply previews
   policy/ACL diffs, validates all current nodes, and revokes/refreshes live
   access safely.
10. Every content path—including metadata, direct Yjs, comments/assets,
    requirements/reviews/workflow, Markdown/translations/history,
    import/export/staging, search/debug/cache paths, and Hocuspocus—passes the
    central authorizer using independent document and exact tree grants.
    Deployment readiness rejects missing route coverage before confidential UI.
11. History is a transactional activity log within finite retention. Restore
    keeps the current pin, restores structure/labels only, derives current
    template ACLs, never replays ACLs/policy/content, and cannot revive erased
    content or a historical grant.
12. Migration is non-widening by construction: proven-equivalent trees alone
    use the default, restricted trees become owner-only pending explicit fresh-
    diff owner approval, and unrepresentable trees stay unavailable. Restricted
    subtrees remain inaccessible over every REST, history/search/export/cache,
    SSE, and Hocuspocus channel after cutover.
13. Sockets close at verified token expiry and all tree content rooms close on
    every mutation across all instances, including reparent/restore/migration.
    Dropped notifications recover through durable reconciliation and cannot
    leave stale access indefinitely.
14. User content contains only host-issued random opaque non-URL refs and no
    target-derived persisted labels. Fixed host handlers/origins enforce host
    authorization; untrusted text renders as text and never as raw markup.
15. Finite retention, legal holds, reference-aware erasure, tombstones,
    backup-revival prevention, and the independent privacy approval path cover
    all retained classes. Runtime DB roles cannot rewrite activity rows; only
    audited administrative functions perform retention/redaction.
16. Dev auth is loopback-contained, JWT mode has no dev-token surface, logs and
    metrics obey allowlists/cardinality limits, and every protocol/input/result
    has byte/rate/concurrency bounds. Hidden data cannot leak through counts,
    reason tokens, logs, metrics, or non-owner version gaps.
17. No new runtime dependency is added by either tree blueprints or section
    features. CI uses the committed lockfile through `npm ci`, a pinned
    toolchain, and vulnerability/license checks; any transitive update requires
    separate security review and an intentional lockfile-only change.
18. Generic document relocation is covered at every ID/collection/by-key/reserved
    alias and is forbidden for tree containers and attached/retained content in
    v1. Container attempts require independent tree-owner `manage_tree`, content
    attempts use central authorization, attempts emit no move event/key/room
    change, listings exclude internal content, and any future relocation needs
    the specified separately reviewed generation/invalidation design.
19. Every `nodeRoles` parser rejects reserved `owner`; assignments cannot produce
    full owner or `manage_tree`. Only an explicit signed tree-grant base owner
    role activates the lockout guard, and migration ID changes happen only via
    the non-widening migration/fresh-diff owner grant-review path.
20. `AccessClaims.treeGrants` is the sole canonical signed-grant schema for tree
    and section credentials, using optional `nodeId`/`documentId` bindings in
    the same array. One parser enforces exact matching, mutually exclusive
    scope forms, attachment-conflict and duplicate/bin-size rejection, exact
    section selection, and non-owner scoped roles; N-section providers and all
    negative tests use that same contract.
21. Live collaboration admission enforces 64 KiB aggregate inserted/replacement
    text, 256 KiB encoded Yjs updates per section, and 16 MiB resulting live
    documents after merge. Client preflight is defense in depth; independent
    pre-decode server admission and post-merge persistence guards are mandatory.
    Hostile-size/oversize/under-limit/result-integrity tests prove that JSON,
    rate, and FlowDoc import limits are not substitutes.

## Risks

- **Pinned manifest on read/admission.** Small manifests and bounded trees keep
  resolution cheap; registry pins need reliable indexed loading. Never trade
  correctness for latest-version or snapshot fallback.
- **Token size.** Eight tree grants with bounded nested node roles and 64 KiB
  total claims can still stress headers. Issuers should minimize grants and token
  lifetimes; a later grant-reference protocol is a new security design, never a
  silent unbounded fallback.
- **Upgrade policy drift.** Existing types and final graph constraints can make
  upgrades/restores conflict. Detailed owner-only plans and atomic rejection
  are preferable to silent grandfathering or default substitution.
- **Revocation uncertainty.** Redis loss or cursor failure closes rooms and
  pauses admission rather than failing open. The 30-second reconciliation sweep
  bounds missed-notification staleness; operators must monitor lag and current
  cursor repair, not rely on clients.
- **Retained-copy privacy.** Detached content remains for its deadline even after
  direct access stops. Reference-aware expiry, legal-hold review, independent
  erasure approval, backup expiry, tombstone-led restore checks, and recovery
  rehearsals are required operational safeguards, not optional cleanup.
- **Internal document addressing.** Reserved keys and listing exclusions must be
  consistent across bucket APIs so internal section documents neither collide
  with user keys nor become a direct authorization bypass.
- **Migration availability.** Non-widening migration deliberately denies
  restricted non-owners until a fresh owner grant review. Diff approval UX,
  administrative migration retries, and explicit communication of this
  availability trade-off are required; broader default substitution is not an
  acceptable mitigation.
- **Activity-log trust.** v1 is not tamper-evident. Runtime DB privilege denial,
  audited administrative retention, and backup/tombstone recovery reduce
  mutation/revival risk but do not provide non-repudiation.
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
2. **Is externally anchored tamper-evident audit a product/compliance
   requirement?** Default v1 answer: no; the design explicitly provides a
   transactional activity log. Requiring non-repudiation needs a separate human
   decision for hash chaining, external anchoring, key custody, and retention.
3. **What are the exact config schemas and backend mappings for initial host
   types?** Each deployment supplies narrow validators/renderers; no generic
   URL-driven component or invented host fields.
4. **Must future tree-level readiness include host completion, and how is it
   attested?** Not in this phase; require a later signed/versioned host evidence
   design rather than storing live host state in tree history.
5. **What freshness do hosts need for external data changes?** Default to
   host-owned polling/subscriptions with disposal on unmount; tree SSE remains
   composition-only.
6. **When should repeated section types become a shared library?** Keep them
   template-local until namespacing/review/deprecation governance exists, then
   copy immutable definitions into standalone versions rather than resolving a
   shared latest definition at runtime.
