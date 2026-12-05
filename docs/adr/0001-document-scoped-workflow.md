# ADR 0001: Document-scoped workflow ownership

- **Status:** Accepted
- **Date:** 2026-12-05
- **Deciders:** Product and engineering
- **Related:** `docs/research/2026-12-01-flowdoc-template-samples.yaml`,
  `docs/superpowers/specs/2026-12-05-buckets-keys-design.md`,
  `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`

## Context

FlowDoc today is a collaborative document platform. A document has a stable id,
Yjs content loaded and stored through Hocuspocus, encrypted state and history in
Postgres, comments, image assets, host anchors, translations, and access roles
(`viewer`, `commenter`, `editor`, `owner`) carried in a document-scoped JWT.
Buckets and path-scoped access are being added in a parallel slice. Agents use
the HTTP API through MCP.

There is no template, lifecycle, sign-off, or policy model. The template
research file defines six deliberately unalike documents (budget request,
meeting minutes, school trip, board pack, tender, project) and records where a
proposed schema holds and where it creaks. Its feature surface includes:

- template identity and versioning, with bilingual author-facing prose;
- roles conferred on creation or by grant;
- a lifecycle of states and actor-pressed transitions, guards, and required
  reasons;
- named slots containing named positions, with typed values, repeats, computed
  values, and section-level sign-offs;
- policy requirements and rules that gate transitions;
- live references to other documents, with state-only reads and time-gated
  readability;
- external facts (rosters, task status, forms, delegated limits) and a clock;
- parallel approvals as multiple sign-offs gating one transition.

Two naive architectures are possible:

1. **The host owns the workflow.** FlowDoc is a typed, lockable content layer;
   the host stores lifecycle state, roles, sign-offs, and policy, and tells
   FlowDoc which transitions are allowed.
2. **FlowDoc owns everything.** FlowDoc becomes a workflow engine, an identity
   directory, and a rules service, copying external facts and orchestrating
   processes across documents.

Both fail the platform's requirements.

The host-only model makes the document's trustworthiness depend on a caller.
A compromised or misconfigured host can authorise a transition that the
document's own state forbids. A determined editor or agent calling the API
directly has no document-local boundary to hit. The `.flowdoc` archive also
loses the lifecycle and sign-offs, so a backup no longer restores the thing
that made the document a budget request rather than a text file.

The FlowDoc-owns-everything model pulls identity, organisation roles, external
facts, and cross-document orchestration into a document server that has no
business being an IdP or a BPM suite. It would duplicate rosters and task
status, go stale, and create a second identity system.

## Decision

FlowDoc owns the document-scoped workflow and enforcement. The host owns
identity, organisation roles, and external facts. FlowDoc is not a full BPM
engine, and it is not a thin content layer that trusts the host to enforce
everything.

The rule:

> FlowDoc owns everything that must be true for the document to be trustworthy
> and portable. The host owns everything that must be true for the
> organisation.

| Concern | Owner |
| --- | --- |
| Identity, SSO, organisation directory | Host |
| Access roles (`viewer`, `editor`, `owner`) | Host, in the JWT |
| Workflow roles and grants (`finance_owner`, `chair`) | FlowDoc, with host subjects and a host-managed grant API |
| Template registry, versioning, instantiation | FlowDoc, published by the host |
| Slots, positions, typed values, block mapping | FlowDoc |
| Lifecycle, transitions, sign-offs, audit | FlowDoc |
| Policy checks over document facts | FlowDoc |
| Rosters, task status, forms, budgets, external facts | Host, exposed as projections |
| Cross-document orchestration, notifications | Host or a space-level workflow |
| Document workflow audit | FlowDoc |

### Why FlowDoc must own the document workflow

1. **The security requirement forces it.** A determined editor must be unable
   to change a locked block, and agents must use the same policy path as
   humans. If the host merely tells FlowDoc “this transition is allowed,” a
   compromised host or a direct API call can bypass the document's state. The
   state machine and block policy must live next to the content and be checked
   by the server on every mutation.
2. **Portability forces it.** A `.flowdoc` archive must be a faithful backup.
   If lifecycle, sign-offs, and workflow state live only in the host, the
   archive loses them. The format needs a future `workflow.json` alongside
   `document.json`.
3. **Evaluation needs the content.** `filled`, `at_least`, `every`, computed
   totals, and “the risk assessment is filled” all read the document's own
   positions and block ids. A host-owned policy engine would have to mirror or
   parse the document on every edit.
4. **Agents need one authority.** MCP should call the same transition and
   sign-off endpoints as the UI. A host-only model gives agents a second path
   or makes the host the real workflow server.
5. **The document is the unit of collaboration.** Hocuspocus rooms, comments,
   history, assets, and buckets are document-scoped. The workflow should be
   too.

### Why FlowDoc must not own the whole workflow

1. **Identity and organisation roles are not document facts.** `finance_owner`
   and `chair` come from the organisation. FlowDoc stores grants referencing
   host subject ids; it does not invent users, groups, or SSO.
2. **External facts are not document facts.** Roster size, delegated limits,
   task status, and forms belong to other systems. FlowDoc consumes them
   through adapters or host-provided facets; it does not copy them into
   Postgres and let them go stale.
3. **Cross-document orchestration is a different product.** “Minutes are
   confirmed by the next meeting” and “close the project only when every
   referenced document is terminal” are space-level or host-level processes.
   FlowDoc exposes a read-only state summary of a referenced document; it does
   not become a general workflow orchestrator.
4. **A general expression engine is a trap.** The research validator refuses
   guards it cannot enforce. Start with typed server-side checks (`filled`,
   `at_least`, `every`, sign-off, a small named predicate set) and add a safe
   DSL such as CEL only when a real rule cannot be expressed. Never ship
   arbitrary expressions that silently do nothing.
5. **Spaces are the right container for projects.** A project that accumulates
   budget requests, minutes, and trip requests overlaps with a space. Model a
   project as a bucket/space with a charter document, not as a document full of
   references. Keep one containment model.

## Consequences

**Positive**

- The document remains the unit of trust: lifecycle, sign-offs, locks, and
  audit travel with it.
- Export/import can carry the workflow, not just the prose.
- Humans and agents share one enforcement path.
- FlowDoc stays reusable: hosts keep their identity and external systems.
- The first phases are tractable because they use typed, server-evaluated
  checks rather than a general rules engine.

**Negative**

- FlowDoc must build and operate a workflow engine, grant store, template
  registry, and policy evaluator. That is a new subsystem with its own
  migration, audit, and testing surface.
- The host must implement a grant API and projection adapters.
- The document model grows: structured positions, workflow state, sign-offs,
  and references are Postgres-owned data, not Yjs content.
- Workflow grants and access roles are deliberately separate, so integrations
  must understand both.

**Risks**

- Rule-engine creep. Mitigate with typed checks and a proof requirement before
  adding a DSL.
- Stale external facts. Mitigate with freshness metadata and fail-closed
  evaluation when a projection is unavailable.
- Cross-document reads leaking content. Permit state summaries only, and keep
  content behind the target document's key.
- Template drift. Pin template versions and never mutate existing instances
  when a template changes.

## Concrete architecture

### Templates

Templates are server-owned manifests, versioned and published by the host.
A document instance pins `template_id` and `template_version`. Editing a
template never changes an existing document; upgrading is an explicit
operation. Templates are not Yjs documents.

### Positions and content

Slots and positions have stable ids. Text and rich sections map to Lexical
block ids. Structured values (date, boolean, people, document references, line
items, computed totals) live in Postgres and are written through
policy-checked REST, not through Yjs. Computed values are always
server-computed. This is what makes the “typed, lockable” layer real.

### Workflow state

Workflow state, transitions, grants, sign-offs, findings, and audit live in
Postgres and are enforced by `requireDocumentAccess` plus a workflow policy
service. The UI receives them as hints; it never decides. Transitions and
sign-offs are explicit endpoints, also exposed through MCP.

### Grants

Workflow grants reference host subject ids. The host assigns `by_grant` roles
through a service-token API; FlowDoc records who granted what, when, and why.
`on_create` is assigned to the creator. Access roles stay in the JWT; workflow
roles are separate and revocable.

Initial grant model:

- `document_workflow_roles(document_id, role_id, subject_id, granted_by,
  granted_at, revoked_at)` with one active grant per `(document, role, subject)`.
- Host service token may grant and revoke for any document it can reach.
- Document owners may grant later through an explicit capability, not by
  default.
- Every grant and revocation is audited.

### Policy

The policy context includes document positions, computed values, host facets,
external projections, referenced document state, and server time. It never
reads another document's content. Requirements and rules are typed and
server-evaluated. Findings are recomputed only within a defined snapshot, and
values pinned at approval are stored with the sign-off.

### Audit

Audit records transitions, reasons, sign-offs, grants, policy changes, and the
values pinned at approval. The audit is document-scoped and exportable with the
archive.

### Cross-document references

Reads go through a `document_references` table and a state-summary endpoint.
Content stays under the target document's key; state is a small, projected
fact. The source document's workflow may read the state; whether a viewer sees
the summary depends on their access to the target.

### Portability

The `.flowdoc` archive gains a `workflow.json` (template id/version, state,
structured position values, sign-offs, findings) in a future format version.
Grants need a deliberate import policy: they reference host subjects, so an
import either maps them or requires the host to re-grant. The content profile
carries the typed structure but not the audit trail.

## Alternatives considered

1. **Host-owned workflow, FlowDoc as a thin content layer.** Rejected: direct
   API calls bypass document policy, exports lose workflow state, and the host
   duplicates content evaluation.
2. **FlowDoc-owned BPM, identity, and external facts.** Rejected: wrong scope,
   identity duplication, stale copied data, and cross-document orchestration
   complexity.
3. **FlowDoc-owned workflow with host identity and projections — chosen.**
   Keeps enforcement next to the document while preserving host authority over
   people and external systems.
4. **Event-sourced host workflow with FlowDoc enforcement hooks.** Rejected for
   v1: the document's state and audit would still need to be local to enforce
   locks and survive export, and two event histories would drift.

## Delivery phases

1. Template manifest, instantiation, slot/position mapping, typed server-owned
   values, and locks.
2. Lifecycle, transitions, grants, sign-offs, and audit.
3. Typed policy requirements and findings; facets and external projections.
4. Cross-document state summaries, clock/scheduler rules, and spaces.

The first two phases deliver a controlled, enforceable document. The rule
engine comes after the document contract is real.

## Open questions

- The exact grant API and whether document owners ever grant workflow roles
  without the host service token.
- The threshold for introducing CEL or another safe DSL.
- Clock semantics: a scheduled actor versus a clock that only blocks a pressed
  transition.
- Sealed/time-gated readability (`readable_from`) and whether it is enforced by
  encryption, per-position access, or both.
- The workflow schema in `.flowdoc` and the import policy for grants.
- Template authoring, validation, and publishing UX.
- The space model and how it relates to buckets.

## References

- `docs/research/2026-12-01-flowdoc-template-samples.yaml`
- `docs/superpowers/specs/2026-12-05-buckets-keys-design.md`
- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
- `docs/superpowers/specs/2026-12-05-live-comments-design.md`
