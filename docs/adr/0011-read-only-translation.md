# ADR 0011: Translation as a read-only cached block projection

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0005, ADR 0013

## Context

A document may need side-by-side translation, but two languages have different
text. Writing the target into the source Yjs document would create a merge
problem and couple the source to one target.

## Decision

Ship translation as a server-owned, read-only projection of top-level blocks:

- `document_translations` stores `language`, `source_hash`, `source_language`,
  `provider`, and `[{blockId, markdown}]`.
- No translated text enters the source Yjs document.
- `POST /api/documents/:id/translations/:language` translates only changed
  blocks; `GET` returns the cached snapshot.
- The React package exposes `TranslationAdapter`,
  `createHttpTranslationAdapter`, `TranslationPane`, and
  `SideBySideTranslation`.
- The sandbox adds a side-by-side toggle and an Arabic RTL pane.
- Editable translated documents are gated on a conflict policy: source-of-truth
  with target suggestions, per-language documents with manual merge, or
  CRDT-per-language with translation as a proposal.

## Consequences

- Reordering blocks does not re-translate them because the cache keys on block
  id.
- Changing provider or source language invalidates cleanly through the source
  hash.
- A cached snapshot can be stale until the next change or manual refresh.
- Only the latest projection is stored, not translation history.
- A failed provider call leaves the previous snapshot intact.
- Production providers need cost controls, rate limits, and key management.

## References

- `docs/DECISION_LOG.md` D19
- `docs/PLATFORM.md` translation roadmap
- `docs/TRANSLATION.md`
