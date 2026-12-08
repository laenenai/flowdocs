# Template reference

A template is an immutable, versioned manifest of blocks, sections,
instructions, checks, access roles, and a pinned review workflow. Documents are
created **from** a template and stay pinned to that version.

This page is the field-by-field reference. It is verified against:

- [`packages/server/src/templates/types.ts`](../packages/server/src/templates/types.ts)
- [`packages/server/src/templates/validate.ts`](../packages/server/src/templates/validate.ts)
- [`packages/server/src/templates/authoring.ts`](../packages/server/src/templates/authoring.ts)
- [`packages/server/src/templates/policy.ts`](../packages/server/src/templates/policy.ts)
- [`packages/server/src/templates/checks.ts`](../packages/server/src/templates/checks.ts)
- [`packages/server/src/templates/workflow.ts`](../packages/server/src/templates/workflow.ts)
- the complete example [`templates/vendor-policy/1.0.0.yaml`](../templates/vendor-policy/1.0.0.yaml)

The generated registry/HTTP shapes are also documented in
[API — Templates](API.md#templates) and
[API — Review requirements and lifecycle](API.md#review-requirements-and-lifecycle).

## Lifecycle

```text
author YAML/JSON
      │ templates:validate
      ▼
validated canonical manifest + hash
      │ templates:publish --scope bucket|deployment
      ▼
immutable template registry row
      │ POST /api/buckets/:bucket/documents {templateId, templateVersion}
      ▼
document pinned to template id + version
      │ edits, checks, sign-offs, accept
      ▼
accepted document (or reopened after a digest change)
```

- **Validate** never touches the database.
- **Publish** is available through the operations CLI and the authorized HTTP
  authoring route.
- **Create** copies the manifest positions into `document_blocks` with fresh
  stable block ids and seeds the initial Yjs state.
- **Edit** never changes the template. The document is pinned to its version.
- **Accept** pins the manifest digest at review time.

## Manifest top level

A manifest is a JSON object after YAML parsing. Unknown fields are rejected at
every level.

| Field | Type | Required | Default | Constraints |
| --- | --- | --- | --- | --- |
| `schema` | `1 \| 2` | yes | — | Must be `1` or `2`. The schema decides which other fields are legal. |
| `id` | string | yes | — | Non-empty. Matched verbatim in tokens and URLs; use a stable slug such as `vendor-policy`. |
| `version` | string | yes | — | SemVer `MAJOR.MINOR.PATCH` (`^\d+\.\d+\.\d+$`). **Quote it in YAML** so `1.0.0` stays a string. |
| `defaultLocale` | string | no | `"en"` | Non-empty. Used when instantiation has no locale. Localized text itself supports only `en` and `ar`. |
| `label` | `LocalizedText` | yes | — | Human-readable template name. |
| `instructions` | `LocalizedText` | no | — | Template-level guidance shown to authors. |
| `approval` | object | schema 1 only | — | Required for schema 1: `{mode: "single", role: "reviewer"}`. Not allowed in schema 2. |
| `workflow` | object | schema 2 only | — | Required for schema 2: `{id: "flowdoc/single-review", version: 1}`. Not allowed in schema 1. |
| `sections` | array | schema 2 only | — | Required for schema 2; 1–50 ordered sections. Not allowed in schema 1. |
| `acl` | object | schema 2 only | — | Optional. At most 50 named roles. Not allowed in schema 1. |
| `blocks` | array | yes | — | 1–64 blocks. |
| `checks` | array | yes | — | 0–64 checks. The field must be present, even when empty. |

`LocalizedText` is either a plain string or an object with one or both of
`en` and `ar`:

```yaml
label: Vendor policy
# or
label:
  en: Vendor policy
  ar: سياسة المورد
```

A localized object must contain at least one non-blank `en` or `ar` value.
Unknown locale keys are rejected. A plain string is used for every locale.

## Blocks

`blocks` is an ordered array. The order is preserved for tracking and checks;
schema-2 documents group blocks by section in section order. Declaring blocks
grouped by section keeps the manifest easy to read.

### Common block fields

| Field | Type | Required | Default | Constraints |
| --- | --- | --- | --- | --- |
| `key` | string | yes | — | Non-empty and unique within the manifest. Not slug-validated, but use a stable lower-case key such as `budget`. The key is the template position used by checks and the registry. |
| `type` | enum | yes | — | `heading`, `paragraph`, `bulleted-list`, `numbered-list`, or `table`. |
| `level` | integer | no | — | Only valid for `heading`; integer 1–6. |
| `label` | `LocalizedText` | yes | — | Block label shown in the requirements UI and gutter. |
| `required` | boolean | yes | — | Whether the block must be present/filled/approved for submission and acceptance. |
| `instructions` | `LocalizedText` | required when `required: true` | — | Guidance for the author. Optional for optional blocks. |
| `initialText` | `LocalizedText` | no | `""` | Seed text. For a `readonly` block it must be non-blank. |
| `initialItems` | string[] | no | — | Only for list blocks. Each item must be a non-empty string. |
| `table` | object | required for `table` blocks | — | `{columns: string[], initialRows?: string[][]}`. Shape details below. |
| `section` | string | schema 2 only | — | Key of a declared section. **Every** schema-2 block must declare one. |
| `readonly` | boolean | schema 2 only | `false` | Starts locked; must seed content and satisfy its own blocking checks at publish time. |

Schema-1 blocks may use only the common fields; `section`, `readonly`, and
`table.initialRows` are rejected. Schema-2 blocks may use all fields.

### Heading blocks

`level` is the only type-specific field. If omitted, instantiation uses level 1.
The seed text is `initialText`; if that is absent, the localized `label` becomes
the heading text.

```yaml
- key: scope-heading
  section: scope
  type: heading
  level: 2
  required: false
  label:
    en: Scope
```

### List blocks

`initialItems` seeds one list item per string. It is rejected for non-list
blocks. `initialText` is not used to seed list items.

```yaml
- key: obligations
  section: legal
  type: bulleted-list
  required: false
  label:
    en: Obligations
  initialItems:
    - Confidentiality
    - Data protection
```

`check-list` is a live editor node type but **not** a template block type. A
template list block is `bulleted-list` or `numbered-list`.

### Table blocks

A table block requires `table.columns`. `table.initialRows` is schema 2 only.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| `table.columns` | string[] | yes | Non-empty array of non-empty header labels. |
| `table.initialRows` | string[][] | no (schema 2 only) | Every row must have exactly `columns.length` string cells. |

The first row of the instantiated table is the header row built from
`columns`. `initialRows` are appended as body rows after the header. A
read-only table uses its seed rows to satisfy blocking checks at publish time.

```yaml
- key: budget
  section: finance
  type: table
  required: true
  readonly: true
  label:
    en: Budget
  table:
    columns:
      - Cost centre
      - Amount
    initialRows:
      - - Platform
        - "120000"
      - - Security
        - "80000"
```

Cell values are strings. Quote numeric-looking values if YAML would otherwise
read them as numbers.

## Sections (schema 2)

`sections` is required for schema 2 and must contain 1–50 entries. Section order
is document order.

| Field | Type | Required | Default | Constraints |
| --- | --- | --- | --- | --- |
| `key` | string | yes | — | Slug `^[a-z][a-z0-9-]{0,63}$`, unique. Travels as a policy claim and digest field, so it must be a slug. |
| `label` | `LocalizedText` | yes | — | Section header label. |
| `instructions` | `LocalizedText` | no | — | Section-level guidance. |
| `lockOverrideRoles` | string[] | no | — | Role keys allowed to unlock `readonly` blocks in this section. Each must exist in `acl` and have `write` on this section. |

Section labels and instructions are chrome, not blocks. They do not participate
in the manifest digest. A block's **membership** does: moving a block between
sections changes the digest even when the text is unchanged.

Every schema-2 block must declare `section`, and the section must exist. The
publish-time policy lint rejects a block with a missing or unknown section.

## ACL roles and capabilities (schema 2)

`acl` is optional. When present it must contain 1–50 named roles.

| Field | Type | Required | Constraints |
| --- | --- | --- | --- |
| role key | string | yes | Object key; slug `^[a-z][a-z0-9-]{0,63}$`. |
| `label` | `LocalizedText` | yes | Human-readable role name. |
| `sections` | object | yes | Non-empty map of section key to a capability or array of capabilities. Every section key must be declared in `sections`. |

Each grant is a single capability string or a non-empty array:

```yaml
acl:
  finance-reviewer:
    label:
      en: Finance reviewer
    sections:
      finance:
        - edit
        - review
```

Allowed capability spellings are `read`, `comment`, `edit`, `write`, and
`review`. `edit` and `write` are interchangeable in a manifest; the normalized
manifest stores `write`. Declaring the same capability twice in one grant is
rejected.

Capabilities imply others and are normalized into a fixed order:

| Declared | Normalized grant |
| --- | --- |
| `read` | `read` |
| `comment` | `read`, `comment` |
| `edit` | `read`, `comment`, `write` |
| `write` | `read`, `comment`, `write` |
| `review` | `read`, `comment`, `review` |

Named roles **add** to the base token role; they never subtract. Mint a lower
base role (`viewer` or `commenter`) plus named roles to scope a person to one
section. Base role `editor` already writes every section.

`lockOverrideRoles` on a section must reference a role that has `write` on that
section; otherwise the override could never be exercised and validation fails.

## Checks

`checks` is required and may be empty (maximum 64). A check targets a
**required** block. Every check has:

| Field | Type | Required | Default | Constraints |
| --- | --- | --- | --- | --- |
| `id` | string | yes | — | Non-empty and unique within the manifest. |
| `kind` | enum | yes | — | One of the five kinds below. |
| `block` | string | yes | — | Manifest block key. The target block must exist and be `required: true`. |
| `min` | integer | depends on kind | — | Positive integer, required for `block_min_words` and `table_min_rows`; rejected for other kinds. |
| `columns` | string[] | depends on kind | — | Non-empty, required for `table_required_cells`; every name must exist in the target table's `columns`; rejected for other kinds. |
| `message` | string | yes | — | Non-empty user-facing failure message. |
| `severity` | enum | no | `blocking` | `blocking` or `advisory`. Blocking checks gate submission and acceptance; advisory checks do not. |

Table-related kinds (`table_min_rows`, `table_required_cells`) must target a
`table` block.

### Check kinds

| Kind | Passes when | Notes |
| --- | --- | --- |
| `block_present` | The tracked block exists in the live document. | A deleted template block fails until restored. |
| `block_filled` | A non-table block has non-blank visible text; a list has at least one non-blank item; a table has at least one body row with a non-blank cell. | Header labels alone do not count. |
| `block_min_words` | The block's text word count is at least `min`. | Words split on Unicode whitespace. Table body cells count; the seeded header row does not. |
| `table_min_rows` | At least `min` body rows contain a non-blank cell. | The header row is excluded. |
| `table_required_cells` | Every body row has non-blank cells in all named `columns`. | A header-only table fails. Column names are matched case-sensitively. |

Check results are deterministic and evaluated against the canonical block
projection. Each result records `status` (`pass`, `fail`, `skipped`, `pending`,
or `unknown`), `severity`, `checkVersion`, details, and `evaluatedAt`. An
unknown check kind evaluates as `unknown` and always blocks acceptance, even if
the manifest labelled it advisory.

At publish time, a read-only block's seed must satisfy its own blocking checks.
That prevents a document from being born unable to pass a check on content the
author cannot edit.

## Workflow

Schema 2 requires a pinned workflow reference:

```yaml
workflow:
  id: flowdoc/single-review
  version: 1
```

V1 ships exactly one definition, `flowdoc/single-review` version `1`. Its
transitions are:

| Action | From | To |
| --- | --- | --- |
| `submit` | `draft`, `ready`, `returned`, `reopened` | `submitted` |
| `accept` | `submitted` | `accepted` |
| `return` | `submitted` | `returned` |
| `reopen` | `accepted`, `reopened` | `reopened` |

An unknown workflow id or version fails at publish with a path-qualified error
and fails at request time with `409 UnsupportedDefinition`. There is no fallback
to the built-in workflow.

Schema 1 uses the older `approval` field instead:

```yaml
approval:
  mode: single
  role: reviewer
```

Both `mode` and `role` are fixed; any other value is rejected.

## Read-only blocks and lock semantics

Set `readonly: true` on a schema-2 block to start it locked.

Publish-time requirements:

1. The block must seed content with `initialText`, `initialItems`, or a table.
2. The seed must satisfy every blocking check that targets the block.
3. The block's section must have a reachable unlock path (owner is always
   available).

At instantiation, `document_blocks.readonly` and `document_blocks.locked` are
both true. The lock is a server-owned flag, not a client flag.

Runtime behaviour:

- The editor refuses edits and structural changes to a locked block.
- REST block writes, Markdown replacement, agent/MCP writes, and history
  restore refuse to change a locked block.
- `POST /api/documents/:id/blocks/:blockId/lock` with `{locked: false,
  reason?}` unlocks; `{locked: true, reason?}` re-locks.
- The caller needs document `read` plus effective section `write`, and must be
  base `owner` or hold a role named in the section's `lockOverrideRoles` when
  that list is present.
- The route returns `404` for an unknown document/block, `409 NotReadonly` when
  the block is not `readonly`, and `422 InvalidLock` for a non-boolean `locked`.
- A request that matches the current state is a no-op and returns no `event`.
  A real change appends an audited `document_block_lock_events` row and returns
  the event.
- Re-locking does not erase the audit history.

Lock state is excluded from the content digest. If a lock event happens after
an acceptance, `RequirementBlock.changedSinceAcceptance` becomes true for that
block. The accepted status is then no longer trustworthy without review.

See [Concepts — Locks](concepts.md#locks-and-read-only-blocks) for the security
limitation: the current lock is enforced by REST/agent paths and the editor, not
by removing sealed content from Yjs (ADR 0018 is accepted but not implemented).

## Publishing and authoring

### HTTP authoring

`POST /api/templates/validate` accepts raw source and returns a validation
result without touching the database:

```ts
type TemplateSourceRequest = {
  source: string; // at most 256 KiB in UTF-8
  format: 'yaml' | 'json';
};

type TemplateValidationResponse =
  | {valid: true; manifest: TemplateManifest; manifestHash: string}
  | {valid: false; errors: Array<{path: string; message: string}>};
```

`POST /api/templates` accepts the same source fields plus a scope. `bucket` is
required for bucket scope and must be absent for deployment scope:

```ts
type TemplatePublishRequest = TemplateSourceRequest & {
  scope: 'bucket' | 'deployment';
  bucket?: string;
};

type PublishedTemplate = {
  templateId: string;
  version: string;
  scope: 'bucket' | 'deployment';
  bucket: string | null;
  status: string;
  label: LocalizedText;
  manifestHash: string;
  schemaVersion: number;
};
```

A successful publish returns `201 PublishedTemplate`; invalid source returns
`422 TemplateInvalid` with `details.errors`. Reusing an id/version with
different content returns `409 TemplateVersionExists`, while a scope, bucket,
or lifecycle conflict returns `409 TemplateVersionConflict`.

Deployment-wide publishing requires an administrator. Bucket publishing
requires either an administrator or an owner whose grant covers the entire
same-named bucket: its prefix must be empty and it must not be narrowed to a
document. Editors cannot publish. The server derives `createdBy` from the verified
actor and never accepts it from the request body.

### Commands

Validate only (no database connection):

```bash
npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
```

Dry-run (also no database connection; prints canonical JSON and hash):

```bash
npm run templates:publish -- templates/vendor-policy/1.0.0.yaml --dry-run
```

Publish to a bucket:

```bash
npm run templates:publish -- templates/policy.yaml --scope bucket --bucket acme
```

Publish deployment-wide:

```bash
npm run templates:publish -- templates/policy.json --scope deployment
```

Optional author attribution:

```bash
npm run templates:publish -- templates/policy.yaml \
  --scope deployment --created-by user_123
```

Rules enforced by the CLI:

- A file is required. `.yaml`/`.yml` use the YAML 1.2 core schema; `.json` uses
  `JSON.parse`. Any other extension is rejected.
- Without `--validate` or `--dry-run`, `--scope` is required.
- `--scope bucket` requires `--bucket`; `--scope deployment` rejects `--bucket`.
- `--validate` and `--dry-run` load, validate, print the canonical manifest and
  SHA-256 hash, then exit 0. They never import the database modules.
- Published connection details come from `DATABASE_URL` (and package/root
  `.env` files). Secrets are never read from argv.
- Bucket names pass the same `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$` validation as
  the API.

### Scope and visibility

| Scope | Stored with | Visible to |
| --- | --- | --- |
| `deployment` | `bucket = NULL` | Every caller, in every bucket. |
| `bucket` | one bucket name | Callers scoped to that bucket, plus deployment templates. |

`GET /api/templates?bucket=` uses the caller's token scope. An ordinary token
naming a different bucket is rejected with `403 AccessDenied`; the service token
and dev wildcard may inspect another bucket.

### Immutability

- `(template_id, version)` is globally unique.
- Republishing the **same** manifest (same canonical hash) is idempotent and
  returns the existing row.
- Publishing the same id/version with different content is rejected with
  `TemplateVersionExists`.
- Publishing the same id/version under a different scope or bucket is rejected
  with `TemplateVersionConflict`.
- A non-published existing row cannot be adopted by a publish.
- To change a template, publish a new version. Do not edit or delete history.

### YAML portability rules

The authoring loader rejects features that make a file non-portable:

- **No anchors or aliases.** Inline the value. `&anchor` / `*alias` fail with
  the field path.
- **No custom tags.** Only the YAML 1.2 core tags (`null`, `bool`, `int`,
  `float`, `str`, `map`, `seq`) are allowed.
- **Mapping keys must be strings.** Quote a key that YAML would read as a
  number or boolean.
- **`version` must be quoted** (for example `version: "1.0.0"`). An unquoted
  `1.0` becomes a number in YAML and is rejected with a clear message.
- **Duplicate mapping keys are rejected**, with the duplicate path when the
  parser can locate it.

### Validation errors

Validation throws a `TemplateValidationError` whose message is
`<path>: <message>` (or just the message at the root). Paths are JSONPath-like
and point at the exact field:

```text
$.blocks[0].type: unsupported block type "heading2"
$.checks[1].block: check "budget_rows" targets optional block "budget"
$.acl.finance.sections.legal: role "finance" references unknown section "legal"
$.sections[2].lockOverrideRoles[0]: section "legal" references unknown role "counsel"
```

Fix the named field; do not guess from a generic parse error. The CLI prints
the error message and exits non-zero.

## Instantiation

Create a document from a published template:

```http
POST /api/buckets/:bucket/documents
Authorization: Bearer <jwt>
Content-Type: application/json
```

```json
{
  "title": "Vendor review",
  "key": "contracts/vendor-review",
  "templateId": "vendor-policy",
  "templateVersion": "1.0.0",
  "locale": "en",
  "author": {"id": "user_123", "name": "Ada Lovelace"}
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `title` | no | Defaults to a server title. Used to derive a key when `key` is omitted. |
| `key` | no | Explicit key inside the caller's prefix. Must not exist. |
| `templateId` | yes for templated creation | Published template id. |
| `templateVersion` | no | Omit to pin the latest published version. |
| `locale` | no | Requested seed locale. Falls back to the template's `defaultLocale`, then `en`. |
| `author` | required when a **service token** creates from a template | `{id, name}` used for self-approval checks. A normal scoped token uses its verified actor. |

The deprecated flat alias `POST /api/documents` uses the token's own bucket and
accepts the same body. Prefer the canonical bucket route.

### Locale resolution

For each localized field, instantiation picks the first available value in:

1. the requested `locale`,
2. the manifest's `defaultLocale`,
3. `en`.

`LocalizedText` only supports `en` and `ar`. If the request asks for `ar` and a
field has only `en`, the English value is used. If the field is a plain string,
that string is used for every locale.

The `locale` is a seed-time choice, not a live translation. Use the translation
API for a read-only projection into another language.

### What gets created

- A new document id (UUID), address, and title.
- Fresh stable block ids for every manifest block.
- For schema 2, ordered `SectionNode` wrappers and `document_sections` rows.
- `document_blocks` rows for every manifest position, with the template id,
  version, schema version, workflow id/version, digest version, author, and
  read-only/locked state.
- The initial Yjs snapshot is encrypted with the document's DEK.
- A history "created" entry.

### Requirements projection

After creation, read:

```http
GET /api/documents/:id/requirements
```

The projection includes `status`, `manifestDigest`, `template`, `summary`,
`sections`, `blocks`, `checks`, `comments`, `workflow`, `digestVersion`,
`reasons`, `latestSignoff`, `latestStatusEvent`, `allowedActions`, and
`canManageBlockingComments`. The full field list is in
[API — Review requirements and lifecycle](API.md#review-requirements-and-lifecycle)
and the behaviour is explained in
[Concepts — Requirements projection](concepts.md#requirements-projection).

## Complete annotated schema-2 example

This is
[`templates/vendor-policy/1.0.0.yaml`](../templates/vendor-policy/1.0.0.yaml)
with explanatory comments. The values are identical, so validating the file
validates this example.

```yaml
# Vendor policy template, schema 2.
#
# YAML is the authoring format; the publish CLI validates it and stores the
# canonical JSON. Keep `version` quoted so YAML reads it as a string.
schema: 2
id: vendor-policy
version: "1.0.0"
defaultLocale: en
label:
  en: Vendor policy
instructions:
  en: Complete every required section before submitting.

# Schema 2 replaces schema 1's `approval` with a pinned workflow.
workflow:
  id: flowdoc/single-review
  version: 1

# Ordered sections. Section keys are slugs and become digest/policy keys.
sections:
  - key: finance
    label:
      en: Finance
    instructions:
      en: Budget, assumptions, and financial risks.
    # Only this named role (or an owner) may unlock readonly blocks here.
    lockOverrideRoles:
      - finance-reviewer
  - key: legal
    label:
      en: Legal
    instructions:
      en: Jurisdiction, obligations, and approvals.

# Named roles grant per-section capabilities. They add to the base token role.
acl:
  finance-reviewer:
    label:
      en: Finance reviewer
    sections:
      finance:
        - edit      # normalized to read + comment + write
        - review    # normalized to read + comment + review
  legal-person:
    label:
      en: Legal counsel
    sections:
      finance:
        - read
      legal:
        - edit
        - review

# Every schema-2 block must declare a section.
blocks:
  - key: budget
    section: finance
    type: table
    required: true
    readonly: true          # starts locked; seed must satisfy blocking checks
    label:
      en: Budget
    instructions:
      en: One row per cost centre.
    table:
      columns:
        - Cost centre
        - Amount
        - Owner
      initialRows:
        - - Platform
          - "120000"
          - Finance
        - - Security
          - "80000"
          - CISO
        - - Legal
          - "40000"
          - Counsel

  - key: assumptions
    section: finance
    type: paragraph
    required: false         # optional, so instructions are optional too
    label:
      en: Assumptions
    instructions:
      en: Optional modelling notes.

  - key: standard-clause
    section: legal
    type: paragraph
    required: true
    readonly: true
    label:
      en: Standard clause
    instructions:
      en: Locked unless Legal unlocks it.
    initialText:
      en: The parties will resolve disputes through good-faith negotiation.

  - key: jurisdiction
    section: legal
    type: paragraph
    required: true
    label:
      en: Jurisdiction
    instructions:
      en: State the governing law.

# Deterministic checks. Default severity is blocking.
checks:
  - id: budget_rows
    kind: table_min_rows
    block: budget
    min: 3
    message: List at least three cost centres.
  - id: budget_cells
    kind: table_required_cells
    block: budget
    columns:
      - Cost centre
      - Amount
    message: Every cost centre needs an amount.
  - id: jurisdiction_filled
    kind: block_filled
    block: jurisdiction
    message: State the governing law.
```

Validate it:

```bash
npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
```

## Small schema-1 example

Schema 1 is flat: no sections, no ACL, no workflow, and no read-only blocks.
It requires `approval` and only supports `table.columns` (not
`table.initialRows`).

```yaml
schema: 1
id: simple-nda
version: "1.0.0"
defaultLocale: en
label:
  en: Simple NDA
instructions:
  en: Complete both blocks before submitting.
approval:
  mode: single
  role: reviewer
blocks:
  - key: parties
    type: paragraph
    required: true
    label:
      en: Parties
    instructions:
      en: Name both parties.
    initialText:
      en: "Between: "
  - key: governing-law
    type: paragraph
    required: true
    label:
      en: Governing law
    instructions:
      en: State the jurisdiction.
checks:
  - id: parties_filled
    kind: block_filled
    block: parties
    message: Name both parties.
  - id: law_filled
    kind: block_filled
    block: governing-law
    message: State the governing law.
```

## Limits and validation quick reference

| Limit | Value |
| --- | --- |
| Blocks per manifest | 1–64 |
| Checks per manifest | 0–64 |
| Sections per schema-2 manifest | 1–50 |
| ACL roles per schema-2 manifest | 1–50 when `acl` is present |
| Section/ACL role key | `^[a-z][a-z0-9-]{0,63}$` |
| Template `version` | `^\d+\.\d+\.\d+$` |
| Heading `level` | 1–6 |
| `block_min_words` / `table_min_rows` `min` | Positive integer |
| Check `severity` | `blocking` (default) or `advisory` |
| Workflow | `flowdoc/single-review` version 1 |
| Localized locales | `en`, `ar` |

Common rejection reasons:

| Error | Fix |
| --- | --- |
| `unknown field "..."` | Remove the field or use the name the schema allows for this schema version. |
| `version must be a quoted string` | Quote `version: "1.0.0"`. |
| `required block "x" needs instructions` | Add `instructions` to every required block. |
| `table is only valid for table blocks` | Remove `table` or change `type` to `table`. |
| `initialItems is only valid for list blocks` | Use `initialText` for non-list content. |
| `table.initialRows` in schema 1 | Use schema 2 or remove `initialRows`. |
| `block "x" must declare a section` | Add `section` to every schema-2 block. |
| `role "x" references unknown section "y"` | Fix the ACL section key. |
| `section "x" references unknown role "y"` | Declare the role in `acl`. |
| `role "x" cannot unlock section "y" without edit` | Grant `write`/`edit` on that section to the override role. |
| `check "x" targets optional block "y"` | Make the block `required: true` or remove the check. |
| `read-only block "x" seed cannot satisfy blocking check "y"` | Seed enough content or relax the check. |
