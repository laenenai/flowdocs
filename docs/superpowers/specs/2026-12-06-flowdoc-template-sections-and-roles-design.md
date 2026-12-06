# FlowDoc template sections, section roles, and soft locks

Status: design for review. Supersedes nothing; extends
`2026-12-06-flowdoc-templates-v1-design.md`.

## Intent

A template should be able to describe a document as a small number of
named sections, give each section its own access policy, and mark individual
blocks as protected. A policy document can then say “Finance is edited by the
finance reviewer, Legal is edited by legal counsel, and the standard clauses
are locked unless an authorised role unlocks them” — without inventing a
second document system.

Sections are real editor containers, not a visual grouping: the boundary is
structural, so pressing Enter or Backspace cannot move content between
sections by accident. Section policy is defined in the template (the ACL),
assigned to people by the host application through the signed token, and
enforced by the server for every write route. The editor enforces the same
rules for normal authoring.

## Goals

- A template declares one or more sections, each with a localised label,
  optional instructions, and an ordered set of blocks.
- A block keeps its existing shape (heading, paragraph, list, table) and its
  `required` flag. Template blocks are required or optional exactly as today;
  blocks added by an author are optional extras.
- The template's ACL names roles and grants each role capabilities per
  section: `read`, `comment`, `edit`, `review`.
- The host application assigns those named roles in the signed token. FlowDoc
  never invents identity or role membership.
- A block may be marked `readonly` in the template. It starts locked and is
  editable only after an authorised role performs an explicit, audited
  unlock. The unlock is document-wide, not a private view.
- Block and section instructions are shown through an accessible information
  control, not as permanently expanded paragraphs.
- Existing schema-1 templates and documents keep working unchanged.

## Non-goals

- Hiding a section from someone who may read the document. Yjs synchronises
  the whole document to every client; section ACLs gate editing and
  approval, not confidentiality. Truly private sections would require
  per-section documents or server-side update filtering, which is a different
  architecture.
- Nested sections in v1. The schema leaves room for `parentKey`, but the
  document tree is one level: document → sections → blocks.
- User-created sections in v1. Sections come from the template. An
  untemplated document remains a flat list of blocks.
- A FlowDoc role-assignment UI. The host owns assignment.
- Server-side validation of every Yjs update. A malicious client with write
  access can still change bytes outside its sections or a locked block; the
  approval digest and audit trail expose it. See “Threat model”.
- Importing arbitrary Markdown into a sectioned document in v1. Export is
  defined; import remains a flat-document feature.

## Anti-goals

- Section membership that silently changes because a heading was renamed.
- Permissions that depend on visual position rather than structural
  membership.
- A “locked” badge the server does not enforce on its own write paths.
- A second role vocabulary that the host cannot express in a token.
- Migrating existing documents or invalidating their approvals.

## Decisions

| # | Decision | Why |
|---|----------|-----|
| S1 | One level: document → sections → blocks | Policy documents rarely need a permission boundary inside a permission boundary; nesting forces precedence rules that are hard to explain. The schema reserves `parentKey` for later. |
| S2 | `SectionNode` is a real Lexical element container | Enter/Backspace cannot cross a structural boundary; membership is unambiguous. |
| S3 | Section labels and instructions are template chrome, not editable blocks | Renaming a section can never break its ACL or its block membership. |
| S4 | Template schema 2; schema 1 documents stay flat and keep their digest | No backfill, no surprise stale approvals. |
| S5 | The template defines named roles and per-section capabilities (the ACL) | The document type owns the policy; the host owns who holds it. |
| S6 | The host puts named roles in the signed token; FlowDocs reads them | Identity and group membership already live in the host. No second directory. |
| S7 | Base document role is a floor; named roles add section grants | Backward compatible and easy to reason about. To restrict someone, give them a lower base role. |
| S8 | `readonly` blocks are soft-locked; an authorised role unlocks document-wide, audited | Matches “soft lock with role-based override”; the reviewer sees who unlocked what. |
| S9 | Re-lock is explicit; no auto-relock on submit | Explicit state is easier to audit and does not surprise an author mid-edit. |
| S10 | Base `owner` may always unlock; template `lockOverrideRoles` narrows named roles | Keeps an escape hatch while letting the template constrain specialists. |
| S11 | Named `review` grants approve blocks only; document `submit` stays base `write`, `accept`/`return`/`reopen` stay base `review` | Acceptance is a whole-document assertion, not a section assertion; submission is the author's document action. |
| S12 | Lock state is server-owned; editors refresh/poll the projection | The server is authoritative; live push is not required for v1. |
| S13 | Instructions use an accessible `InfoPopover` (`aria-expanded`, Escape, focus return) in section chrome, block gutter, and panel | Keyboard and screen-reader users must get the same guidance as mouse users. |
| S14 | YAML is the authoring format; JSON is the canonical model; one file per published version | Git/CI review is readable, while the DB, API, validator, and UI keep one strict shape. |
| S15 | The live `SectionNode` tree is authoritative for membership; the registry copies the seeded section | A drag is a real move, and the digest binds it, so old approvals stale instead of silently carrying into another section. |
| S16 | `table.initialRows` lets a template seed rows for read-only tables | A locked table must be able to satisfy its own blocking checks at creation. |
| S17 | Validation, policy, and workflow stay three separate, versioned seams | Future complex checks/FSMs can grow without rewriting the document model or route code. |
| S18 | Schema 2 names a versioned `workflow`; v1 ships only `flowdoc/single-review` behind a generic transition service | The FSM seam exists now without building a workflow engine in this slice. |
| S19 | Unknown workflow/check/schema versions fail closed with `409 UnsupportedDefinition` | A server must never silently accept a policy it does not understand. |

## Authoring format: YAML in git

Templates are authored as YAML and published as JSON:

```
templates/
  vendor-policy/
    1.0.0.yaml
    1.1.0.yaml
  controlled-policy/
    1.0.0.yaml
```

The publish CLI (`templates:publish`) accepts `.yaml`, `.yml`, or `.json`,
parses YAML with the `yaml` package (tooling workspace only), normalises to a
JSON value, and then runs the same `parseTemplateManifest` validator used
today. YAML never reaches Postgres, the HTTP API, the MCP schema, or the
browser bundle; the canonical JSON is what is stored and returned.

Guardrails:

- YAML 1.2 core schema; duplicate keys, custom tags, and non-string mapping
  keys are rejected.
- `version` must be quoted (`"1.0.0"`), because YAML would otherwise read
  `1.0` as a number.
- Anchors and aliases are rejected in published templates so the file stays
  portable and diff-friendly.
- The validator is the contract; YAML errors and schema errors are reported
  with a JSON-pointer path and a non-zero exit.
- Publishing a `(template_id, version)` twice with different bytes fails on
  the manifest hash. Deprecation is an explicit status change, not a
  re-publish.
- CI runs `templates:validate` on changed template files for every pull
  request and `templates:publish --dry-run` on the merge/tag job. Publish
  credentials come from CI secrets; templates contain no secrets.

A future UI editor writes the canonical JSON model through the API and offers
“Export YAML” for git. It validates with the same schema and never needs a
YAML parser; importing a YAML file is a CLI/CI concern.

## Future extensibility: validation, policy, and workflow

The point of this slice is not just sections. It is to leave three clean seams
so later slices can add rich validations, conditional policies, and state
machines without rewriting the document model or scattering new boolean checks
through the routes.

### Three layers, never one blob

| Layer | Question it answers | Changes when |
|---|---|---|
| **Validation** | Is the content acceptable? | A check is added, changed, or becomes external/async. |
| **Policy** | May this actor do this to this target, now? | A role, grant, deny rule, attribute, or obligation changes. |
| **Workflow** | May this document move from state A to state B? | A stage, transition, quorum, or guard changes. |

A transition guard composes the other two (`policy.allows(...)` and
`validation.passes(...)`), but none of the three calls into the others’
internals. The UI asks the same three questions and renders explanations, not
just booleans.

### Versioned definitions and capability negotiation

Every executable part of a template is named and versioned:

- `manifest.schema` (1, 2, …)
- `workflow.id` + `workflow.version`
- `acl` shape version (part of the manifest schema)
- each check’s `kind` + `version`
- the digest version on the document

A document pins the template version, which pins all of them. The server never
guesses:

- A template that names an unknown workflow, check kind, capability, or schema
  version fails to publish with a precise error.
- A server that receives a document whose workflow/check version it does not
  know returns a controlled `409 UnsupportedDefinition`, not “accepted”.
- Adding a new capability, state, or check kind is a version bump, not a
  silent behavior change.
- Deprecating a workflow/check keeps old pinned documents readable and
  reviewable; only new publishes are refused.

### The policy seam

Authorization is a single resolver that returns a decision, not a set of
scattered `hasCapability` calls:

```
Decision = {
  allow: boolean,
  reasons: [{code, message, target, remediation}],
  obligations: [{kind, ...}]
}
```

The resolver is an ordered pipeline:

1. authenticated claims and document scope;
2. base-role floor;
3. template section grants;
4. explicit deny rules (future);
5. conditions/attributes (future);
6. obligations (future: “reason required”, “second approver”, “notify”).

V1 implements stages 1–3 and a default deny. The decision shape, reason codes,
and a per-section/per-action matrix are part of the contract now, so adding
deny rules or ABAC later does not change route code. The resolver is pure and
unit-testable; the server calls it, and the requirements projection uses the
same resolver to compute hints, so UI and enforcement cannot drift.

Future inputs are reserved, not implemented: host-signed `attributes` (for
example department or clearance), `groups`, delegation (`act`), and
time-bound grants. Unknown JWT claims are already ignored, so adding them is
backward compatible. Conditions will be a small whitelisted expression AST
(JSON Logic or CEL), evaluated server-side with complexity and time limits —
never `eval`, never client-supplied code. Template-published expressions are
immutable and validated at publish time.

V1 deliberately does **not** support deny rules. The rule is additive and
documented, because “deny beats allow” is easy to get wrong once exceptions
exist. The pipeline stage is reserved so the later version can add it without
changing every call site.

### The workflow seam

V1 ships exactly one built-in workflow, `flowdoc/single-review` version 1,
which reproduces today’s submit → approve blocks → accept/return/reopen
behavior. It is expressed as a definition, not as hardcoded status strings:

```
WorkflowDefinition = {
  id, version,
  states: [...],
  transitions: [{
    id, from, to,
    guards: [policy-ref | validation-ref | expression],
    effects: [event, notification, invalidation]
  }],
  reviewUnits: 'document' | 'section' | 'block'
}
```

The transition service is generic: verify the current state, evaluate guards
in order, apply effects, append one event, return a structured refusal with
the first failed guard and its remediation. It takes the document row lock and
an `expectedState`/`expectedDigest` concurrency token, so it stays idempotent.

What v1 does not ship, but the model is ready for:

- staged review (legal then finance), quorum/“all of” approval, parallel
  section review, escalation, and delegation;
- per-section review units, with the document state aggregated from section
  states;
- guards that reference check results, actor attributes, separation-of-duties
  facts, or time windows;
- notifications and external effects as workflow actions, not route
  side-effects.

The document’s status is always a projection of the current state, never a
separate stored truth. Allowed actions are the outgoing transitions the actor
may take after guards; the UI renders them with the guard’s explanation.

### The validation seam

Checks move behind a registry:

```
CheckDefinition = {kind, version, appliesTo, params, severity}
CheckResult = {
  status: pass | fail | pending | unknown | error,
  message, details, evidence,
  evaluatedAt, checkVersion
}
```

V1 keeps the deterministic built-ins. The registry shape supports:

- cross-block checks (“the budget total equals the sum of line items”);
- section-level and document-level checks;
- async/external checks (skills, policy engines, human attestations) with
  `pending`, TTL, and stale handling;
- cached results keyed by `(content digest, check id, check version)`, so a
  retry is deterministic and auditable;
- a `details`/`evidence` payload the UI can expand, instead of a bare
  message string.

Rules that must hold from day one: checks never mutate the document; an
unknown kind is `unknown` and blocks acceptance; an external check cannot be
the only reason a document becomes accepted without a recorded result and
provenance; and a failed check always names the block/section and the
remediation.

### Review units and section status

Even in v1, a section needs a derived status for the UI and for future FSMs:
`draft`, `in_review`, `approved`, `changes_requested` (derived from its
blocks and sign-offs; never stored as a second truth). The document status is
the aggregate. A future `reviewUnits: 'section'` workflow can then gate the
document on section states without a data migration: the section status
already exists in the projection, and the transition definition decides
whether it is advisory or blocking.

### Audit and replay

Future policies and FSMs are only trustworthy if a decision can be explained
after the fact. The event tables gain:

- `from_state`, `to_state`, `transition_id`, `workflow_id`,
  `workflow_version`;
- `guard_results` (ordered pass/fail with codes, no secrets);
- `decision_context` (sanitized actor attributes, policy hash, digest
  version, check versions);
- a monotonic `seq` (already the pattern) and an exportable audit view.

The acceptance snapshot includes the workflow id/version, policy hash, check
versions, section structure, block digests, and lock state. An auditor can
answer “who was allowed to do this, under which policy version, and why”
without reconstructing old code.

### Template migration, not mutation

Documents remain pinned to the template version they were created from. A
future “upgrade document to template v2” action is a separate, explicit
operation that:

- shows a diff of sections, blocks, policies, and checks;
- identifies approvals that will be invalidated;
- re-seeds or maps content with a preview;
- records a migration event and the old/new version.

Nothing in this slice auto-upgrades a document. The pinning and the
`template_schema_version`/`workflow_version` stamps are the seam that makes
that future operation safe.

### Authoring and product craft

A policy document is a product, not a config file. The future UI editor should
have:

- **View as role**: preview the document and the available actions as
  `finance-reviewer`, `legal-person`, or a base role before publishing.
- **Policy impact**: before publish, show “who gains/loses edit or review on
  which section” and “which blocks become locked”.
- **Test drive**: create a throwaway document from the draft template and run
  the checks.
- **Human validation**: inline errors with the field, the reason, and a
  suggested fix; never a raw JSON pointer as the only message.
- **Workflow preview**: a readable state/transition diagram for the chosen
  workflow, with the guards in plain language.

These are not v1 deliverables, but the canonical JSON model, versioned
definitions, and pure resolvers are what make them possible without a second
authoring format.

### Product principles (the Apple lens)

- **Explain every denial in place.** “Only Finance reviewers can approve this
  block. Ask a Finance reviewer or an owner.” Never a dead-end 403.
- **Progressive disclosure.** A lock badge and an info control appear when
  they matter; the default document still reads like a document, not an admin
  console.
- **Truthful state.** Never show “accepted” when a workflow/check version is
  unknown or a guard is unresolved; show “needs review” with the reason.
- **Default safe.** Unknown definitions fail closed with a human message;
  omissions use documented defaults (no ACL → base roles; no override list →
  any editor).
- **No surprises.** A drag, unlock, or template publish is an explicit,
  reversible-where-possible action with a visible audit entry.
- **Privacy.** Role labels and actor names are shown only where they help the
  task; audit access is itself authorized.
- **Accessibility and language.** Keyboard-first popovers, focus return,
  `aria-live` for state changes, RTL and localized role/section labels.
- **Performance.** Policy/check projections are cacheable by digest and
  version; typing never waits on a policy round trip; lock changes reconcile
  optimistically and roll back on a server refusal.

## The domain model

### Template manifest schema 2

```json
{
  "schema": 2,
  "id": "controlled-policy",
  "version": "2.0.0",
  "defaultLocale": "en",
  "label": {"en": "Controlled policy"},
  "instructions": {"en": "Complete every required section before submitting."},
  "workflow": {"id": "flowdoc/single-review", "version": 1},
  "sections": [
    {
      "key": "finance",
      "label": {"en": "Finance"},
      "instructions": {"en": "Budget, assumptions, and financial risks."},
      "lockOverrideRoles": ["finance-reviewer"]
    },
    {
      "key": "legal",
      "label": {"en": "Legal"},
      "instructions": {"en": "Jurisdiction, obligations, and approvals."}
    }
  ],
  "acl": {
    "finance-reviewer": {
      "label": {"en": "Finance reviewer"},
      "sections": {"finance": ["edit", "review"]}
    },
    "legal-person": {
      "label": {"en": "Legal counsel"},
      "sections": {"finance": ["read"], "legal": ["edit", "review"]}
    }
  },
  "blocks": [
    {
      "key": "budget",
      "section": "finance",
      "type": "table",
      "required": true,
      "readonly": true,
      "label": {"en": "Budget"},
      "instructions": {"en": "One row per cost centre."},
      "table": {
        "columns": ["Cost centre", "Amount", "Owner"],
        "initialRows": [
          ["Platform", "120000", "Finance"],
          ["Security", "80000", "CISO"],
          ["Legal", "40000", "Counsel"]
        ]
      }
    },
    {
      "key": "assumptions",
      "section": "finance",
      "type": "paragraph",
      "required": false,
      "label": {"en": "Assumptions"},
      "instructions": {"en": "Optional modelling notes."}
    },
    {
      "key": "jurisdiction",
      "section": "legal",
      "type": "paragraph",
      "required": true,
      "label": {"en": "Jurisdiction"},
      "instructions": {"en": "State the governing law."}
    }
  ],
  "checks": [
    {
      "id": "budget_rows",
      "kind": "table_min_rows",
      "block": "budget",
      "min": 3,
      "message": "List at least three cost centres."
    }
  ]
}
```

Rules:

- `sections` is required for schema 2, 1–50 entries. Keys match
  `^[a-z][a-z0-9-]{0,63}$` and are unique.
- Every block has a `section` that references a declared section. Block keys
  remain globally unique across the whole document.
- `acl` is optional. Each role key matches the same slug pattern, has a
  localised `label`, and maps at least one section key to a capability list.
  Capabilities are a subset of `read`, `comment`, `edit`, `review`; a single
  string is accepted as shorthand for a one-element list.
- `edit` implies `read` and `comment`; `review` implies `read` and `comment`;
  `comment` implies `read`.
- `lockOverrideRoles` is optional per section. When present, every key must be
  a declared ACL role. When absent, any role with effective `edit` on the
  section may unlock.
- `readonly` is optional per block and defaults to false. A readonly block
  must seed content (`initialText`, `initialItems`, or `table`), and its
  seeded content must satisfy every blocking check that applies to it at
  creation. Publishing an impossible locked block is rejected, so a locked
  clause never blocks submission until someone unlocks it.
- `table.initialRows` is an optional array of rows, each with exactly one
  cell per column, seeded after the header row. A read-only table uses it to
  satisfy `table_min_rows`/`table_required_cells` at creation.
- `workflow` is required for schema 2: `{id, version}` naming an immutable
  workflow definition. V1 publishes only `flowdoc/single-review` version 1;
  an unknown id or version is rejected at publish time, never silently
  treated as the built-in. Schema 1 keeps its `approval` object; schema 2 does
  not use it.
- Publish-time policy lint, not just schema validation:
  - every section has at least one reachable editor path (base `owner` counts);
  - every `readonly` block has a reachable unlock path (`lockOverrideRoles`
    must name a role with effective `edit` on that section);
  - a role cannot grant `review` on a section it cannot read;
  - a blocking check on a `readonly` block is satisfiable by its seed;
  - a section with required blocks but no editor path is rejected.
  This catches the “locked document nobody can complete” class of template
  before it reaches a bucket.
- Checks keep their existing shape and block references. Checks are not
  section-scoped; the section is derived from the block.
- Schema 1 manifests remain valid and create flat documents.

### Persistence

Migration `0011_template_sections.sql` (with a down file):

```sql
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS template_schema_version integer,
  ADD COLUMN IF NOT EXISTS workflow_id text,
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS digest_version integer NOT NULL DEFAULT 1;

ALTER TABLE document_status_events
  ADD COLUMN IF NOT EXISTS from_state text,
  ADD COLUMN IF NOT EXISTS to_state text,
  ADD COLUMN IF NOT EXISTS transition_id text,
  ADD COLUMN IF NOT EXISTS workflow_id text,
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS guard_results jsonb,
  ADD COLUMN IF NOT EXISTS decision_context jsonb;

ALTER TABLE document_block_signoffs
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS review_unit text NOT NULL DEFAULT 'block';

CREATE TABLE IF NOT EXISTS document_sections (
  document_id         text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  section_key         text NOT NULL,
  ordinal             integer NOT NULL,
  label               jsonb NOT NULL,
  instructions        jsonb,
  lock_override_roles jsonb,
  PRIMARY KEY (document_id, section_key),
  UNIQUE (document_id, ordinal)
);

ALTER TABLE document_blocks
  ADD COLUMN IF NOT EXISTS section_key text,
  ADD COLUMN IF NOT EXISTS readonly boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS document_blocks_section_idx
  ON document_blocks (document_id, section_key, ordinal);

CREATE TABLE IF NOT EXISTS document_block_lock_events (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id    text NOT NULL,
  action      text NOT NULL CHECK (action IN ('unlock', 'lock')),
  actor_id    text NOT NULL,
  actor_name  text NOT NULL,
  reason      text,
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_block_lock_events_seq_idx
  ON document_block_lock_events (document_id, block_id, seq DESC);
```

`documents.template_schema_version` is set when a document is created from a
template (`1` or `2`) and stays `NULL` for untemplated documents. It selects
the digest shape and tells the UI whether sections are expected. Keeping it on
the document avoids a join on every projection and makes the document
self-describing even if the template is later deprecated.

`documents.workflow_id` / `workflow_version` record the built-in (or future)
workflow definition the document runs. `digest_version` starts at 1 for
existing documents and is set to 2 for schema-2 content; every sign-off and
snapshot records the digest version it was computed under, so a future digest
change never silently reinterprets old approvals.

The status-event columns are the FSM seam: v1 fills `from_state`/`to_state`
from the built-in transition table and stores the ordered guard results and a
sanitized decision context. A future workflow uses the same columns with more
transitions; no reader has to infer the state machine from `event` strings.
`review_unit` on sign-offs is `block` in v1 and is reserved for section- or
document-level review units.

`document_sections` is the authoritative display metadata and the source for
the requirements projection. The template version is the source for the ACL
and block requiredness; the copied rows are what the document actually
contains.

`document_blocks.section_key` is `NULL` for schema-1 documents and records the
section the block was seeded into. It is a seed/expected value, not the live
authority: the `SectionNode` parent is authoritative. A drag between sections
changes the live parent; the projection, ACL, digest, approval, and restore
all read the live parent. A moved block therefore changes the manifest digest,
and any sign-off for its old section becomes stale. The registry row is
reconciled from the live tree when a projection observes a move; a missing
live block keeps its row with `present = false`. `readonly` is copied from the
manifest. `locked` is `true` for a readonly block and `false` otherwise; it is
a latest-value cache, with the event table as history, in the same style as
comment blocking.

### The section node

`SectionNode` is a root-level Lexical element in both the browser editor and
the headless server editor:

- Fields: `sectionKey`, `label`, `instructions` (the locally resolved strings
  captured at creation), serialised in `exportJSON`/`importJSON`.
- Children: the normal block nodes (paragraph, heading, list, table, image
  decorator). It does not contain text directly and does not contain another
  `SectionNode`.
- Rendering: a section header with the label and an `InfoPopover` when
  instructions exist, then the children.
- `collapseAtStart` returns false; the gutter has no delete action. A section
  is removed only by restoring an earlier document state, never by an
  authoring keystroke.
- An empty section renders its header plus an “Add block” control; it does not
  auto-create an untracked paragraph, so an empty or deleted required block
  stays visibly missing.

`$defaultIsIdentifiedBlock` already gives ids to nested text blocks but not to
nested list/table wrappers, and it identifies every element child of the root
— including the section wrapper. The block-id extension is configured with:

```ts
$isIdentifiedBlock: (node) =>
  !$isSectionNode(node) &&
  ($defaultIsIdentifiedBlock(node) ||
    (($isListNode(node) || $isTableNode(node)) &&
      $isSectionNode(node.getParent())));
```

The section wrapper uses its `sectionKey`, not a block id; it must never appear
in `projectBlocks`, the gutter, the digest, or the requirements list. The
predicate is identical in `packages/react` and `packages/server` via a shared
helper, so positional ids for legacy flat documents do not change.

Every root-only traversal becomes section-aware. A shared
`$walkDocumentBlocks()` yields `{sectionKey, node}` by descending through
`SectionNode` children (and iterating root children directly for flat
documents). `projectBlocks`, `listBlocks`, markdown segments, the block
gutter, comments, translation, and digest generation all use it. A sectioned
document never contains a root-level block; a normalization transform moves a
stray root block into the preceding section (or the first section), so the
invariant is repaired rather than rendered.

## Effective capabilities

The base token role remains a document-wide floor. The template ACL adds
section-scoped grants:

```
effective(section) = baseCapabilities(claims.role)
                   ∪ union(grants of claims.templateRoles[templateId]
                           for roles defined in the pinned manifest,
                           restricted to `section`)
```

Mapping:

| Base role | Capabilities |
|-----------|--------------|
| `viewer` | read |
| `commenter` | read, comment |
| `editor` | read, comment, write |
| `reviewer` | read, comment, review |
| `owner` | read, comment, write, review, owner |

Manifest `edit` maps to the internal `write` capability. `owner` is not a
manifest capability; it is the base-role admin escape hatch.

Consequences:

- An `editor` can edit every section, including sections where an ACL role
  says otherwise, because the base role is a floor. A host that wants a
  section-scoped editor must mint a lower base role (`viewer` or `commenter`)
  plus the named role. This is called out in the host integration contract.
- Named grants cannot subtract. A `commenter` base role still comments
  everywhere; the ACL can add edit on legal, but it cannot remove the
  document-wide comment.
- Unknown role keys in the token are ignored. A role key that exists in the
  template but is not in the token grants nothing. Malformed `templateRoles`
  claims fail closed at token verification.
- Grants are resolved against the document's pinned template version. A role
  removed in a later version simply has no effect on older documents.

### Token claim

```json
{
  "sub": "user-123",
  "name": "Amina",
  "role": "commenter",
  "bucket": "default",
  "prefix": "",
  "doc": "1b1612f7-b604-4ba0-aa14-e0dc679a4e3a",
  "templateRoles": {
    "controlled-policy": ["finance-reviewer"]
  }
}
```

Validation limits: at most 20 template ids, 32 role keys per template, and
role names 1–64 characters. A template-id key is the published id verbatim
(v1 ids may contain `/`, so it is not a slug); it must be 1–200 characters with
no control characters. A role key is a slug matching
`^[a-z][a-z0-9-]{0,63}$`. Anything larger or malformed is an invalid token,
not a silently ignored grant. The dev token route accepts the same object so
the showcase can exercise section roles.

### Review scoping

- Block `approve` / `request_changes` require effective `review` on the
  block's section and still require `actor.id !== documents.created_by`.
- Document `submit` requires base `write` (or `owner`), as today. A named
  section `edit` grant does not let a commenter submit the whole document.
- Document `accept`, `return`, and `reopen` require base `review` (or
  `owner`), not a section grant.
- A base `reviewer` or `owner` can review blocks in every section. A holder of
  a named role with `review` on one section reviews only that section.
- The requirements projection advertises `allowedActions` per block from this
  resolution; the server re-checks on every write.

## Locking

A `readonly` block is seeded with `locked = true` and content from the
template. Locked means:

- The editor refuses text insertion, formatting, Enter, Backspace, cut,
  paste, drag, and node removal that would touch the block. The block is
  selectable and commentable; comments remain advisory unless marked
  blocking.
- Server content routes reject writes to the block: block Markdown writes,
  markdown append, translation application, restore into the block, and any
  future content-writing route.
- Required/optional and checks still apply. A locked required block must still
  be approved like any other block; locking protects the text, not the
  workflow.

Unlock:

- Allowed when the actor has effective `edit` on the block's section and is
  either base `owner`, or holds a role named in the section's
  `lockOverrideRoles`, or the section has no override list (any editor).
- `POST /api/documents/:id/blocks/:blockId/lock` with
  `{ "locked": false, "reason": "…" }` unlocks; `{ "locked": true }` re-locks.
- The service takes the document row lock, verifies the block is tracked and
  `readonly`, updates `document_blocks.locked`, and appends a
  `document_block_lock_events` row in one transaction. Unlocking an already
  unlocked block, or locking an already locked one, is a no-op with no event.
- The unlock is document-wide and visible to every reader after their next
  projection refresh. The actor’s client refreshes immediately.
- Editing an unlocked block changes its content digest exactly like any other
  block; existing approvals become stale. Locking does not restore old
  content and does not clear approvals.
- Base `owner` is always allowed, even when `lockOverrideRoles` names a
  narrower set. This is the documented admin escape hatch.

The event history is append-only and survives re-locking, so “who opened this
standard clause, when, and why” is answerable after the fact.

A lock change after acceptance does **not** by itself reopen the document:
nothing the reviewer approved has changed. The acceptance snapshot records the
lock state at accept time, and the projection exposes lock events newer than
the acceptance as “changed since acceptance”. Editing the unlocked content
does reopen/stale it through the digest, exactly like any other edit. This
keeps routine unlocks from knocking a document out of `accepted` while still
making a post-acceptance unlock visible to reviewers.

## Editing behaviour

### Enter

Enter operates on a child block inside the current section. It cannot create
a root-level sibling of the `SectionNode`, so the new block always inherits
the section structurally. A heading transforms to a paragraph inside the same
section, as it does today.

### Backspace and Delete

At the start of the first block in a section there is no previous sibling
inside that section, so the default merge cannot cross the boundary. The
section node itself refuses `collapseAtStart`; deleting the section is not an
authoring action. Within a section, Backspace behaves normally. The editor
also intercepts destructive commands when the selection spans blocks the
actor cannot edit or that are locked; the command is refused as a whole rather
than partially applied.

### Adding blocks

The section header/footer exposes “Add block” to actors with `edit` on that
section. It inserts an untracked paragraph as a child of the section. An
author can also press Enter at the end of an existing block. Untracked blocks
are optional extras: they are included in the digest and the document
checksum, but they are not required and cannot satisfy a template check.

### Deleting blocks

Untracked blocks can be deleted by their author. A template block can be
deleted only if the author has `edit` on its section; its registry row stays
with `present = false`, the checklist marks it missing, and Restore re-seeds
the original block inside its section with the same block id. A locked block
cannot be deleted until unlocked. A required block that is deleted and not
restored keeps submission blocked, exactly as today.

### Drag, cut, paste

- Dragging a block within its section is allowed with edit. Dragging into
  another section requires edit on both sections and is an explicit move; the
  structural parent changes, so membership changes with it.
- Locked blocks cannot be moved. A section header cannot be dragged.
- Pasting blocks targets the section containing the selection. A normalization
  transform moves any stray root-level block into the preceding section (or
  the first section if there is no preceding one); a sectioned document never
  keeps content outside a section.
- Pasting a `SectionNode` into a sectioned document is rejected/flattened to
  its block children; sections cannot be copied between documents in v1.

### Sections and the gutter

The block gutter flattens the tree: a section header row, then its blocks.
Move/delete actions respect section boundaries and lock state. The section
header shows the label, required progress (“2/3 required”), lock summary, and
the instruction popover.

## Requirements, digest, and acceptance

- `document_blocks` gains `section_key`; `document_sections` carries the
  ordered section metadata. The requirements projection adds:
  - `sections: [{ key, label, instructions, ordinal, status, capabilities,
    canUnlock, requiredTotal, requiredMet }]`
  - `sectionKey`, `readonly`, `locked`, `canUnlock` on each
    `RequirementBlock`.
  - `workflow: {id, version, state}` and `digestVersion` so a client can
    explain the state without hardcoded strings.
  - `reasons: [{code, message, target, remediation}]` on denied actions, so the
    UI can say *why* and *who can help* instead of showing a bare disabled
    control or a 403.
- `RequirementSection.status` is derived from its blocks (`draft`,
  `in_review`, `approved`, `changes_requested`); it is the seam for future
  section-level review units and is never stored as a second truth.
- `RequirementBlock.allowedActions` uses effective section review for
  `approve`/`request_changes`, effective edit for `restore`, and the lock
  rules for a new `unlock`/`lock` action.
- The checklist groups blocks by section. Section completion is derived; it
  is never a separate gate. Submission still requires every required block in
  every section to be present, filled, and approved, with no open blocking
  comments.
- The manifest digest for schema 2 binds the canonical section structure:

  ```
  { digestVersion: 2,
    sections: [{ key, blocks: [canonicalBlock...] }] }
  ```

  Section labels and instructions are excluded: they are template-version
  authority, not document content. Section keys, order, block membership, and
  block content are included, so moving a block between sections or reordering
  sections changes the digest.
- Schema 1 documents keep the current digest shape. `digest_version` selects
  the canonical form; no existing approval changes.
- The acceptance snapshot records the section structure, per-block digests,
  the lock state at accept time, the workflow id/version, the policy hash, and
  the check versions. An accepted document with an unlocked standard clause
  therefore shows that fact in its evidence, and an auditor can replay the
  decision.

## API and MCP

New/changed HTTP surface:

- `GET /api/documents/:id/requirements` — adds sections, per-section
  capabilities, `sectionKey`, `readonly`, `locked`, `canUnlock`, and
  `unlock`/`lock` actions.
- `POST /api/documents/:id/blocks/:blockId/lock` —
  `{ locked: boolean, reason?: string }`; document `read` plus the service's
  section-edit/override check; 404 for a block outside the document, 409 when
  the block is not `readonly`.
- `GET /api/templates` and `GET /api/templates/:id/versions/:version` —
  schema 2 templates include sections, ACL role labels, readonly flags, and
  the workflow id/version.
- `POST /api/documents` (and the bucket route) — schema 2 creation seeds
  sections, sets `template_schema_version`/`workflow_id`/`workflow_version`/
  `digest_version`, and copies section metadata.
- `POST /api/documents/:id/blocks/:blockId/approval` — unchanged shape;
  section-scoped review is enforced in the service.
- Any route that reads a document whose workflow, check kind, or manifest
  schema version this server does not know returns `409
  UnsupportedDefinition` with the unknown id/version and a remediation; it
  never silently accepts or ignores it.
- Content routes — the section-aware authorization matrix is:

  | Operation | Authority |
  |---|---|
  | Block Markdown write, block append, translation of a block, restore a block, delete a block | effective `edit` on the block’s **live** section and the block is not locked |
  | Create a comment on a block | effective `comment` on the block’s live section (base `commenter` already covers the whole document) |
  | Mark/resolve/delete a blocking comment | effective `review` on the block’s live section; a document-level thread requires base `review` |
  | Approve/request changes on a block | effective `review` on the block’s live section, actor is not the document author |
  | Submit the document | base `write` or `owner` |
  | Accept/return/reopen the document | base `review` or `owner` |
  | Full-document Markdown replace/import, append without a target block, history restore, whole-document translation | base `write` or `owner`; section grants are not enough |
  | Unlock/re-lock a `readonly` block | effective `edit` on the live section plus the override rule |

  A section editor can therefore fill their section and comment on it, but
  cannot rewrite the whole document, restore history, or accept it.

MCP mirrors the surface with one new tool:

- `set_block_lock` — `{ documentId, blockId, locked, reason? }`.
- `get_requirements` output includes sections, capabilities, and lock state.
- `approve_block` continues to work with section-scoped review; a named
  section reviewer can approve only their blocks.
- `get_template` returns schema 2 manifests.

OpenAPI, `docs/API.md`, `docs/mcp-tools.json`, and the template authoring
guide are updated in the same change; the docs drift check is part of the
gate.

## Web UI

- `DocumentPage` fetches the requirements projection once and passes the
  section policy to `CollaborativeEditor` and `RequirementsPanel`. A shared
  hook avoids two independent fetches and keeps lock/capability state
  consistent.
- The editor renders section headers with label, required progress, lock
  summary, and an accessible `InfoPopover`. The block gutter shows the
  per-block info control and lock state.
- The requirements panel groups blocks under section headings, replaces the
  always-visible instructions paragraph with an `InfoPopover`, and shows the
  lock badge plus Unlock/Re-lock for authorised actors. Unlock asks for
  confirmation; the optional reason is captured for the audit.
- Denied actions show the resolver’s reason and remediation in place (“Only
  Finance reviewers can approve this block — ask a Finance reviewer or an
  owner”) rather than a bare disabled control or a raw 403.
- An actor who cannot unlock a protected block never hits a dead end: the
  control becomes “Request unlock”, which creates a blocking comment/notification
  for an authorised role. The explicit unlock route is still the only thing
  that changes the lock; the request is a hand-off, not a permission bypass.
  (The hand-off is a small follow-up; v1 shows who can unlock.)
- Actions refresh the projection. While the document is open, the projection
  is polled (or refreshed on focus) so a lock change by another reviewer
  becomes visible without a reload. `aria-live="polite"` announces status and
  lock changes.
- All controls are labelled, keyboard reachable, and return focus to their
  trigger. No modal library, no new dependencies, no
  `dangerouslySetInnerHTML`.
- The section header shows a quiet progress and lock summary, not an admin
  dashboard; the full policy is one info interaction away.
- A future template editor adds “View as role”, a policy-impact diff before
  publish, a test-drive document, and a readable workflow diagram. Those build
  on the canonical JSON and the pure resolver; they are not v1 UI.

## Threat model

- **Identity and grants are host-signed.** The browser never sends a role or
  capability; the server reads only verified claims and the pinned manifest.
- **Base role is a floor.** A host that wants a section-scoped editor must
  mint a lower base role. The integration guide states this explicitly.
- **Yjs is client-authoritative.** A client with any write access can produce
  an update outside its sections or inside a locked block. The connection is
  read-only only when the actor has no edit anywhere. Server write routes and
  the digest catch normal API paths; the audit and version history expose
  content tampering. True per-section enforcement requires server-side update
  validation or per-section documents and is out of scope.
- **No section confidentiality.** A reader receives the entire Yjs document.
  A section marked `read` is visible, just not editable.
- **Lock state is server-owned.** The client cannot unlock by toggling local
  state; it calls the audited route. The editor’s guard is UX, the route is
  authority.
- **Self-approval is unchanged.** The author still cannot approve their own
  document, regardless of base or named roles.
- **Token bloat and DoS.** `templateRoles` limits are enforced at
  verification; section/role/block counts are capped at publish time.
- **Unknown definitions fail closed.** An unknown workflow/check/schema
  version is never treated as the built-in; it blocks publish and acceptance
  with a controlled error.
- **Policy expressions are data, not code.** A future condition language is a
  whitelisted AST evaluated server-side with complexity, recursion, and time
  limits. No `eval`, no client-supplied code, no network calls from a guard.
- **Template supply chain.** A template is executable policy. Publishing is
  restricted, validated, hashed, and versioned; a future signature/provenance
  layer can bind a template to a publisher without changing the document
  model.
- **Audit privacy.** Decision context is sanitized; it never stores tokens,
  secrets, or full claim payloads. Reading the audit is itself authorized.
- **Unknown template.** A missing pinned template returns a controlled
  409/410 (as with v1); it never becomes a 500 or an implicit “allow all”.

## Compatibility and migration

- Schema 1 templates publish and create flat documents exactly as today.
  Their digest, approvals, and snapshots are untouched.
- Schema 2 is opt-in per template version. A document records the schema
  version it was created with; nothing is backfilled.
- Workflow/check/digest versions are pinned per document. A new definition is
  a new version; old documents keep their old behavior until an explicit,
  previewed migration.
- `document_sections`, the workflow/digest columns, and the new
  `document_blocks` columns are additive. Down migration drops them.
- `SectionNode` is registered in both editors even for flat documents, so a
  flat document can be opened by a build that knows about sections. Flat
  documents never contain one.
- Existing block ids, comments, history, translation, and FlowDoc
  import/export keep working for flat documents. Sectioned export renders
  section labels as headings; import into a sectioned document is not
  supported in v1 and fails with a controlled message.

## Testing

- Manifest validator: sections/ACL/readonly/compatibility matrix, limits,
  unknown section and role references, schema 1 still accepted, `initialRows`
  shape, read-only seed satisfaction, and the publish-time policy lint
  (no unreachable section/lock, review⊆read, satisfiable locked checks).
- YAML authoring: YAML and JSON produce the identical canonical manifest;
  duplicate keys, custom tags, anchors/aliases, unquoted numeric versions,
  and malformed YAML fail with a path; `templates:validate` and
  `templates:publish --dry-run` are non-mutating.
- Instantiation: SectionNode tree, section rows, block rows with
  `section_key`/`readonly`/`locked`, template schema version, atomicity.
- Projection/digest: schema-2 section order/membership changes the digest;
  moving a block between sections stales its old approval; schema-1 digest is
  byte-identical to today; acceptance snapshot includes sections and locks.
- ACL: base floor plus named grants; unknown token roles ignored; malformed
  claim rejected; role scoped to the pinned version; section review cannot
  accept; section editor cannot replace the whole document; self-approval
  still 403.
- Policy matrix: every role × section × action × document state has an
  expected decision; a property test asserts no actor can reach an action the
  matrix denies, and every denial carries a reason/remediation.
- Workflow seam: the built-in definition reproduces every v1 transition and
  refusal; an unknown workflow/check/schema version fails closed; transition
  events carry `from_state`/`to_state`/guard results; a future definition can
  be added without changing route code.
- Validation seam: unknown check kind is `unknown` and blocks acceptance;
  check results include details/evidence; a cached external result is keyed by
  digest + check version; checks never mutate the document.
- Audit/replay: a recorded decision can be re-evaluated from its sanitized
  context and returns the same allow/deny; secrets never appear in the event.
- Locks: unlock/lock events, document-wide state, owner bypass, override-list
  enforcement, non-readonly 409, locked content routes refused, re-lock does
  not clear approvals, event history survives, post-accept unlock is shown but
  does not reopen.
- Editor transforms (headless): Enter stays in section; Backspace cannot
  cross; section cannot collapse; stray root block normalizes into a section;
  locked block rejects insertion/removal; selection spanning protected blocks
  rejects destructive commands.
- Real Postgres: migration 0011 apply/rollback/idempotency; create schema 2;
  concurrent unlock vs approve vs submit; acceptance snapshot; no leaked rows.
- Web: API/helper tests for section grouping, capability visibility, lock
  actions, info popover state; typecheck/build. No DOM harness exists today;
  the design does not add one.
- MCP: `set_block_lock`, section-aware `get_requirements`, approve scoping,
  docs drift.
- Gate: all workspaces, migrations 0001–0011 on a disposable database,
  typecheck, build, docs checks, FlowDoc smoke, two clean runs of the
  concurrency suite.

## Delivery slices

1. Manifest schema 2 types, validator, `initialRows`, `workflow`/`acl`
   validation, YAML/JSON publish CLI, `templates:validate`/`--dry-run`, and
   fixtures.
2. Migration 0011 and create-from-template persistence (sections, block
   columns, lock events, workflow/digest columns, transition-event columns).
3. `SectionNode` in both editors, block-id predicate, section-aware
   traversal, instantiation, projection/digest, restore into a section.
4. Token `templateRoles`, policy resolver (decision/reasons), collab write
   gate, projection capabilities.
5. Built-in workflow definition and generic transition service, preserving
   every v1 transition/refusal and recording guard results.
6. Lock/unlock route, audit, content-route authorization matrix,
   section-scoped approvals, section status.
7. Requirements projection/snapshot changes and MCP `set_block_lock`.
8. Web section chrome, gutter, shared requirements fetch, info popovers, lock
   controls, panel grouping, denial explanations.
9. API/OpenAPI/MCP docs, template authoring guide, host token contract.
10. Real-Postgres end-to-end and full gate.

## Risks and open questions

- **Host base roles.** A host that gives everyone `editor` cannot use section
  scoping. The integration guide must show the `commenter` + named-role
  pattern. This is the most likely operational mistake.
- **Live lock propagation.** Without a server write to Yjs, other clients see
  an unlock on the next poll/refresh. Acceptable for v1; a Yjs lock map is a
  possible follow-up.
- **Digest churn.** Adding sections to a document changes its digest shape.
  Schema-1 documents are untouched; a schema-2 template must be a new version,
  never a mutation of an existing version.
- **Import/export asymmetry.** Export is defined; import into a sectioned
  document is not. If users need round-trip import, that is a follow-up.
- **Selection guards and IME.** Cross-section destructive selections and
  composition input need careful tests; a missed guard is a UX bug, not a
  security hole (the server routes still enforce API writes).
- **Section deletion and empty sections.** Sections are non-deletable
  structure. Restoring a whole-document history snapshot that predates a
  section is a theoretical edge; v1 documents and their history are created
  after the section exists.
- **Localized section labels.** Labels are resolved at creation, like block
  labels today; changing the document locale later does not relabel existing
  sections.
- **Token size.** Named roles are compact, but a host with many templates
  should mint document-scoped tokens. The limits are enforced.
- **YAML parser dependency.** `yaml` is added to the tooling workspace only;
  it must not leak into the server or browser bundle. The publish CLI is the
  single entry point, and the canonical JSON keeps the runtime contract
  unchanged.
- **Moved-block reconciliation.** A move is a Yjs edit, so the registry
  catches up when the next projection runs. Until then, `section_key` is
  stale; every authority decision uses the live tree, so this is a display
  lag, not a permission gap.
- **Policy complexity.** The resolver is additive in v1. Deny rules,
  conditions, and obligations are deliberately deferred; adding them without a
  pipeline and reason model would create order-dependent, unexplainable
  behavior.
- **FSM scope.** V1 ships one built-in workflow behind a generic definition
  and transition service. Staged/quorum/parallel review is not built, but the
  event schema, review units, and section status exist so it does not require
  a data migration.
- **Rolling upgrades.** A server that does not know a newly published
  workflow/check version must refuse it cleanly. Templates and servers should
  be deployed together; the `409 UnsupportedDefinition` path is tested.
- **Expression and external-check safety.** A future condition language or
  external check is executable policy. It needs a sandbox, limits, provenance,
  and a deterministic cached result; without those it is a security and
  reproducibility risk.
- **Template upgrades.** Documents stay pinned. An explicit upgrade operation
  needs a diff, approval invalidation preview, and content re-seed; it is not
  in v1 and must not be smuggled into “edit the template”.
- **Template supply chain.** Signed templates are not in v1. Publishing is
  restricted and hashed; a future signature binds publisher identity without
  changing the document model.

## Calls the author made

These are defaults, not things the reviewer agreed to:

- One level of sections, with `parentKey` reserved but unused.
- Section headers are template chrome, not editable blocks.
- YAML is the authoring format, JSON is canonical, one file per published
  version under `templates/<id>/<version>.yaml`.
- The live `SectionNode` tree is authoritative for membership; the registry
  section is the seeded/expected value and is reconciled from the tree.
- Moving a block between sections stales its approval through the digest.
- Base `owner` always unlocks.
- Re-lock is explicit; no auto-relock.
- A post-acceptance unlock is surfaced but does not reopen; editing the
  content does.
- Named `review` is block-level only; submit stays base `write`, and
  accept/return/reopen stay base `review`.
- `table.initialRows` exists so a locked table can satisfy its own checks.
- Lock state is refreshed by polling, not pushed through Yjs.
- Schema 2 uses a versioned `workflow` definition; v1 ships only
  `flowdoc/single-review` v1 behind a generic transition service.
- The policy resolver returns allow/reasons/obligations but v1 has no deny
  rules or conditions; those are reserved pipeline stages.
- Section status is derived and projected; it is not a stored truth.
- Unknown workflow/check/schema versions fail closed with
  `409 UnsupportedDefinition`.
- Digest/workflow versions are stamped on the document, sign-offs, and
  acceptance snapshot for future replay.
- Import into sectioned documents is out of scope for v1.
