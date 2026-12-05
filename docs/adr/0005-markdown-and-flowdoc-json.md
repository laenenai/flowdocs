# ADR 0005: Markdown for agents, FlowDoc JSON for fidelity

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0003, ADR 0015, ADR 0017

## Context

Agents and humans need a low-friction interchange format, but the editor’s
document state contains block IDs, custom nodes, images, anchors, and comment
marks that Markdown cannot represent. The Yjs state remains the live source of
truth.

## Decision

Use `@lexical/mdast` (CommonMark + GFM) for document and block Markdown
import/export. Agents read and write Markdown; block exports preserve heading,
list, and table syntax.

Keep the full Lexical state as the fidelity representation. A future `.flowdoc`
container (ADR 0017) carries the serialized Lexical document, custom nodes, and
metadata for backup, portability, and templates. Markdown is the lossy
interchange path, not the archive.

## Consequences

- LLM tools get a familiar, text-native format with GFM tables.
- Markdown remains lossy for underline, colours, merged cells, column widths,
  host anchors beyond their labels, and editor-only state.
- FlowDoc JSON/zip is the authoritative export when fidelity matters.
- `@lexical/mdast` is experimental; block export uses a selection covering the
  block because `$convertToMarkdownString(node)` exports only the node’s
  children. This is covered by the MCP smoke test.

## References

- `docs/DECISION_LOG.md` D5
- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
