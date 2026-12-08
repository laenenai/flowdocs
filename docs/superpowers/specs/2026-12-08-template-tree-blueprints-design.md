# Template-defined tree blueprints with host-rendered sections

**Status:** draft for review
**Date:** 2026-12-08
**Related:** [`2026-12-07-document-tree-architecture-design.md`](2026-12-07-document-tree-architecture-design.md), [`2026-12-08-tree-history-time-travel-design.md`](2026-12-08-tree-history-time-travel-design.md), [`2026-12-04-host-anchors-images-annotations-design.md`](2026-12-04-host-anchors-images-annotations-design.md)
**Decision in one line:** schema-3 templates with `kind: "tree"` compile recursive,
template-local section definitions into the existing flat, versioned node model;
a node points either to a FlowDoc content document or to an opaque host-section
descriptor, and FlowDoc section access never grants access to host data.

## Intent

A template should be able to describe a complete work artifact: its narrative
sections, its required and optional structure, and host-owned surfaces such as
tasks, inbox, insights, and events. Instantiating the template must produce an
ordinary FlowDoc tree with stable node IDs, ordinary document sections where
requested, exact structure history, and server-enforced visibility.

The tree is the composition boundary. FlowDoc owns the hierarchy, node labels,
content-document pointers, section ACLs, template provenance, history, and
restore. A host owns its component's renderer, records, and record-level
authorization. The two permission systems meet at a visible section, but neither
can silently expand the other.

This supersedes the earlier schema-3 sketch in the tree architecture document
that put recursively nested `sections` and blocks in the same manifest. A tree
blueprint is a distinct template kind; existing schema-1 and schema-2 document
templates retain their current meaning.

## Current state and constraints

- `TemplateManifest` currently supports schemas 1 and 2. Published registry rows
  are immutable by `(template_id, version)`, carry a manifest hash, and documents
  pin their creating template ID and version.
- A tree is a content-free container with one real root. Every current
  `document_nodes` row has `parentId`, integer `position`, `kind: "section"`, a
  label, a `contentDocumentId`, and a materialized node ACL.
- The filtered tree projection is the security boundary. Parent access bounds
  child access, hidden subtrees are omitted, and visible positions are
  reindexed. The owner bypass exists so the owner can administer every node.
- Tree moves use `If-Match: "tree-N"`. Every mutation appends one durable event
  and one immutable full-tree snapshot in the same transaction.
- History, version detail, and restore are owner-only. Restore preserves current
  ACLs on surviving nodes, gives re-added nodes a non-owner-empty ACL, and never
  restores section content.
- The web tree page assumes every visible node has a content document and mounts
  a collaborative editor. Host sections therefore need an explicit content
  discriminator, not a fake content document.
- Existing host anchors already establish the relevant integration boundary:
  opaque configuration is untrusted, the host renderer uses the host's own
  session, the editor does not fetch host records, and failures use an error
  boundary and a label-only fallback. Host sections reuse that posture, but are
  tree nodes rather than Yjs content nodes.

## Goals

- Define a whole tree, including nesting, order, optional placements, document
  sections, and host sections, in one immutable published template version.
- Compile that definition into ordinary flat tree nodes at instantiation.
- Keep template identity, placement provenance, content descriptors, and ACLs
  exact in history.
- Make all later template adoption and structural changes explicit, audited
  tree mutations.
- Preserve section confidentiality in tree reads, content routes, events,
  history, exports, and errors.
- Give hosts a small registration and rendering contract that cannot turn a
  FlowDoc section grant into host data access.
- Keep existing trees, existing document templates, and Phase 1a history and
  restore behavior readable and valid.

## Non-goals

- **Host data storage.** FlowDoc does not persist tasks, messages, insights,
  events, host completion state, or snapshots of host query results.
- **Host UI rendering.** FlowDoc supplies the section frame and registry seam;
  the host supplies the component and its data loading.
- **A general section marketplace.** Host types and document section types are
  deployment- or template-defined allowlists, not third-party packages
  discovered or installed from a manifest.
- A versioned shared section-type library in this phase. Template-local types
  are sufficient now; a later promotion path is noted below.
- Real-time transport for host records over FlowDoc's tree SSE stream.
- Tree-wide acceptance, host completion aggregation, or a cross-system atomic
  transaction.
- Recursive tree-in-tree document instantiation. A document content descriptor
  may reference only a schema-1 or schema-2 document template.
- Replacing per-document content history with tree history.

## Anti-goals

- Re-rendering a live tree from the newest published template on every read.
- Treating `kind: "tree"` as a schema-2 document with a different block layout.
- Creating a fake Yjs document for a host section merely to satisfy the current
  editor loop.
- Putting host API responses, access tokens, signed URLs, or secrets in
  `hostConfig`, tree events, or snapshots.
- Returning a restricted placeholder for a node hidden by the section ACL.
- Assuming that FlowDoc `owner`, section `edit`, or host-supplied client hints
  prove host record ownership or write access.
- Replaying historical ACLs or changing host permissions during restore.

## Approaches considered

### A. Extend document templates with recursive sections

Reuse schema 2, allow sections to contain sections, and give special block types
to tasks, inbox, insights, and events.

- **Pros:** one manifest family and one instantiation pipeline.
- **Cons:** conflates blocks inside one Yjs document with ACL-bound tree nodes;
  weakens the separation between document workflow and tree control; makes host
  components look like content blocks; complicates schema-2 compatibility.
- **Verdict:** rejected. A distinct `schema: 3, kind: "tree"` keeps document and
  tree lifecycle rules explicit.

### B. Keep a live template projection

Store only the template reference and derive the current node hierarchy on every
read.

- **Pros:** template updates immediately reach every instance; little instance
  metadata.
- **Cons:** publishing a template silently mutates every tree; stable node
  identity and exact history become difficult; structure edits cannot be
  reconciled safely; restore would re-render rather than reproduce a version.
- **Verdict:** rejected. Compile once, then mutate explicitly.

### C. Compile a pinned blueprint into flat nodes (chosen)

Validate and publish a tree manifest, allocate stable node and content-document
IDs at instantiation, materialize ACLs and content descriptors, and record the
result as tree version 1. Later changes are tree commands.

- **Pros:** preserves the current tree, filtering, event, snapshot, and restore
  model; IDs remain stable; history is exact; runtime reads do not depend on
  template re-evaluation.
- **Cons:** instances can drift from newer templates and need an explicit
  upgrade operation; compilation is a larger creation transaction.
- **Verdict:** chosen. Predictable history and authorization outweigh automatic
  propagation.

## Domain model

### 1. Tree manifest identity and shape

Schemas 1 and 2 remain document manifests and do not gain a `kind` field.
Schema 3 requires `kind: "tree"`; schema 3 without that kind, or `kind: "tree"`
on schema 1 or 2, is invalid. The registry's existing immutable version,
SemVer, scope, status, and manifest-hash rules apply unchanged.

A conceptual manifest is:

```yaml
schema: 3
kind: tree
id: acme/project-brief
version: "1.0.0"
defaultLocale: en
label: {en: Project brief}
sectionTypes:
  narrative:
    label: {en: Narrative}
    contentKind: document
  work:
    label: {en: Work}
    contentKind: host
    hostTypes: [tasks, inbox, insights, events]
acl:
  viewer:
    label: {en: Reader}
    sections:
      brief: [read]
      overview: [read]
      tasks: [read]
  contributor:
    label: {en: Contributor}
    sections:
      brief: [read, comment, edit]
      overview: [read, comment, edit]
      tasks: [read, edit]
tree:
  root:
    key: brief
    type: narrative
    label: {en: Project brief}
    presence: required
    content: {kind: document}
    children:
      - key: overview
        type: narrative
        presence: required
        content:
          kind: document
          template: {id: acme/narrative, version: "2.1.0"}
      - key: tasks
        type: work
        label: {en: Tasks}
        presence: optional
        initial: omitted
        content:
          kind: host
          hostType: tasks
          hostConfig: {view: project}
```

`tree.root` is one placement, not a list. `children` is ordered; compilation
uses array order as sibling position. Placement keys are unique across the
whole manifest, not merely among siblings, so ACL entries, upgrade diffs, and
provenance never need path-dependent identity.

### 2. Template-local section types

`sectionTypes` is a record keyed by a slug. A section type supplies:

- a default localized label and optional localized instructions;
- `contentKind: "document" | "host"`, which must match every placement using
  the type;
- for host types, an optional `hostTypes` allowlist within that section type.

A placement may override the label and instructions. It must still declare its
own content descriptor. The section type classifies and constrains a placement;
it is not a second place from which content can be inherited implicitly.

Types are local to this manifest version. The compiler copies the type key and
resolved placement metadata onto the node; runtime behavior does not consult a
global type registry for document sections.

### 3. Placements and structural policy

Each placement declares:

| Field | Meaning |
| --- | --- |
| `key` | Stable, template-local identity used by provenance and upgrades. |
| `type` | Key in this manifest's `sectionTypes`. |
| `label` / `instructions` | Optional overrides; labels resolve at instantiation using the existing locale fallback. |
| `presence` | `required` or `optional`; structural presence only, defined below. |
| `initial` | Required on optional placements: `included` or `omitted`. Forbidden on required placements. |
| `movable` | Optional boolean, default `false`; whether an owner may move the node after instantiation. |
| `renamable` | Optional boolean, default `false`; whether an owner may rename the node after instantiation. |
| `content` | The document or host content descriptor. |
| `children` | Ordered child placements; omitted means no children. |

The root is required, is initially included, and cannot be movable, renamable,
or detachable in v1. Making these defaults restrictive prevents a template from
accidentally becoming an unstructured folder. Ordinary owner commands may move
or rename only placements that opt in; a template upgrade is itself an explicit
owner command and may change these constraints for subsequent edits.

A required placement cannot descend from an optional placement. Otherwise
omitting or detaching the optional ancestor would also remove something the
manifest calls required. Publish validation rejects that ambiguity rather than
inventing “required only while its parent exists” semantics.

The blueprint is closed in v1: owners cannot add arbitrary nodes that have no
placement in the pinned manifest. They can include an omitted optional placement
or detach an optional subtree. A later freeform-tree feature can define a
separate provenance state; it should not be smuggled into template provenance.

### 4. Content descriptors

A document placement declares:

```json
{
  "kind": "document",
  "template": {"id": "acme/narrative", "version": "2.1.0"}
}
```

`template` is optional. Without it, instantiation creates an empty ordinary
FlowDoc document. With it, the referenced template must be a visible published
schema-1 or schema-2 document template; instantiation uses the existing document
seeding and pins that template on the content document.

A host placement declares:

```json
{
  "kind": "host",
  "hostType": "tasks",
  "hostConfig": {"view": "project"}
}
```

`hostType` names a trusted registered integration. `hostConfig` is bounded JSON
whose schema is defined by that integration. It is opaque to FlowDoc after
validation. It may contain non-secret routing inputs such as a view name or
opaque reference; it must never contain credentials, signed URLs, host response
payloads, or arbitrary fetch URLs.

The content bond of a live node is stable. Its content kind and, for document
nodes, `contentDocumentId` never change in place. Switching document to host,
host to document, or one `hostType` to another requires a new placement/node in
an explicit upgrade plan. Changing only host `hostConfig` is allowed in an
explicit plan and does not migrate any host record. Changing the nested
document-template reference does not reseed an existing content document; the
upgrade uses a new placement/node for that change.

### 5. Compiled node shape

The existing structural fields stay authoritative: `id`, `parentId`,
`position`, `kind: "section"`, `label`, `contentDocumentId`, and `acl`. The
compiled model adds provenance, policy, and the content descriptor.

A document node conceptually contains:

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
    "template": {"id": "acme/narrative", "version": "2.1.0"}
  },
  "placementKey": "overview",
  "sectionTypeKey": "narrative",
  "presence": "required",
  "movable": false,
  "renamable": false,
  "acl": {"viewer": ["read"], "contributor": ["read", "comment", "edit"]}
}
```

A host node has the same tree identity and ACL shape, but:

```json
{
  "contentDocumentId": null,
  "content": {
    "kind": "host",
    "hostType": "tasks",
    "hostConfig": {"view": "project"}
  },
  "placementKey": "tasks",
  "sectionTypeKey": "work",
  "presence": "optional"
}
```

`kind: "section"` describes the structural role in both cases; `content.kind`
selects the section body. This avoids overloading node kind with rendering and
keeps tree traversal uniform. At rest, `contentDocumentId` is nullable only for
host content. Document nodes retain the existing unique content-document
ownership rule.

Compilation allocates random, collision-checked IDs; it does not derive node or
document IDs from placement keys. Placement keys are provenance, not addresses.
The owner-facing creation result includes a placement-key-to-node-ID map so the
host can issue node-scoped grants. Non-owner tree responses include provenance
only when the node itself is visible.

### 6. Document and host sections at rest and in the API

| Concern | Document section | Host section |
| --- | --- | --- |
| Body source | Ordinary FlowDoc Yjs document | Host application |
| `contentDocumentId` | Stable document ID | `null` |
| Body transport | Existing Hocuspocus/REST content path | Host renderer's own authorized calls |
| Content history | Existing `document_versions` | Host-owned; outside FlowDoc |
| Tree snapshot stores | Pointer and nested template provenance | `hostType` and validated `hostConfig` |
| Web body | `CollaborativeEditor` | Registered host component inside a section frame |
| Delete/detach | Node detaches; content document survives | Node detaches; FlowDoc performs no host action |
| Restore | Reattaches the same document ID | Restores descriptor only; never calls the host |

Visible API nodes add effective section capabilities so the web client no
longer infers editability solely from the container's base role. These are
hints; the server remains authoritative. Hidden-node ACLs, provenance,
`hostConfig`, and descriptors are omitted with the hidden node.

## Template lifecycle

### 1. Authoring and publish validation

Tree templates use the existing YAML/JSON authoring path, portable-YAML rules,
SemVer versions, bucket/deployment scopes, and service/ops publish path. The
read-only template HTTP registry remains read-only.

Publish validation adds:

- exact schema/kind compatibility and rejection of unknown fields;
- one real root, unique placement and section-type keys, valid type references,
  bounded labels/configuration, and the existing maximum tree depth;
- a node/section-type budget compatible with small trees and bounded tokens;
- content-descriptor validity and host type/config allowlist checks;
- document-template references that cannot create a document-tree cycle;
- required/optional ancestry and root policy;
- ACL capability implication and parent reachability;
- no template grant for owner-only `manage_tree`.

An optional placement omitted by an ancestor's `initial: omitted` is also
omitted initially. An explicit instantiation include-list cannot name it unless
its ancestors are included.

Publish sees only deployment-trusted host validators; it never executes a
renderer or calls a host backend. A template version, once published, is
immutable. Publishing a newer version has no effect on existing trees.
Deprecation removes a version from new-instance selection but must not make a
version unavailable to an existing pin or restore. Pinned internal loads resolve
the exact ID, version, and manifest hash rather than the public “latest
published” query.

### 2. Instantiation

The existing bucket document-create route recognizes the template kind and
selects tree compilation instead of `buildTemplateState` for the container.
The request may name which initially included optional placements to keep; any
required placement or required ancestor cannot be omitted. `initial: included`
is the default selection, and `initial: omitted` requires an explicit include.

Conceptually, one server transaction:

1. Resolves the published tree template and every referenced document template
   within the caller's bucket scope.
2. Revalidates host types and configs against the current trusted registry.
3. Creates the tree container and one content document for every included
   document placement, seeding each from its optional nested document template.
4. Writes flat root-first nodes with resolved labels, contiguous sibling
   positions, stable IDs, descriptors, provenance, and materialized ACLs.
5. Pins `{templateId, templateVersion, manifestHash}` on the tree itself. Child
   document template pins remain on their own document records.
6. Appends a `tree.instantiated` event and the exact version-1 snapshot.
7. Commits before publishing the normal tree wake-up or returning any IDs.

Failure leaves no partial container, content documents, host side effects, or
history. There are no host calls to roll back because instantiation never calls
the host. The creation response identifies a tree, its root/version, and the
owner-only placement map; ordinary document-create responses are unchanged.

Tree-container template identity belongs with the tree control plane, not with
the schema-1/2 block workflow fields. A tree container does not acquire the
nested content document's blocks, requirements, or workflow.

### 3. Materialized ACLs and pinning

The manifest's ACL roles map placement keys to section capabilities. At
instantiation, each included placement copies its resolved grants into its node
ACL. Base role keys (`viewer`, `commenter`, `editor`, `reviewer`) and named role
keys use the same materialized representation already accepted by the tree
projection. `owner` and `manage_tree` are not authorable grants; the owner
bypass supplies administration. The signed base role is not an implicit
node-wide floor: omitting it from a placement grants that role nothing on the
node, even though the same role may have broader meaning inside an ordinary
schema-2 content document.

Named assignments travel in verified host-signed `nodeRoles` claims keyed by
stable node ID, using the existing `TreeClaims.nodeRoles` seam. They are never
accepted from an instantiation or mutation request body. `templateRoles`
continues to serve schema-2 content documents; it is not repurposed as a host
data grant. Node-role claim count and size must be bounded just as template-role
claims are; a server-side grant reference is a later scaling option, not a silent
fallback in v1.

The pinned manifest remains the source for future optional additions and upgrade
previews. It is not evaluated to recalculate a live node's current ACL. ACL
changes are separate owner mutations and append their own tree version.

### 4. Ordinary mutations against a pinned blueprint

| Operation | Required condition | Effect |
| --- | --- | --- |
| Include optional placement | Owner; placement omitted; all ancestors present | Compile that subtree from the pin, create any content documents, materialize its current pinned ACL. |
| Detach optional subtree | Owner; no required descendant | Remove nodes only; retain content documents and all host records. |
| Move | Owner; node is `movable`; graph/depth/parent checks pass | Preserve node ID, descriptor, and content-document ID. |
| Rename | Owner; node is `renamable` | Append the existing rename event/snapshot. |
| Change section ACL | Owner; full replacement under current ACL route | Append ACL event/snapshot; never calls the host. |
| Change host data | Not a FlowDoc tree operation | Host authorizes and persists it independently. |

All commands use the current tree row lock, `If-Match`, shared version writer,
and ordinary filtered SSE delivery. Required placements cannot be detached.
Root identity is stable for the tree's lifetime.

### 5. Template versions and explicit upgrades

Upgrades use a two-step owner flow:

1. **Preview:** resolve a target published tree-template version and compile a
   deterministic reconciliation plan against current placement provenance. The
   plan lists added, detached, moved, renamed, retyped, host-config, and
   constraint changes, plus conflicts and content-document consequences.
2. **Apply:** submit the target identity and opaque plan hash with the current
   `If-Match`. Recompute and compare the plan under the row lock, reject drift,
   then apply the mutation and pin in one transaction.

Rules:

- Matching is by placement key within the same tree-template ID. Changing the
  template ID requires a later explicit migration design and is rejected in v1.
- Existing matching nodes retain node IDs and content-document IDs. Additions
  allocate new IDs; removed optional/inactive placements detach, never erase
  content or host records.
- Content-kind and content-document rebinding conflicts are not auto-merged.
- Surviving-node ACLs are preserved even if the target manifest changed its
  grants. New nodes materialize target ACLs. ACL convergence is a separate,
  visible owner action; template apply must not silently reopen or revoke access.
- The new snapshot records the target template identity and the actual applied
  nodes/ACLs. A `tree.template.applied` event records old and new identity but no
  host payload or full manifest.
- Non-owners receive `tree.changed` for an apply because the complete operation
  may touch hidden structure. No template diff is exposed through their history
  or events.

**Rejected alternative:** recompile and replace every node from the target
manifest. It is simpler but destroys stable IDs, local structure, and current
ACL decisions. The trade-off of preview/apply is more reconciliation code, but
it is the only option compatible with pinning and exact history.

## ACL model

### 1. Two independent authorities

**Section ACL** answers: may this caller receive this node and use this section
inside FlowDoc? It is enforced by FlowDoc using container scope, ancestor
visibility, materialized node grants, and the caller's base/named roles.

**Host component ACL** answers: may this person read or mutate the underlying
tasks, inbox entries, insights, or events? It is enforced by the host backend
against the host's authenticated identity and resource policy on every call.

The rule is absolute: **a section grant never grants host data access.** The
converse is also intentionally independent: host data access does not make a
hidden FlowDoc node visible, although that person may still use the host's own
application outside FlowDoc.

### 2. Capability matrix

| Operation | FlowDoc requirement | Host requirement |
| --- | --- | --- |
| See a node, label, and outline anchor | Container read plus section `read` through every ancestor | None; host is not consulted |
| Read a document section | Section `read` plus content-document read | None |
| Comment/edit/review document content | Corresponding section capability plus the content document's own policy; locks and self-approval still apply | None |
| Mount a host section frame | Section `read` and a registered client renderer | None until the renderer requests data |
| Read host data inside that frame | Section `read` | Host backend grants read on each requested record/view |
| Mutate host data inside that frame | Section `edit` enables the affordance | Host backend independently grants the mutation |
| Change tree structure, template pin, or section ACL | Tree owner / `manage_tree` policy; owner-only in v1 | None |
| Read history or restore | Tree owner | None; restore never calls the host |
| Use the host application directly | None imposed by FlowDoc | Host policy alone |

For document sections, section access and content-document access are an
intersection; knowing a child document ID is not a bypass. For host sections,
section `edit` is only permission to present editing affordances in this tree.
The host must also apply its own read-only state and must enforce writes on its
backend. FlowDoc `comment` and `review` do not acquire special meanings for host
records in v1.

### 3. Enforcement points

**Server**

- `GET /tree` resolves node capabilities and performs current whole-subtree
  filtering before any descriptor, config, pointer, or capability is returned.
- Document content REST and Hocuspocus admission resolve the content document's
  owning node and enforce both sides of the document intersection. Direct child
  document URLs are not an alternate unguarded path.
- Optional add/detach, move, rename, ACL, upgrade, history, and restore enforce
  their owner rules on the server. UI-hidden buttons are not enforcement.
- Tree snapshots/history remain owner-only and unfiltered. Current filtered
  responses continue to reindex visible positions and compute visible-only
  descendants.
- FlowDoc makes no outbound host data request, so there is no server-side host
  cache to poison and no host payload in logs, SSE, export, or MCP output.

**Web**

- Render only nodes present in the filtered response.
- Use per-node capabilities for document and host read-only hints.
- Branch on `content.kind`; never create a provider or token for
  `contentDocumentId: null`.
- Resolve host components only from a host-supplied registry, wrap each in an
  error boundary, and do not turn renderer failures into tree-wide failures.
- On a visibility reset, unmount vanished sections and evict their local state.
  Host renderers remain responsible for disposing their own subscriptions.

**Host**

- Authenticate the person using the host's normal session or separately issued
  host credential; do not treat a FlowDoc token or `hostConfig` as proof.
- Map `hostType` to fixed server-side handlers. Never fetch an arbitrary URL
  supplied by config.
- Authorize every query and mutation, including list membership and counts.
- Return only a safe denial to the renderer. FlowDoc does not proxy or translate
  host permission errors.

### 4. Visibility filtering

Section visibility is determined before host mounting and is not changed by a
later host denial. A user who can read a host node sees its outline entry and
label even if the host denies the underlying view; the body shows the host's
safe no-access state. A user without section `read` receives no node ID, label,
position gap, host type, config, count, error, or anchor.

This separation deliberately avoids a server-side host visibility join, which
would leak host authorization state through tree shape, make reads dependent on
host availability, and violate the ownership boundary.

## History and restore

### 1. Version-2 tree snapshots

Existing schema-1 history rows remain valid. New snapshots use an additive
schema 2 envelope:

```json
{
  "schema": 2,
  "template": {
    "id": "acme/project-brief",
    "version": "1.0.0",
    "manifestHash": "sha256:..."
  },
  "rootId": "node-brief",
  "nodes": [
    {
      "id": "node-brief",
      "parentId": null,
      "position": 0,
      "kind": "section",
      "label": "Project brief",
      "contentDocumentId": "doc-brief",
      "content": {"kind": "document", "template": null},
      "placementKey": "brief",
      "sectionTypeKey": "narrative",
      "presence": "required",
      "movable": false,
      "renamable": false,
      "acl": {"viewer": ["read"]}
    },
    {
      "id": "node-tasks",
      "parentId": "node-brief",
      "position": 1,
      "kind": "section",
      "label": "Tasks",
      "contentDocumentId": null,
      "content": {
        "kind": "host",
        "hostType": "tasks",
        "hostConfig": {"view": "project"}
      },
      "placementKey": "tasks",
      "sectionTypeKey": "work",
      "presence": "optional",
      "movable": false,
      "renamable": false,
      "acl": {"viewer": ["read"]}
    }
  ]
}
```

Untemplated and legacy trees record `template: null`, document descriptors, and
`placementKey`/`sectionTypeKey` as null in new snapshots. Old snapshots are not
rewritten. Parser and restore code must accept both snapshot schemas; a schema-1
snapshot means document-only nodes with no template provenance.

A tree version records template identity and every included node's exact
provenance, content descriptor, structure, label, and ACL. It does **not** record
host query results, host object versions, host ACLs, viewer-specific host state,
or section content. Tree history therefore answers “how was the composition
configured?” not “what did tasks look like at that time?”

History/version routes and the preview panel remain owner-only. Historical host
sections render as structural entries with descriptor metadata, not live host
components, and preview performs no host fetch. Diffs retain the existing
added/removed/moved/renamed categories and add explicit content-descriptor and
template-identity change indicators when those differ.

### 2. Restore behavior

Restore keeps the Phase 1a transaction, owner check, stale-version rejection,
graph validation, immutable append, and no-op-at-current-version behavior. It
adds these rules:

1. Validate document and host content invariants for every target node: one
   root, unique IDs and document ownership, a matching stable content bond for
   surviving nodes, existing content documents, and known/allowed host types
   with valid configs.
2. Require the target pinned template version to be available and supported when
   `template` is non-null, with a manifest hash matching the snapshot. A missing
   or mismatched definition fails before any write; restore does not approximate
   it from the newest version.
3. Restore the snapshot's template identity and placement policy along with its
   structure. The snapshot is still the authority; restore does not recompile or
   seed from that manifest. Restoring an older pin is an intentional rollback of
   the blueprint rules so the restored nodes and their constraints agree.
4. Restore host descriptors only. Do not create, delete, update, authorize, or
   even query host records. A host's current denial does not block structural
   restore; it appears only when the restored visible section is mounted later.
   An unknown/disallowed host type does block restore atomically because it
   would reintroduce an integration the deployment no longer permits.
5. Restore no document content and perform no nested document-template
   instantiation. Existing content-document IDs are simply reattached.
6. Preserve the **current** ACL of every surviving node ID. A re-added node gets
   a non-owner-empty ACL, including when it has a historical template grant.
   The new snapshot records those actual ACLs, not the target ACLs.
7. Append `tree.restored`, a new tree version, and a schema-2 `source:
   "restore"` snapshot. The event may record old/new template identity for the
   owner; non-owners still receive only `tree.changed`.

ACL replay is rejected for the same reason as Phase 1a, with one additional
boundary: historical section grants are not evidence of current host rights.
Replaying either could silently expose information or revoke legitimate access.
Restore changes composition, not current permissions and not host state.

## Host integration contract

### 1. Trusted registration and config validation

A deployment registers each host type in two places:

- a **server definition** containing the type key and trusted configuration
  validator/limits, used at publish, instantiate, optional-add, upgrade, and
  restore validation;
- a **web renderer** supplied by the embedding application, used only for nodes
  the filtered API returned.

The registries are code/configuration owned by the deployment, not executable
manifest content. `tasks`, `inbox`, `insights`, and `events` are expected initial
families, not globally reserved FlowDoc implementations. Both registries must
contain a type for live rendering; server allowlisting alone is not UI.

Config validation rejects unknown fields unless the host definition explicitly
allows them, constrains depth/size/string lengths and control characters, and
rejects credential-like fields by schema. Opaque refs stay opaque. Host config
is readable by anyone who can read that section and by owners reading history,
so it must be non-secret by construction.

A later versioned shared section-type library may promote a useful local type to
a namespaced, immutable definition. Instantiation would still pin and copy the
resolved rules into the tree snapshot. Dynamic “latest type” resolution is not a
promotion path.

### 2. Renderer context and authorization

Conceptually, the renderer receives only:

```json
{
  "treeId": "tree-document-id",
  "nodeId": "node-tasks",
  "hostType": "tasks",
  "hostConfig": {"view": "project"},
  "capabilities": {"read": true, "comment": true, "edit": true, "review": false},
  "readOnly": false,
  "locale": "en"
}
```

`treeId`, `nodeId`, and config are correlation inputs, not authorization claims.
The host may map them to its own project or object using server-side state. The
component uses host credentials to call fixed host endpoints. It intersects the
FlowDoc `edit` hint with the host's own decision when choosing read-only UI, and
its backend repeats the host check for every mutation.

FlowDoc does not issue host API tokens, proxy host traffic, or define endpoints
for tasks/inbox/insights/events. Host data changes may use host-owned polling or
subscriptions; they do not increment `treeVersion` unless FlowDoc structure or
`hostConfig` itself changes.

### 3. Outline and anchors

Host nodes are real nodes, so they appear in the same ordered outline and
reading flow as document nodes. The web section wrapper owns a stable DOM/deep-link
anchor derived from `nodeId`; selecting either kind of outline entry scrolls to
that wrapper. Document editors continue to use their content-document provider;
host wrappers do not have one.

Hidden nodes produce no outline entry or anchor. A host denial can disable
host-data links inside the visible body but does not remove the FlowDoc outline
anchor. Historical previews never mount the renderer or follow host-data links.

Host-rendered sections are distinct from existing inline/block **host anchors**.
The two may coexist, and both keep host data outside FlowDoc, but a host section
is addressed by tree node ID and is not serialized into Yjs or Markdown content.

### 4. Failure modes

| Failure | Required behavior |
| --- | --- |
| Unknown type at publish/add/apply | Reject validation before mutation; identify the manifest path to the owner/publisher. |
| Type removed after instantiation | Current tree read still succeeds; the outline/label remains and the body shows “This section type is unavailable.” No fallback fetches. |
| Renderer absent | Same label-only unavailable body; no editor/provider is mounted. |
| Renderer throws or host is offline | Catch at the section error boundary; retain the outline and other sections; offer host-safe retry/unavailable UI. |
| Host denies read | Keep the visible FlowDoc frame and label; renderer shows a generic no-access state with no records, counts, or IDs returned by the denied request. |
| Host denies write | Host backend rejects the mutation; FlowDoc structure and version remain unchanged. Section `edit` must not bypass it. |
| Section ACL denies read | Node and entire subtree are absent; no renderer, host request, anchor, or restricted placeholder. |
| Host type unknown in a restore target | Restore fails before writing; history remains viewable to the owner. |
| Host denies during/after restore | Restore still succeeds because it never asks the host; the mounted section handles denial normally. |

## API and route sketch

These are conceptual contracts; existing route names and optimistic concurrency
remain the baseline.

### Registry and creation

```text
GET  /api/templates
GET  /api/templates/:id/versions/:version
POST /api/buckets/:bucket/documents
```

- Template summaries add `kind` and schema. Document summaries keep block
  required/optional counts; tree summaries report required/optional placement
  counts instead of pretending placements are blocks.
- The existing create body gains optional tree-only `includePlacements` and
  `excludePlacements` lists for optional keys. Supplying either for a document
  template, naming an unknown/required key, naming the same key in both lists,
  or omitting a required ancestor is a validation error.
- The create response remains a document summary plus, for a tree,
  `treeVersion`, `rootId`, and owner-only placement map. Clients then use the
  normal tree route.

### Current tree and ordinary mutations

```text
GET    /api/documents/:id/tree
POST   /api/documents/:id/tree/nodes
PATCH  /api/documents/:id/tree/nodes/:nodeId
DELETE /api/documents/:id/tree/nodes/:nodeId
PUT    /api/documents/:id/tree/nodes/:nodeId/acl
POST   /api/documents/:id/tree/move
```

- `GET` returns `treeVersion`, `rootId`, and visible nodes with content
  descriptors, nullable `contentDocumentId`, provenance, and effective section
  capabilities. It never returns node ACL maps to non-owners.
- `POST /nodes` takes `{placementKey}` and creates an omitted optional subtree.
- `PATCH` takes the explicitly mutable fields only (label in v1), never an
  arbitrary `contentDocumentId`, ACL, or `hostConfig` patch.
- `DELETE` detaches an optional subtree. It returns no content deletion and no
  host deletion result because neither occurs.
- `PUT /acl` takes an owner-supplied full section ACL replacement, validated for
  implications and reachability. It changes no host grant.
- Every mutation requires `If-Match: "tree-N"` and returns the new version and
  affected visible node data where safe. All use the normal event/snapshot
  helper and SSE reset/refetch behavior.

### Template upgrade

```text
POST /api/documents/:id/tree/template/preview
POST /api/documents/:id/tree/template/apply
```

Preview takes `{templateVersion}` for the same pinned template ID and returns
`targetTemplate`, `operations`, `conflicts`, and `planHash`. Apply takes the
same target plus `planHash` and the current `If-Match`; it returns the new tree
version and pin. Both are owner-only because the plan can name hidden nodes.
An empty/conflicting plan cannot be applied; a preview is never authority to
skip recomputation.

Representative errors are `TreeTemplateKindMismatch`,
`TreePlacementNotOptional`, `TreeRequiredPlacementViolation`,
`TreeTemplatePlanConflict`, `UnknownHostType`, `InvalidHostConfig`,
`TreeTemplateUnavailable`, and existing `TreeVersionConflict`. Non-owner or
out-of-scope responses do not become a probing channel for hidden placement
names.

### History

```text
GET  /api/documents/:id/tree/history
GET  /api/documents/:id/tree/versions/:version
POST /api/documents/:id/tree/restore
```

Routes and owner checks are unchanged. Version detail can contain schema-1 or
schema-2 snapshots. Restore takes `{version}` and the existing `If-Match`, and
returns the new version, `restoredFrom`, and no-op flag. Representative new
conflicts are `TreeRestoreTemplateUnavailable` and
`TreeRestoreUnsupportedHostType`; their details are safe because the route is
owner-only.

## Migration and compatibility

- Schema-1/2 document manifests parse exactly as before. Only schema 3 carries
  `kind: "tree"`; clients must branch on kind rather than attempting to render a
  tree manifest as a block checklist.
- Existing document creation and document-template pinning remain unchanged.
  A schema-3 reference in a nested document descriptor is rejected; it does not
  recursively create another tree.
- Existing trees have no template pin. They continue to compile/read as ordinary
  document nodes and receive schema-2 snapshots only on their next new version;
  old schema-1 snapshots remain readable without a backfill rewrite.
- Current document nodes retain their existing fields. The API's added
  descriptor/capabilities are additive for document-only trees. Host trees are
  enabled only after clients understand `content.kind` and nullable
  `contentDocumentId`; older web builds must not be used to open them.
- Existing tree history endpoints dual-read snapshots. Restore of a schema-1
  version preserves its current Phase 1a semantics and leaves the current pin
  unchanged when both current and target are untemplated.
- A restore/upgrade that changes between null and non-null template identity is
  valid only when all affected provenance and content invariants are explicit in
  the schema-2 snapshot/plan. Legacy snapshot restore never invents placement
  keys or a tree-template pin.
- No existing content document is migrated into a host section. Host and
  document content bonds change only by new placements in an explicit plan.
- Rollout can gate creation of schema-3 templates while keeping all legacy read
  paths active. Host registry changes require backward-compatibility review;
  removing a type degrades rendering but must not make the whole tree unreadable.

## Required/optional semantics

**Chosen:** `presence` is structural only. A required placement must exist after
instantiation and after every successful template apply/restore; it cannot be
omitted or detached by an ordinary owner mutation. An optional placement may be
initially omitted, added, and detached according to its placement policy.

“Required” does **not** mean complete, non-empty, approved, or populated with
host records. The field is deliberately named `presence`, not `required`, to
prevent that conflation.

- Document completion remains the concern of the nested schema-1/2 content
  template and its existing required blocks/checks/workflow.
- Host completion remains host-owned. A host may show its own incomplete state,
  but FlowDoc neither stores nor infers it.
- Requiring both a section and completed document content means a required
  placement plus an appropriate nested document template, not a second meaning
  hidden in `presence`.
- Optional placement `initial` is separate because “may be absent over the
  lifetime” and “is absent at creation” are different decisions.

**Rejected alternative:** one `required: boolean` controlling both structure and
completion. It would require a generic host completion protocol and would make
delete/restore semantics depend on live host state. The cost of the chosen model
is that tree-wide readiness is not inferred from presence; that aggregation is
explicitly deferred.

## Root strategy

**Chosen:** one real root placement and one real compiled root node.

The root uses the same content descriptor, label, ACL, visibility, history, and
anchor machinery as every other node. It may point to an empty content document
when the desired root is only a titled grouping section. Its ID and content bond
are immutable; its children carry the blueprint.

**Rejected alternative:** a synthetic template root outside `document_nodes`,
with real placements as virtual top-level children.

- **Advantages:** no artificial root editor and slightly fewer nodes.
- **Disadvantages:** a second parent/ACL floor, special history `rootId` and
  restore rules, different outline/anchor behavior, and conversion logic for
  every existing one-root tree. It would also postpone, rather than solve, the
  decision about ordering and owning top-level sections.
- **Trade-off accepted:** a real root can introduce one extra visible section.
  An empty ordinary content document is a small, explicit cost for preserving
  current invariants and keeping template and non-template trees uniform.

## Testing strategy

### Manifest and compiler unit tests

- Schema/kind matrix, unknown fields, recursive placements, duplicate keys,
  depth/budget limits, and section-type/content-kind mismatch.
- Required under optional, invalid root flags, optional initial inclusion, and
  ordered parent/position compilation.
- Document descriptor resolution and rejection of schema-3 nested templates.
- Host allowlist/config validation, bound enforcement, and no URL/credential
  acceptance.
- ACL implication, owner/`manage_tree` rejection, parent reachability, and exact
  materialization.
- Stable-ID/content-document invariants and deterministic placement diff plans.

### Authorization and visibility tests

- Full capability matrix across owner, base roles, named node roles, visible
  ancestors, hidden ancestors, document sections, and host sections.
- A user denied one sibling causes no host renderer call or request for that
  sibling; no ID/label/config/count/position gap appears in API/SSE/log fixtures.
- A section-granted but host-denied user sees only the FlowDoc label/frame and
  safe denial; a section edit grant cannot make a host write succeed.
- Direct content-document REST/WebSocket attempts cannot bypass node ACL.
- Per-node capabilities, not only container role, drive read-only hints while
  server tests prove those hints are not the enforcement boundary.

### Real-Postgres integration tests

- Mixed document/host instantiation is atomic, creates only the intended content
  documents, materializes ACL/provenance/pin, and writes exactly one event and
  schema-2 snapshot.
- Failed nested document creation or host validation leaves no partial rows and
  performs no host side effects.
- Optional add/detach, move, rename, ACL change, and template apply obey policy,
  stale `If-Match`, stable content bonds, and one-version/one-event/one-snapshot.
- Detach and upgrade removals retain document content; every host case completes
  with zero host calls.
- History is owner-only and exact, including template identity, host config, and
  ACL; schema-1 snapshots still read and restore.
- Restore reproduces structure/labels/descriptors/template pin, preserves
  surviving current ACLs, gives re-added nodes a non-owner-empty ACL, appends
  new history, and never replays ACLs or content.
- Restore with missing content, unavailable template, invalid host config, or
  disallowed host type fails before writing. Host denial itself does not block.
- Cross-instance event delivery/refetch does not expose hidden template diffs,
  host config, or host data.

### Web and host-contract tests

- A mixed filtered outline renders editors only for document nodes and host
  components only for host nodes; no token/provider is allocated for host nodes.
- Outline ordering and deep anchors work for both content kinds.
- Unknown type, missing renderer, thrown component, offline host, and host
  read/write denial remain isolated to one section.
- History preview mounts no editors or host renderers and issues no host calls.
- Optional-add, detach, upgrade preview/apply, and restore confirmations explain
  content retention and that permissions/host data are unchanged by restore.

## Acceptance criteria

1. Publishing and instantiating a schema-3 tree template yields the declared
   mixed hierarchy as ordinary flat nodes with stable IDs and exact provenance.
2. Document sections behave as ordinary FlowDoc documents; host sections require
   no content document and cause no FlowDoc-to-host data fetch.
3. The server denies hidden structure and content independently of the web UI.
4. For every capability-matrix cell, a section grant has no authority beyond its
   FlowDoc section and cannot substitute for host authorization.
5. Publishing a new template version changes no existing tree until an owner
   previews and applies a plan.
6. Every structural, ACL, and template-pin mutation appends exact history and
   respects `If-Match`.
7. Owner-only restore preserves Phase 1a ACL/content guarantees, restores host
   descriptors only, and never replays ACLs or calls the host.
8. Existing schema-1/2 document templates, existing trees, and schema-1 history
   remain usable without regeneration.
9. Unknown/unavailable/denied host components degrade locally without exposing
   host data or making the whole tree unavailable.
10. A synthetic root, live template projection, fake host content document, and
    combined structure/completion `required` flag are absent from the design
    implementation.

## Risks

- **Creation transaction size.** A blueprint can create many documents at once.
  Keep strict placement budgets and seed only included nodes; do not call hosts.
- **Token size.** Stable node-role claims can outgrow JWT limits on large trees.
  Keep small trees and bounded claims; consider a host-signed grant reference
  later rather than silently disabling ACLs.
- **Upgrade complexity.** Placement drift can produce confusing conflicts.
  Deterministic previews, stable content bonds, and no automatic ACL convergence
  are mandatory safety mechanisms.
- **Config sensitivity.** A readable opaque ref can still be sensitive. Host
  schemas must treat config as public to section readers/history owners, forbid
  secrets, and minimize identifiers just as host anchors do.
- **Registry skew.** Server and web registries can be deployed at different
  times. Fail publishing for unknown types but make existing trees degrade to a
  label-only body; never fail the whole tree read.
- **Restored pin availability.** Deleting an old registry version can block
  restore. Published versions referenced by trees must be retained and pinned
  reads must not depend on “latest published” lookup semantics.
- **False completeness expectations.** Required presence does not mean tasks or
  documents are complete. UI copy must say “required section” rather than
  “completed requirement”; any tree readiness feature needs a separate design.
- **Orphaned content.** Optional detach and upgrades retain content documents by
  design, increasing the need for the already-deferred owner orphan-cleanup UI.

## Open questions

1. **What are the exact config schemas and backend mappings for the initial
   `tasks`, `inbox`, `insights`, and `events` integrations?** Recommended
   default: each embedding deployment supplies a narrow server validator and
   renderer per type; ship no generic URL-driven component and no invented
   config fields in FlowDoc.
2. **Must a future tree-level acceptance/readiness result include host
   completion, and how is that completion attested?** Recommended default: not
   in this phase. Keep presence separate and require a later signed, versioned
   host-evidence design rather than storing live host state in tree history.
3. **What freshness do hosts need for data changed outside FlowDoc?** Recommended
   default: host-owned polling/subscriptions with disposal on unmount. Tree SSE
   carries composition changes only; adding host-record events would require a
   separate authorization and retention design.
4. **Which deployments need tenant-specific host renderers versus only
   tenant-specific data/config?** Recommended default: deployment-trusted code
   plus bucket-scoped data policy. Do not let bucket templates install arbitrary
   renderer code.
5. **When repeated section types justify a shared library, who owns namespacing,
   review, and deprecation?** Recommended default: keep them template-local
   until that governance exists, then pin immutable resolved definitions rather
   than resolving “latest” at read time.
