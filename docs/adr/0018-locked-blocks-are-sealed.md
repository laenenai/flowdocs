# ADR 0018: Locked blocks are server-owned sealed content

- **Status:** Accepted; not implemented
- **Date:** 2026-12-04
- **Related:** ADR 0001, ADR 0012, ADR 0013, ADR 0016

## Context

Templates and policies need blocks that a determined editor cannot change.
Ordinary Lexical nodes are client-writable: a crafted Yjs update can edit any
node. UI disabling and REST checks are not a security boundary, and agents must
follow the same path as humans.

## Decision

Locked content is removed from the collaborative Yjs document and stored as
server-owned sealed content in Postgres, encrypted with the document key. The
Yjs document contains only a read-only placeholder with the stable block id.

Unlock and content changes go through a policy-checked REST command. A human
does not edit a sealed block in place; an authorised actor unlocks it, the
server materialises the content back into Yjs, and normal collaboration resumes.
Agents use the same endpoints and cannot bypass the policy service.

Authoritative policy and lock state live in Postgres, keyed by block id. The
editor fetches policy hints for badges and disabled UI, but those hints are
never trusted.

## Consequences

- A forged Yjs update has no locked content to change.
- Locking is content integrity, not confidentiality: readers can still see and
  copy rendered content.
- Sealed blocks are not collaboratively editable until unlocked; that is the
  deliberate trade-off.
- Seal, unseal, and edit are sagas across Postgres and the live Yjs room; there
  is no distributed transaction.
- Block ids, comments, and history must stay stable across seal/unseal.
- Deleting or moving the placeholder is a UX/structural problem, not a content
  breach, unless a structural guard is added.
- Lock state must be respected by history restore and by agent tools.

## References

- ADR 0001
- Design discussion, 2026-12-04/05
