# Tree template reference (schema 1)

A FlowDoc template is a schema-1 **tree** manifest. It declares the section
types a tree may contain, the blocks and checks owned by each type, the review
mode, the ACL roles and authoring policy, and the initial placement graph.
Creating a tree materializes that graph and one section content document per
node.

YAML is the authoring format; the publish path validates it and stores canonical
JSON. The committed starter is
[`templates/tree-starter/1.0.0.yaml`](../templates/tree-starter/1.0.0.yaml).

```yaml
schema: 1
kind: tree
id: flowdoc/tree-starter
version: "1.0.0"
defaultLocale: en
label:
  en: Tree starter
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
authoring:
  presence: optional
  removal: subtree
  addChildren: any
  minChildren: 0
  maxChildren: null
  renamable: true
  movable: {reorder: true, reparent: true}
workflow:
  id: flowdoc/single-review
  version: 1
sectionTypes:
  overview:
    label: {en: Overview}
    content: {kind: document}
    review: required
    blocks:
      - key: summary
        type: paragraph
        label: {en: Summary}
        required: true
        instructions: {en: Summarize the work.}
    checks:
      - id: summary_filled
        kind: block_filled
        block: summary
        message: The summary must be filled in before submission.
tree:
  root:
    key: root
    type: overview
    label: {en: Tree}
    authoring:
      presence: required
      removal: forbid
      addChildren: any
      minChildren: 0
      maxChildren: null
      renamable: true
      movable: {reorder: false, reparent: false}
    children:
      - key: overview
        type: overview
        label: {en: Overview}
        authoring: {presence: required}
        children: []
```

## Envelope

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `schema` | number | yes | Exactly `1`. Schema-2 document manifests and schema-3 drafts are rejected. |
| `kind` | string | yes | Exactly `tree`. |
| `id` | string | yes | Non-empty template id, matched verbatim by pins. |
| `version` | string | yes | Exact SemVer `MAJOR.MINOR.PATCH`; never `latest` or a range. Quote it so YAML keeps a string. |
| `defaultLocale` | string | yes | Locale used when a label omits an explicit locale. |
| `label` | localized text | yes | Template label. |
| `acl` | object | yes | Role map; see [ACL and capabilities](#acl-and-capabilities). |
| `authoring` | object | yes | Default authoring policy inherited by placements. |
| `workflow` | object | no | `{id, version}`. Required when any section type uses `review: required`. |
| `sectionTypes` | object | yes | At least one section type; see below. |
| `tree` | object | yes | `{root: <placement>}`. |

Localized text is either a string or an object keyed by locale, for example
`{en: "Overview", ar: "نظرة عامة"}`.

## Section types

Each key in `sectionTypes` is the `type` a placement may name. The parser
rejects unreachable types.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `label` | localized text | yes | Display label for the type. |
| `instructions` | localized text | no | Guidance shown above the section. |
| `content` | object | yes | `{kind: document}`. The section owns one content document. |
| `blocks` | array | yes | Owned blocks; may be empty. |
| `checks` | array | yes | Owned checks; may be empty. |
| `review` | string | no | `required`, `optional`, or `none`. Defaults to `optional` when no workflow is declared. |
| `lockOverrideRoles` | string[] | no | Roles that may unlock `readonly` blocks in this type. |
| `hostTypes` | string[] | no | Only for host content; not used by document-backed types. |

### Blocks

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `key` | string | yes | Unique within the section type. |
| `type` | string | yes | `heading`, `paragraph`, `bulleted-list`, `numbered-list`, or `table`. |
| `label` | localized text | yes | Display label. |
| `required` | boolean | yes | Required blocks gate section submission. |
| `instructions` | localized text | no | Guidance for this block. |
| `initialText` | localized text | no | Seed text for paragraph/heading blocks. |
| `initialItems` | string[] | no | Seed items for list blocks. |
| `table` | object | table only | `{columns: string[], initialRows?: string[][]}`. |
| `readonly` | boolean | no | Starts locked; unlocking needs `manage_tree` or a listed override role. |
| `level` | number | heading only | `1`–`6`. |

Every row in `initialRows` must have exactly `columns.length` string cells.

### Checks

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string | yes | Unique within the section type. |
| `kind` | string | yes | `block_present`, `block_filled`, `block_min_words`, `table_min_rows`, or `table_required_cells`. |
| `block` | string | yes | A block key owned by this section type. |
| `message` | string | yes | Failure message. |
| `severity` | string | no | `blocking` (default) or `advisory`. |
| `min` | number | kind-specific | Word or row minimum. |
| `columns` | string[] | kind-specific | Required table columns. |

Blocking checks must pass before a section can be submitted; advisory checks do
not gate submission.

## ACL and capabilities

`acl` maps a role key to `{label, capabilities}`. Capabilities are `read`,
`comment`, `edit`, `review`, and `manage_tree`. The built-in conventions are
`owner` (all), `editor` (`read`, `comment`, `edit`), `reviewer` (`read`,
`comment`, `review`), and `viewer` (`read`).

A signed token carries base `role`, scope, and optional verified `treeGrants`.
Node capabilities are resolved from the pinned tree ACL for the caller's role;
clients never infer authorization from a role name. `owner` is the
administrative escape hatch and may manage the tree. A section-scoped token
carries a binding to one node and its content document.

Placement-level `acl` may narrow the inherited role map for that subtree. Exact
capabilities are resolved server-side and returned on each node.

## Authoring policy

`authoring` controls structure changes. Every node's server projection includes
the actions currently allowed.

| Field | Values |
| --- | --- |
| `presence` | `required` or `optional`. Required placements must exist exactly once when the tree is valid. |
| `removal` | `subtree`, `promote`, or `forbid`. |
| `addChildren` | `any`, `none`, or an array of section-type keys. |
| `minChildren` / `maxChildren` | Non-negative integers; `null` means unbounded. |
| `renamable` | Boolean. |
| `movable` | `{reorder: boolean, reparent: boolean}`. |

A placement's policy overrides the template default per field. The server
rejects an action that its resolved policy does not allow.

## Placements

`tree.root` is a placement node:

```yaml
tree:
  root:
    key: root
    type: overview
    label: {en: Tree}
    acl: {}                # optional narrowing
    authoring: {}          # optional per-node override
    children: []
```

- `key` must be unique across the whole placement graph.
- `type` must name a declared section type.
- A placement cannot add blocks or checks; those belong to its section type.
- A `presence: required` placement must exist exactly once. Creating or applying
  a template that cannot satisfy its required placements fails validation.
- Placement depth and count are bounded by the server parser.

## Publishing and validating

```bash
npm run templates:validate -- templates/tree-starter/1.0.0.yaml
npm run templates:publish  -- templates/tree-starter/1.0.0.yaml --scope deployment
```

The CLI validates through the tree-only parser and prints the canonical
manifest hash. HTTP callers can use `POST /api/templates/validate` and
`POST /api/templates`; publishing requires an administrator, or a bucket-wide
owner for its own bucket. See
[API — Templates](API.md#templates).

## Creating a tree

```bash
curl -s http://localhost:3000/api/documents \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Q1 plan","kind":"tree","templateId":"flowdoc/default-tree","templateVersion":"1.0.0"}'
```

The response contains `{document, treeVersion, rootId, template, placementMap}`.
An unqualified create pins the deployment default (the blank tree unless
configured otherwise). A template outside the caller's scope returns
`404 TemplateNotFound`.

## Related references

- [API — Templates](API.md#templates) and
  [API — Tree authoring and authorization](API.md#tree-authoring-and-authorization)
- [API — Tree review requirements and lifecycle](API.md#tree-review-requirements-and-lifecycle)
- [Concepts — Trees and sections](concepts.md#trees-and-sections)
- [Troubleshooting](troubleshooting.md)
