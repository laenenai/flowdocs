# Full-document edit mode over one socket — design

Date: 2026-12-09
Status: proposed for approval

## Intent

The continuous reader currently opens exactly one live editor and keeps every
other section as a read-only Markdown preview. That makes browsing safe but
means an editor cannot see the whole FlowDoc the way they will edit it, and
another user's inactive sections update only after a save.

The product decision is now: **show the document in edit mode wherever the
viewer may edit an unlocked section**, while keeping the page to **one
WebSocket connection**. Editors are mounted for sections near the viewport, not
for every section in a large FlowDoc.

## Goals

- Render every editable, unlocked section in the viewport as the real
  collaborative editor, with no Edit/Done toggle.
- Keep one Hocuspocus WebSocket per page. Multiple document providers share it.
- Mint one tree-scoped collaboration token per page, not one per section.
- Keep off-screen sections as previews and upgrade them to live editors as they
  scroll near the viewport; release far-away editors.
- Preserve comments: a section with comment rights but no edit rights still
  shows a read-only live editor when near the viewport.
- Keep read-only/locked sections as previews (or read-only editors) and keep
  their save-time refresh behaviour.
- Keep the navigator, review rail, history, members, mentions, commands, and
  server `authoring` hints working as they do today.

## Non-goals

- Editing every section simultaneously in memory.
- Changing the section storage model, tree schema, or review engine.
- Removing the existing content-change preview stream; it still serves
  locked/read-only sections.
- Replacing the editor package or the Hocuspocus server.

## Approaches considered

### A. One editor per section, one socket each (current-plus)

Mount every editable section as an editor, each with its own WebSocket.

- Good: simplest client change; no server fencing changes.
- Bad: one socket and token per section; exactly the problem raised.

### B. One shared socket, lazy editors per viewport (chosen)

One page-level `HocuspocusProviderWebsocket`, one tree-scoped token, and
editors mounted only for sections near the viewport.

- Good: one socket per tab, bounded editor memory, full edit-mode feel where
  the reader is looking.
- Cost: our tree-generation invalidator currently assumes one document per
  socket; it must track admissions per `(socket, document)`. The token becomes
  tree-scoped rather than room-scoped.

### C. A few visible editors, one socket each

Lazy-mount 2–4 visible sections, each with its own socket.

- Good: no server fencing or token changes.
- Bad: still several sockets, and the count varies with viewport size. It does
  not satisfy the one-socket requirement.

## Decisions

1. **One page socket.** `TreePage` creates the socket with
   `useCollaborationSocket(collabUrl)` and passes it to every editor.
2. **One tree-scoped token.** Add a tree-wide mode to `/bff/collab-token`. The
   token carries the verified tree grant with **no `DocumentID` binding**, so
   every section provider on the socket authenticates with the same token. The
   server still resolves each content document to its tree and checks the grant
   per document.
3. **Lazy live slots.** A new `useNearViewport` hook reports sections within a
   generous margin (roughly one viewport above and below). Editable sections
   in that set render `SectionEditor`; others render `SectionPreview`. The
   focused section stays mounted even if it leaves the margin.
4. **Edit / comment / preview rule** per section:
   - `capabilities.edit === true` and not section-locked → live editable
     editor.
   - otherwise `capabilities.comment === true` → live read-only editor (the
     editor still provides comments).
   - otherwise → static preview.
   The server remains authoritative: if it sets the collab connection
   read-only, the editor shows the server's state.
5. **Focus, not activation.** `focusedId` is set by clicking a section, its
   outline row, or by the scroll-spy. It drives the outline `aria-current` and
   the HistoryPanel's content document. It no longer swaps an editor.
   `visibleId` remains the subtle scroll-spy highlight.
6. **Keep the preview refresh stream.** Locked/read-only sections still use
   `/api/content-events`; a pause refresh updates them in place.

## Architecture

### Page configuration and socket

- Add a small `useAppConfig` hook (or a page-level fetch) so `TreePage` calls
  `getAppConfig()` once instead of every `SectionEditor` doing it.
- `TreePage`:
  ```ts
  const config = useAppConfig();
  const socket = useCollaborationSocket(config?.collabUrl ?? '');
  const token = useTreeCollabToken(snapshot.documentId);
  ```
- `SectionEditor` gains optional `collabUrl`, `collaborationSocket`,
  `accessToken`, and `refreshAccessToken` props. When supplied it must not
  fetch the config or mint a per-section token. Its existing self-contained
  mode remains for other hosts and tests.
- All live section editors share the socket and the tree token.

### Tree-scoped collaboration token

- `GET /bff/collab-token?documentId=<treeId>&scope=tree`:
  - verify the requested id is a tree in the session's scope, exactly as the
    current handler does;
  - derive the tree grant from the verified metadata;
  - sign with `Bucket`, `Prefix`, `Role`, `TreeGrants: [grant]`, and
    `DocumentID: ""`.
- Existing per-document behaviour stays the default when `scope` is absent.
- Server side, `authenticateConnection` already accepts a token with no
  `DocumentID`; `authorizeCurrentTreeContent` resolves each content document to
  its tree and applies the grant. No new authorization bypass.
- The token is short-lived and refreshed on the same schedule. A page refresh
  mints a new one.

### Server admission fencing

The invalidator currently keys `admissions` by `connectionId` (the socket id)
and assumes one document per socket. With one socket carrying several document
providers, `trackAdmission` must key by `(connectionId, documentId)`.

Changes:
- `trackAdmission` stores one entry per `(connectionId, documentId)`. It must
  no longer call `releaseConnection(connectionId)` before inserting; that would
  drop another document on the same socket.
- `assertUpdateAllowed(connectionId, documentId)` checks that document's
  admission.
- `releaseConnection(connectionId, documentId?)`: with a document id, release
  only that document (per-document `onDisconnect`); with no document id,
  release every document for the socket (socket teardown).
- Token-expiry timers close only that document's connection
  (`server.closeConnections(documentId)`), not the whole socket. A tree-wide
  token means all admissions normally expire together, but per-document
  release keeps the model honest.
- `closeDocumentOnce`/tree invalidation already closes rooms by document id;
  it stays the same.
- `connected` and `beforeHandleMessage` pass `documentName` to
  `assertUpdateAllowed`.
- `connectionClosers` becomes per `(connectionId, documentId)` or is replaced
  by the document close path above. Do not let one document's disconnect delete
  the closer used by another document on the same socket.

### Lazy live slots

- `useNearViewport(nodeIds, {rootMargin: '100% 0px'})` returns a `Set<string>`.
  It observes the section elements that already exist for the scroll-spy, or
  adds its own refs if that is cleaner.
- `liveIds = nearViewport ∪ {focusedId}` filtered to sections that are
  editable or commentable.
- Rendering:
  ```tsx
  const live = liveIds.has(node.id) && node.contentDocumentId !== null;
  live ? (
    <SectionEditor
      collaborationSocket={socket}
      accessToken={token}
      collabUrl={config.collabUrl}
      refreshAccessToken={refresh}
      documentId={snapshot.documentId}
      contentDocumentId={node.contentDocumentId}
      readOnly={!canEdit}
      canComment={canComment}
      ...
    />
  ) : (
    <SectionPreview revision={contentRevisions[node.contentDocumentId] ?? 0} ... />
  )
  ```
- The editor keeps the existing key
  `contentDocumentId:treeVersion:contentRevision` so structural changes still
  remount safely.
- Swap previews for editors only after the editor reports a usable session?
  The editor already renders its own “Connecting…” state; keep that initial
  state bounded. If it causes visible churn, render the preview until the
  editor's first sync and then reveal it.

### Focus, outline, and history

- `focusedId` is the selected section for the navigator and history.
- Clicking a section body/heading or an outline row sets `focusedId` and
  scrolls when the click came from the outline.
- Scroll-spy updates `visibleId`; it may also update `focusedId` when the
  current focus has left the viewport, but it never unmounts an editor.
- `HistoryPanel` binds to `focusedNode.contentDocumentId`.
- The section header loses the Edit/Done controls. A small “Read-only” or
  “Locked” indicator may be shown when applicable; review status chips remain.

### Locked sections

- Treat `capabilities.edit === false` as not editable. Render a read-only live
  editor only when comment rights exist; otherwise preview.
- If the review projection reports locked blocks for a section, render that
  section read-only and show the existing lock/status information. The server
  remains the final authority for any write.
- Block-level locks are not redesigned here; the editor package's existing
  section policy and the server's write authorization still apply.

## Testing

- Server invalidator: two admissions on one socket are independent; releasing
  one leaves the other; expiring one closes only its document; a tree
  invalidation fences all documents in that tree.
- Server auth: a tree-scoped token authorizes two different content documents
  in the same tree; a section-scoped grant still limits capabilities; a token
  for a different tree is rejected.
- BFF: `scope=tree` mints a token with an empty `DocumentID` and the verified
  grant; non-tree ids are rejected; the default per-document mode is unchanged.
- Client hooks: near-viewport membership; editors mount/unmount as sections
  enter and leave; the focused section stays mounted.
- Page: one `useCollaborationSocket` call, one token request; editable sections
  near the viewport render editors; far sections render previews; locked
  sections render read-only; comment-only sections render a read-only editor.
- Browser proof: two identities, one page each. Assert the browser opened
  exactly one collaboration WebSocket per tab, both users see live edits in a
  visible section, and an off-screen section is still a preview until scrolled
  into view.

## Risks

- **Multiplexed-socket bookkeeping** is the main risk. The invalidator,
  disconnect cleanup, token refresh, and room closing all currently assume one
  document per connection; every call site must pass the document id.
- **Token broadening**: the tree-scoped token can open any section room in the
  tree. The grant already permits that tree-wide; the token is short-lived and
  still capability-checked per document.
- **Editor memory** grows with the number of mounted editors. The viewport
  margin bounds it; the focused editor is retained.
- **Visible swap churn** when scrolling across many sections. A generous margin
  and a “keep mounted for a short grace period” refinement can smooth it if the
  proof shows churn.
- **Multiple editor toolbars/comments** appear per visible editor; only the
  active selection shows a floating toolbar. Verify there is no cross-editor
  focus leakage.
