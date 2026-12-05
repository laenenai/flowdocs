# ADR 0014: Host anchors and image annotations stay host-owned

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0005, ADR 0013

## Context

Hosts need to reference their own objects inside a document — a ticket, a
customer, a record — and attach comments to a point on an image. Storing host
payloads, tokens, or signed URLs in the document would make it non-portable and
leak credentials into exports and history.

## Decision

Use one generic `host-anchor` node with inline and block presentation:

```json
{"type": "host-anchor", "version": 1,
 "anchorType": "ticket", "ref": "TICKET-1042",
 "label": "TICKET-1042", "display": "inline"}
```

The host supplies a `create` function and a React `render` component. The
editor stores only `anchorType`, `ref`, `label`, and `display`. The host
renderer owns resolution and authorization; the FlowDoc server never fetches
host data.

Refs are untrusted input: length/type validation, allowlisted anchor types, no
arbitrary URL fetch, no tokens or signed URLs in the document. Markdown export
is label-only by default; `exportRefs: true` opts into an internal `anchor:`
scheme. Changing `display` replaces the node.

Image comments gain an optional anchor `{kind: 'image', assetId, x, y}` with
`x`/`y` normalized to 0..1 and validated against the document’s asset. Pins
render at percentage coordinates and survive resize/reload. Viewers see pins
but cannot add them without comment capability.

## Consequences

- The document remains a thin, portable artifact.
- Host authorization and data shape stay in the host.
- A broken or slow host renderer needs an error boundary and label fallback.
- There are no real-time host-object subscriptions inside the editor.
- Rectangular image regions and two-way anchor translation are later work.
- Markdown exports omit refs by default, so they do not leak internal
  identifiers.

## References

- `docs/superpowers/specs/2026-12-04-host-anchors-images-annotations-design.md`
- `docs/SECURITY.md` §6
