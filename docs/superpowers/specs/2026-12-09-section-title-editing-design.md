# Inline section-title editing — design

## Intent and why

Section titles are the first thing a reader sees in a FlowDoc, but today only
the unbound tree owner can change one, and only from the outline menu. Editors
who own the section content have to ask an owner for a title correction. That
is the wrong permission boundary: changing a title is part of writing the
section, not part of restructuring the tree.

This design adds inline title editing for anyone with content **write** access
to the section, while keeping structural rename/move/add/remove owner-only.

## Goals

- Edit a section title inline from the section heading.
- Authorize the edit with the existing content-write capability (`write` on the
  section's content document, which maps to the tree `edit` capability), not
  with tree-owner authority.
- Keep structural operations (`PATCH .../tree/nodes/:nodeId`, add, move,
  remove) owner-only.
- Keep the tree version, `If-Match`, history, SSE events, and acceptance
  invalidation as the single source of truth.
- Do not remount live section editors when only a title changes.

## Non-goals

- Changing the document title or a bare root container title. Those remain
  owner-only through the existing tree rename flow.
- A new role, grant type, or title-specific capability. The existing
  `write`/`edit` capability is the boundary.
- Rich text, localized label objects, title history UI, or title templates.
- Changing review digests or the section-label storage format.

## Anti-goals

- A second label mutation path with its own version or event stream.
- Title edits granting any structural authority.
- Silent last-write-wins or a title edit that loses a concurrent structural
  change.
- Remounting every live editor because a heading changed.

## Constraints

- `document_nodes.label` is plain text. It is non-empty, NFC-normalized,
  control-character-free, and at most 256 UTF-8 bytes.
- Tree mutations are optimistic-concurrency controlled by
  `If-Match: "tree-<n>"` and a `treeVersion` conflict is a 409.
- The section digest includes the section label (`section-digest.ts`), so a
  title change invalidates section and tree acceptance exactly as an owner
  rename does.
- Title edits must not close content rooms: the content document and its Yjs
  state are unchanged.
- Existing authorization, route-coverage, OpenAPI, and capability-audit
  requirements apply to the new route.

## Current state

- `PATCH /api/documents/:treeId/tree/nodes/:nodeId` is the only label update.
  `authorizeOwner` requires the unbound tree-wide owner, and `renameTreeNode`
  calls `transact`, which reasserts owner authority before and after the tree
  row lock.
- The section heading in `TreePage` renders `node.label` as an `<h2>`/`<h3>`
  with no edit affordance. The outline menu rename is owner-only.
- Any tree event refreshes the snapshot, and the live `SectionEditor` key
  includes `snapshot.treeVersion`, so every rename remounts every live section
  editor.
- `tree.node.renamed` is already the event for a label change and history
  already records renames.

## Approach

Use one transactional mutation path, with a second authority check and a
label-only flag.

### API

```
PATCH /api/documents/:contentDocumentId/section-title
If-Match: "tree-<treeVersion>"
{ "label": "New section title" }

200 { treeVersion, node }
```

The path is scoped to the **section content document**, not the tree. That is
what makes the authorization precise: `requireDocumentAccess(req,
contentDocumentId, 'write')` uses the existing content/tree-grant resolution and
maps `write` to the tree `edit` capability. The route then resolves the owning
node from `document_nodes.content_document_id`; a content document with no
attached node is a 404.

The route validates `label` with the same rules as the existing authoring route
and requires `If-Match`. It returns the updated visible node and the new tree
version.

### Server authority and transaction

- Add a section-title authority to the authoring transaction:
  - Before the lock, the route has already authorized `write` on the content
    document.
  - After the tree row lock and row load, re-resolve the target node's
    capabilities from the locked rows and the caller's tree claims, and require
    `edit`. This closes the time-of-check/time-of-use gap and prevents a
    section-scoped editor from editing another section.
  - The transaction verifies that the node still maps to the authorized
    `contentDocumentId`; if not, it fails closed with a 409/404 rather than
    editing a reattached node.
- Parameterize `transact`/`loadLockedTree` with an authority callback. The
  existing owner commands keep the owner authority; the title command uses the
  section-editor authority. The tree row lock and version check are unchanged.
- Share the label-update implementation between owner rename and title edit:
  policy rename check, no-op detection, history reservation, label update,
  section/tree acceptance invalidation, and a `tree.node.renamed` event.
- Add `labelOnly: true` to the title event. Owner rename keeps emitting the
  event without that flag.
- Title edits skip content-room invalidation. Owner rename keeps its current
  room-invalidation behavior. A label change does not change a content room;
  skipping invalidation for the title path is what lets the client stay
  mounted.

### Client

- Add `updateSectionTitle(contentDocumentId, label, treeVersion)` to the tree
  API client, using the existing `If-Match` helper.
- Render an edit pencil next to the section heading when
  `node.capabilities.edit === true` and the section has a content document.
  Clicking swaps the heading text for a single-line input with Save/Cancel
  behavior:
  - Enter or blur saves; Escape cancels.
  - Trim the value; an empty title is rejected locally.
  - Keep the input open on a server error so the writer can correct it.
  - On 409/428, refresh the tree and show the existing conflict message.
- The root bare container (`contentDocumentId === null`) gets no inline editor;
  its title remains owner-only.
- Add a `structuralRevision` counter to `TreePage`. The live `SectionEditor`
  and `SectionPreview` keys use
  `contentDocumentId:structuralRevision:contentRevision` instead of
  `treeVersion`.
- On a `tree.node.renamed` event with `labelOnly: true`, refresh the snapshot
  but do **not** increment `structuralRevision`. Every other tree event
  increments it and refreshes as today. An owner rename therefore still
  remounts; a title edit updates the heading in place.

### Events and history

- Reuse `tree.node.renamed` with `label`, `previousLabel`, and `labelOnly`.
- History continues to show the change as a rename; no new history type.
- Section and tree acceptance are invalidated because the label is part of the
  section digest.
- The title event is delivered on the same SSE stream and is subject to the
  same recipient filtering.

## Permission matrix

| Caller | Inline title | Structural rename/move/add/remove |
|---|---|---|
| Viewer / commenter / reviewer | No | No |
| Section editor (`write`/`edit` on that section) | Yes, that section only | No |
| Tree-wide editor | Yes, sections they can edit | No |
| Unbound tree owner | Yes | Yes |

## Testing

- Route authorization: section editor succeeds; viewer/commenter fail; a
  section-scoped editor cannot edit another section; structural authoring
  remains owner-only.
- Label rules: empty, control characters, and over-256-byte labels fail.
- Concurrency: missing `If-Match` is 428; a stale version is 409 and no label is
  written.
- Transaction: label update bumps `treeVersion`, writes a history snapshot,
  emits `tree.node.renamed` with `labelOnly: true`, invalidates section/tree
  acceptance, and does not close content rooms.
- Client: inline edit saves, cancel reverts, empty is rejected, conflict shows
  the refresh message, viewer sees no edit control, and a `labelOnly` rename
  event does not remount the live editor while a structural event does.
- Contract: OpenAPI path/schema, capability audit, and runtime route-coverage
  entries.

## Risks

| Risk | Mitigation |
|---|---|
| Time-of-check/time-of-use on section authority | Re-resolve node capabilities after the tree row lock; verify the node still maps to the authorized content document. |
| Title edit remounts live editors | Server skips room invalidation for label-only edits; client keys editors on structural revision; event carries `labelOnly: true`. |
| Two label mutation paths drift | Share the label-update implementation and event/history code between owner rename and title edit. |
| Approval invalidation surprises writers | A title is part of the section digest; the existing invalidation behavior is preserved and tested. |
| Root/container title ambiguity | Inline editing is only offered when a section has a content document; bare root titles stay owner-only. |

## Decisions left to the builder

- The exact pencil/button styling and whether the heading itself is clickable
  in addition to the button.
- The exact conflict copy.
- Whether `labelOnly` is named that or another internal event flag.
