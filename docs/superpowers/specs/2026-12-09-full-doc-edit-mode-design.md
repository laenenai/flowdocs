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
- Keep read-only sections as previews or read-only editors; a section with
  locked blocks stays editable where its unlocked blocks are, and read-only
  sections keep their save-time refresh behaviour.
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
   token is signed with the verified tree's bucket, `Prefix:
   .flowdoc-tree/<treeId>/`, the grant role, `TreeGrants: [grant]`, and
   `DocumentID: ""`. The narrowed prefix is the security boundary: it admits
   exactly that tree's section content documents and refuses unrelated
   documents and tree-container rooms. The server still resolves each content
   document to its tree and checks the grant per document.
3. **Lazy live slots.** A new `useNearViewport` hook reports sections within a
   generous margin (roughly one viewport above and below). Editable sections
   in that set render `SectionEditor`; others render `SectionPreview`. The
   focused section stays mounted even if it leaves the margin.
4. **Edit / comment / preview rule** per section:
   - `capabilities.edit === true` → live editable editor. Locked blocks inside
     it stay read-only while unlocked blocks remain editable (see “Locked
     sections and blocks”).
   - otherwise `capabilities.comment === true` → live read-only editor (the
     editor still provides comments).
   - otherwise → static preview.
   The editor's `readOnly` prop is derived from the page's capabilities. The
   server independently enforces read-only and rejects writes, but the provider
   does not expose a server read-only verdict to the UI, so a projection/server
   race surfaces as a rejected write rather than a UI state change.
5. **Focus, not activation.** `focusedId` is set by clicking a live editor, an
   outline row, or by the scroll-spy. It drives the outline `aria-current` and
   the HistoryPanel's content document. It no longer swaps an editor.
   `visibleId` remains the subtle scroll-spy highlight.
6. **Keep the preview refresh stream.** Sections rendered as previews still use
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
  `accessToken`, `refreshAccessToken`, `blocks`, and `sections` props. When
  supplied it must not fetch the config or mint a per-section token. It forwards
  `blocks`/`sections` to `CollaborativeEditor`; its existing self-contained mode
  remains for other hosts and tests.
- `TreePage` derives each live section's `BlockPolicyMap` from the review
  requirements it already loads.
- All live section editors share the socket and the tree token.

### Tree-scoped collaboration token

- `GET /bff/collab-token?documentId=<treeId>&scope=tree`:
  - verify the requested id is a tree in the session's scope, exactly as the
    current handler does;
  - derive the tree grant from the verified metadata;
  - sign with `Bucket: grant.Bucket`, `Prefix:
    .flowdoc-tree/<treeId>/`, `Role: grant.Role`, `TreeGrants: [grant]`, and
    `DocumentID: ""`.
- `grant.Prefix` is the bucket-wide prefix (often `""`), so it must **not** be
  copied into the top-level token scope. The literal
  `.flowdoc-tree/<treeId>/` prefix is what keeps a no-`DocumentID` token from
  opening ordinary documents or a tree-container room. The grant itself keeps
  its own prefix; `authorizeCurrentTreeContent` only applies it to content
  documents that resolve to that tree.
- Existing per-document behaviour stays the default when `scope` is absent.
- Server side, `authenticateConnection` accepts a token with no `DocumentID`;
  `assertClaimsAccess` then requires the located document key to start with the
  token prefix, and `authorizeCurrentTreeContent` resolves each content document
  to its tree and applies the grant. Ordinary documents and tree-container
  rooms fail the prefix check. No new authorization bypass.
- The token is short-lived and refreshed on the same schedule. A page refresh
  mints a new one; every provider on the socket shares it.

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
- Token-expiry timers evict only the expired socket's connection for that
  document, through the per-`(connectionId, documentId)` closer. They must not
  call `server.closeConnections(documentId)`, which closes every collaborator
  in the room. A tree-wide token means one user's admissions normally expire
  together, but each document is still closed through its own closer.
- `closeDocumentOnce`/tree invalidation still closes rooms by document id; that
  is a structural invalidation, not an identity expiry, and stays room-wide.
- `connected` and `beforeHandleMessage` pass `documentName` to
  `assertUpdateAllowed`.
- `connectionClosers` is keyed by `(connectionId, documentId)`. Disconnecting
  one document deletes only that closer; socket teardown deletes every closer
  for the socket.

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
- Track content revisions in a `Record<contentDocumentId, number>` rather than
  one page-level counter. A restore or pause refresh for one section bumps only
  that section's revision, so it cannot remount every live editor. The editor
  key becomes `contentDocumentId:treeVersion:contentRevisions[id] ?? 0`; the
  structural `treeVersion` still remounts everything when the tree changes.
- Swap previews for editors only after the editor reports a usable session?
  The editor already renders its own “Connecting…” state; keep that initial
  state bounded. If it causes visible churn, render the preview until the
  editor's first sync and then reveal it.

### Preview content events

`useContentEvents` currently names every content document in one request, and
the BFF rejects more than fifty. Keep the SSE stream but pass only the content
documents currently rendered as previews near the viewport. Live editors already
receive their updates over Hocuspocus, and an off-screen preview fetches fresh
Markdown when it next enters the viewport, so neither needs an event
subscription. This keeps the request bounded by viewport size instead of FlowDoc
size. If an off-screen preview is retained after scrolling away, re-run its
fetch when it re-enters the viewport so it cannot come back stale.

### Focus, outline, and history

- `focusedId` is the selected section for the navigator and history.
- Clicking a live editor's body or an outline row sets `focusedId`; an outline
  click also scrolls.
- A read-only, non-commentable section can be focused from the outline. That
  updates history but does not mount an editor, and its static preview body is
  not itself a focus target.
- Scroll-spy updates `visibleId`; it may also update `focusedId` when the
  current focus has left the viewport, but it never unmounts an editor.
- `HistoryPanel` binds to `focusedNode.contentDocumentId`.
- The section header loses the Edit/Done controls. A small “Read-only” or
  “Locked” indicator may be shown when applicable; review status chips remain.

### Locked sections and blocks

The product decision is **per-block editing**: a section the viewer may write
stays an editable live editor even when some of its blocks are locked. Unlocked
blocks remain editable; locked blocks are read-only.

- `TreePage` builds a `BlockPolicyMap` for each section from
  `requirements.sections[].blocks[]`, keyed by `blockId`, carrying the block's
  localized label and its `locked` flag. The requirements projection already
  refreshes over the tree event stream.
- `SectionEditor` accepts optional `blocks` (and `sections`) props and forwards
  them to `CollaborativeEditor`. `SectionPolicyPlugin` already rejects mutations
  when the targeted block is locked, so no editor-package change is required.
- Section content documents are flat: their blocks are root children with no
  `SectionNode` wrapper. The block map is therefore the operative policy and a
  section map is not needed to enforce locks.
- `readOnly` stays `!capabilities.edit`. A section with edit rights and some
  locked blocks is not read-only; only the locked blocks are.
- A section with `capabilities.edit === false` renders a read-only editor when
  `capabilities.comment === true`, otherwise a preview.
- Block locks are enforced by the editor plugin, not by the collaboration
  server, which still authorizes writes per section. A client that bypasses the
  plugin could still write a locked block; adding a server-side block check is a
  follow-up, not part of this change.

## Testing

- Server invalidator: two admissions on one socket are independent; releasing
  one leaves the other; expiring one closes only its document; a tree
  invalidation fences all documents in that tree.
- Server auth: a tree-scoped token authorizes two different content documents
  in the same tree; an ordinary document and a tree-container room are refused
  by the narrowed prefix; a section-scoped grant still limits capabilities; a
  token for a different tree is rejected.
- BFF: `scope=tree` mints a token with an empty `DocumentID`, the
  `.flowdoc-tree/<treeId>/` prefix, and the verified grant; non-tree ids are
  rejected; the default per-document mode is unchanged.
- Client hooks: near-viewport membership; editors mount/unmount as sections
  enter and leave; the focused section stays mounted; the content-event request
  stays bounded by the preview set, not the section count.
- Page: one `useCollaborationSocket` call, one token request; editable sections
  near the viewport render editors; far sections render previews; comment-only
  sections render a read-only editor; an outline click focuses a read-only
  preview without mounting an editor.
- Page block policy: a section with edit rights and one locked block renders an
  editor; a mutation in the locked block is rejected by the plugin while an
  unlocked block accepts edits; a section without edit rights renders read-only.
- Browser proof: two identities, one page each. Assert the browser opened
  exactly one collaboration WebSocket per tab, both users see live edits in a
  visible section, an off-screen section is still a preview until scrolled into
  view, and an unlocked block is editable beside a locked block.

## Risks

- **Multiplexed-socket bookkeeping** is the main risk. The invalidator,
  disconnect cleanup, token refresh, and room closing all currently assume one
  document per connection; every call site must pass the document id.
- **Token broadening**: the tree-scoped token can open any section room in the
  tree. The narrowed `.flowdoc-tree/<treeId>/` prefix keeps it out of unrelated
  documents and tree-container rooms; the grant already permits that tree-wide,
  and the token is short-lived and still capability-checked per document.
- **Block-lock drift**: lock state reaches the editor through the requirements
  projection and is applied client-side. If a lock change has not refreshed
  yet, the editor may briefly allow a block the review panel just locked; the
  server remains the final authority for section writes. Refresh the block map
  on the same tree event that refreshes the review panel.
- **Editor memory** grows with the number of mounted editors. The viewport
  margin bounds it; the focused editor is retained.
- **Visible swap churn** when scrolling across many sections. A generous margin
  and a “keep mounted for a short grace period” refinement can smooth it if the
  proof shows churn.
- **Multiple editor toolbars/comments** appear per visible editor; only the
  active selection shows a floating toolbar. Verify there is no cross-editor
  focus leakage.
