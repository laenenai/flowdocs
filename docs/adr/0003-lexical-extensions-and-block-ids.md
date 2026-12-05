# ADR 0003: Lexical extension path and stable block addressing

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0004, ADR 0005, ADR 0008

## Context

The editor needs stable block identity for safe agent edits, a comments mark
model, and a path that will not require a second editor rewrite. Lexical’s
stable v1 API and its extension API differ in both composition and node
metadata.

## Decision

Use Lexical’s experimental extension path:

- `LexicalExtensionComposer`
- `CollaborationPluginV2__EXPERIMENTAL`
- `BlockIdExtension`
- `MarkStateExtension`

Expose stable public props from `@lexical-collab/react` (`documentId`,
`collabUrl`, `user`, etc.) so the experimental types stay behind the wrapper.
Pin exact Lexical versions. Register the same extension set in the server’s
headless editor.

Agents and the API address blocks by stable `blockId`, never by array index.
The MCP surface does not expose positional indexes as an editing key.

## Consequences

- Block IDs survive edits, moves, history restore, and agent operations.
- Comments can key on mark IDs without a parallel identity scheme.
- Experimental API churn is contained by the package boundary and conformance
  tests.
- Documents created before block IDs, or malformed imports, may need
  positional or derived IDs on load; the API exposes the resulting IDs.
- An initial block ID may be deterministic across newly created documents. It
  is unique within each document, which is the API’s contract, but not a global
  identifier.

## References

- `docs/DECISION_LOG.md` D2, D4
- `docs/superpowers/specs/2026-12-04-lexical-hocuspocus-postgres-sandbox-design.md`
