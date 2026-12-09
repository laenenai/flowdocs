# Editor guide

`flowdoc` exports a reusable Lexical + Yjs editor. It owns the editor session —
Y.Doc, Hocuspocus provider, awareness, cursors, toolbar, presence, block gutter,
and optional comments/translation UI. It does **not** create documents, mint
tokens, own routing, or fetch a document list.

```tsx
import {CollaborativeEditor} from 'flowdoc';

<CollaborativeEditor
  documentId={documentId}
  collabUrl="wss://collab.example.com"
  accessToken={token}
  user={{id: 'alice', name: 'Alice', color: '#2563eb'}}
/>;
```

The package is ESM-only, includes TypeScript declarations, and imports its CSS.
If your bundler needs an explicit entry, import `flowdoc/styles.css`.

## Props

### Core props

| Prop | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `documentId` | `string` | yes | — | Hocuspocus room name. Use the FlowDoc document UUID. |
| `collabUrl` | `string` | yes | — | WebSocket URL of the Hocuspocus server, for example `ws://localhost:1234` or `wss://collab.example.com`. |
| `user` | `CollaborativeUser` | yes | — | `{id?, name, color}`. `id` is the stable actor id for history attribution and defaults to `name`. `color` drives the presence chip and remote cursor. |
| `accessToken` | `string` | no | dev fallback | Signed document-scoped JWT sent to Hocuspocus as the provider token. Production hosts must supply it. In `AUTH_MODE=dev` an omitted token falls back to the dev actor. A changed value is sent over the live connection. |
| `refreshAccessToken` | `() => Promise<string \| null \| undefined>` | no | — | Called when the server rejects the collaboration token (expired or revoked). Return a freshly minted JWT; the editor re-authenticates over the live connection without recreating the provider or resyncing the document. Retries are bounded. |
| `placeholder` | `string` | no | `"Start writing…"` | Shown while the document is empty. |
| `className` | `string` | no | — | Extra class name(s) on the package's outer element. |
| `onStatusChange` | `(status: EditorStatus) => void` | no | — | Called when the connection status changes: `connecting`, `connected`, `disconnected`, or `unauthorized`. |
| `onError` | `(error: Error) => void` | no | — | Connection and provider errors. |
| `onDocumentChange` | `() => void` | no | — | Called 800 ms after the last **content** change. Selection-only updates are ignored. Useful for refreshing derived data such as a translation. |
| `readOnly` | `boolean` | no | `false` | Host-level view-only flag. Hides anchor/image insertion and passes `readOnly` to host anchor renderers. The server remains the enforcement point. |
| `showBlockGutter` | `boolean` | no | `true` | Show the left block controls and the right status lane. |
| `debug` | `boolean` | no | `false` | Show the developer debug panel. |
| `sections` | `SectionPolicyMap` | no | — | Editor-facing section policy from the requirements projection. Omit for flat schema-1 documents. |
| `blocks` | `BlockPolicyMap` | no | — | Editor-facing block lock/instruction state. Only meaningful with `sections`. |

### Token lifetime

`accessToken` is verified when the collaboration connection is established. An
open connection keeps the role and section grants it authenticated with; REST
calls made by the host are verified separately and start returning `401` when
the JWT expires. The editor does not run its own refresh timer, but it refreshes
a rejected token in place:

- Pass a `refreshAccessToken` callback that mints a fresh JWT. When the server
  rejects the token, the editor calls it and sends the result over the live
  Hocuspocus connection (`provider.sendToken()`). The server re-verifies it in
  its `onTokenSync` hook and updates the connection's claims and read-only
  state. The provider and Y.Doc are not recreated, so unsynced local edits
  survive and the document is not resynced.
- A changed `accessToken` prop is also sent over the live connection instead of
  recreating the provider. Update the bearer token used by any REST adapter at
  the same time.

Refresh attempts are bounded, so a permanently invalid token cannot mint JWTs
forever. If the server rejects the refreshed token during token sync, the editor
treats that close as an authentication failure, shows `unauthorized`, restarts
the sync handshake after the next successful authentication, and retries within
the same bound instead of leaving the badge at `connecting`. Hosts should still
refresh proactively; the Go app SPA re-mints its short-lived token before expiry
minutes. If no `refreshAccessToken` callback is supplied, a reconnect after
expiry fails until the host supplies a new `accessToken`.

While the token is rejected, the connection badge reports `unauthorized`
(“Authentication failed”) even if the socket is still open and retrying. See
[Security — Token lifetime and refresh](SECURITY.md#token-lifetime-and-refresh).

### Optional integrations

| Prop | Type | Default when omitted | What it enables |
| --- | --- | --- | --- |
| `comments` | `CommentsConfig` | no comment UI | Marks, “Add comment”, thread sidebar, replies, resolve/delete. |
| `assets` | `AssetsConfig` | image nodes render as unavailable placeholders | Image upload, authenticated image rendering, lightbox, image annotations. |
| `anchors` | `HostAnchorConfig` | existing anchors render their stored label; insert actions hidden | Insert inline/block host anchors and render host components. |
| `mentions` | `MentionsConfig` | typing `@` stays plain text; stored mentions render labels | A host people picker. |
| `commands` | `CommandsConfig` | built-in `/` commands | Extra host commands; built-ins can be disabled. |

### Translation wrapper

`SideBySideTranslation` accepts every `CollaborativeEditorProps` plus:

| Prop | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `translation` | `TranslationConfig` | yes | — | Adapter, source language, target language, optional language list. Hoist it (module scope or `useMemo`) so its identity is stable. |
| `showLiveToggle` | `boolean` | no | `true` | Show the **Live** checkbox. When hidden, live translation remains enabled. |

The `CollaborativeEditor` itself has no `translation` prop; translation is the
wrapper's concern.

## Integration configs

### Comments

```ts
type CommentsConfig = {
  adapter: CommentsAdapter;
  author: CommentAuthor;          // {id, name, color?}
  canComment?: boolean;           // default true
  pollIntervalMs?: number;        // default 0 (no polling)
};
```

The editor stores only the thread id as a Lexical mark. Bodies, authors,
replies, and resolved state live in the adapter. The bundled
`createHttpCommentsAdapter({baseUrl, headers?, fetch?})` talks to the FlowDoc
comment routes; implement `CommentsAdapter` for any other backend.

```tsx
const comments = {
  adapter: createHttpCommentsAdapter({
    baseUrl: 'https://api.example.com',
    headers: () => ({Authorization: `Bearer ${token}`}),
  }),
  author: {id: 'alice', name: 'Alice', color: '#2563eb'},
  pollIntervalMs: 15000,
};
```

Set `canComment: false` for viewers: existing marks and threads stay visible,
but creation, replies, resolve, and delete actions are hidden. Omit the entire
prop to remove all comment UI.

### Assets

```ts
type AssetsConfig = {
  upload: (file: File) => Promise<AssetSummary>;
  fetch: (assetId: string, variant: 'thumb' | 'medium' | 'full', signal?: AbortSignal) => Promise<Blob>;
  maxBytes?: number; // default 10 MiB
};
```

`upload` posts the original file and returns server metadata. `fetch` downloads
decrypted bytes through the host's authenticated proxy. The editor creates
short-lived object URLs and requests `full` only when the lightbox opens.
Accepted server-side formats are JPEG, PNG, WebP, AVIF, and GIF; SVG is not
accepted.

### Anchors

```ts
type HostAnchorConfig = {
  create: (context: {
    defaultDisplay?: 'inline' | 'block';
    selectedText?: string;
  }) => Promise<HostAnchorPayload | null>;
  render: ComponentType<{
    anchor: HostAnchorPayload;
    readOnly: boolean;
    update: (next: HostAnchorPayload) => void;
    remove: () => void;
  }>;
  maxRefLength?: number;   // default 512
  maxLabelLength?: number; // default 300
  allowedTypes?: string[];
};
```

`HostAnchorPayload` is `{anchorType, ref, label, display}`. The editor stores
only that payload; the host renderer resolves `ref`, owns authorization and
loading, and decides what to display.

### Mentions

```ts
type MentionsConfig = {
  search: (query: string, signal?: AbortSignal) =>
    Promise<MentionCandidate[]> | MentionCandidate[];
  render?: ComponentType<{mention: {id: string; label: string}}>;
  onOpen?: (mention: {id: string; label: string}) => void;
  maxResults?: number; // default 8
};
```

`MentionCandidate` is `{id, label, detail?}`. The document stores only
`{id, label}`. FlowDoc validates both and never calls a host backend. Hoist the
config object so its identity is stable; a new object restarts the search.

### Commands

```ts
type CommandsConfig = {
  items: HostCommand[];          // {id, label, hint?, keywords?, run({insertText})}
  includeBuiltins?: boolean;     // default true
};
```

Host commands are appended to the built-in `/` menu. `insertText` inserts plain
text at the caret, replacing the selected range.

## Features

### Block gutter

The gutter is writer-first. Hover or focus a block to reveal two verbs:

- `+` opens the block-type insert menu.
- `⠿` drags the block.

One status chip sits in the right lane:

- `i` when the block has template instructions,
- a count when it has open notes,
- both when both exist,
- nothing when neither.

Opening the chip shows the instructions, the open notes with **Open in
comments**, and **Move up** / **Move down** for keyboard reordering. While a
block with instructions is focused or empty, its guidance appears as a muted
line under it.

The gutter is a DOM overlay; its controls are not stored in Yjs. Section label,
progress, and lock state live in the section header, not the gutter. Disable the
whole gutter with `showBlockGutter={false}`.

Policy behaviour:

- A locked block keeps `+` (inserting after it is a document write, not a block
  write) but drops the drag handle.
- A section without `write` shows neither verb.
- The status popover remains available for reading instructions and notes.

### Slash commands

Typing `/` at the start of a line, or after a space, opens the command menu.
Built-ins:

| Command | Result |
| --- | --- |
| Paragraph | Paragraph block |
| Heading 1/2/3 | Heading block |
| Quote | Block quote |
| Bullet list | Unordered list |
| Numbered list | Ordered list |
| Check list | Task list |
| Divider | Horizontal rule |
| Table | Table size picker |
| Image | Available when `assets` is configured |
| Host anchor | Available when `anchors` is configured |

The query matches the id, label, and keywords. Arrows move, Enter inserts, and
Escape closes. Built-in block conversion shares its logic with the toolbar, so
the two cannot drift. A command that would change a block the caller cannot
write closes the menu and does nothing.

### Mentions

Typing `@` at the start of a line, or after a space, opens the people picker.
Selecting a candidate inserts an inline `mention` node with the stored `id` and
`label`, followed by a space. Arrow keys, Enter, and Escape are supported.

Mentions live in the document body, so they survive collaboration, history, and
export. They are **not** supported inside comment bodies. Markdown export writes
`@label`; Markdown import yields plain text because an opaque identity must not
be reconstructed from a label.

### Markdown shortcuts

Typing these prefixes converts the current block:

| Prefix | Block |
| --- | --- |
| `# `, `## `, `### ` … | Heading |
| `> ` | Quote |
| `- ` | Bullet list |
| `1. ` | Numbered list |
| `[ ] ` / `[x] ` | Check list |

Code fences are not implemented; code blocks are not a FlowDoc node type.

### Auto-linking

A typed URL becomes a link once it is followed by a separator (whitespace or
punctuation). Email addresses are matched too. Auto-linking only touches the
text the writer is currently editing, so opening an existing approved document
never rewrites its links or changes its digest.

### Link editor

Select text and use the link action, or place the caret inside a link. An inline
popover provides **Apply**, **Open**, **Remove**, and Escape-to-close. It never
uses `window.prompt` and never navigates on its own. The link editor is not
mounted for a read-only editor.

### Divider

Insert a horizontal rule from the `/` menu or the block menu. The server already
supports the `horizontalrule` node; no schema change is needed.

### Tables

Tables are available from the toolbar, the `/` menu, and the block menu.

- **Size picker:** a 1–6 × 1–6 quick grid plus bounded custom inputs, up to
  **50 rows × 12 columns**. The toolbar's table button inserts a 3×3 table in
  one click.
- **Hover insert:** a `+` beside the hovered row and above the hovered column
  inserts a row below / column to the right.
- **Column resize:** drag a cell's right edge. Widths are stored in
  `TableNode.colWidths` and survive collaboration and export.
- **Action bar:** add a row below, add a column to the right, delete the active
  row or column. It stays available for a table selection.
- **Options:** toggle header rows/columns, merge/unmerge cells, freeze the first
  row/column, toggle row striping, set cell alignment and fill, and delete the
  table.
- **Scroll shadows:** CSS-only affordance on the scrollable wrapper.
- Nested tables and drag reordering of rows/columns are not supported.

### Section folding and outline

Template documents with sections show a chevron in each section header.

- Folding keeps the header, required progress, lock state, and a compact block
  count visible.
- Folded content is `hidden`, `inert`, and `aria-hidden`, so it cannot be
  focused or edited.
- If the caret is inside a section that folds, it moves to the next visible
  section, then the previous one, then the root end.
- Fold state is view-only React state for that editor instance. It is never
  written to the document, Yjs, the server projection, or the acceptance digest.
  A fresh load starts unfolded.
- Folding works without `write` capability, including `readOnly`.

When the `sections` policy is present, the top bar also offers **Outline**. It
lists sections in document order with label, block count, and required progress;
highlights the section containing the selection; toggles folds; and navigates to
a section. In editable mode it places the caret in the section's first block; in
read-only mode it focuses the section header. Escape closes it. The panel
overlays the editor at mobile widths rather than rearranging the comments
sidebar.

### Find and replace

`Cmd/Ctrl+F` opens a floating find bar while the editor has focus. The topbar
**Find** button opens it too. Escape closes it and returns focus to the editor.

- Search is case-insensitive by default with a **Match case** toggle.
- Matching is within a single Lexical text node; no regex, whole-word, or
  cross-node matching in this slice.
- The bar shows `current of total`; next/previous wrap. Enter goes next,
  Shift+Enter goes previous.
- Results refresh as the document changes. Every match is highlighted with the
  CSS Custom Highlight API; hosts without it select the current match as a
  fallback. Highlights never insert nodes into the DOM.
- Selecting a match sets the Lexical selection, scrolls it into view, and
  focuses the editor.
- Replace and **Replace all** are single `editor.update` calls, so they stay in
  normal Lexical history and undo with `Cmd/Ctrl+Z`. Replacements are plain text
  inside the matched node; surrounding text and formatting are preserved.
- An empty search or empty replacement writes nothing.
- Replace all re-validates every expected substring at apply time; a match whose
  text changed after the snapshot is skipped rather than corrupting the node.
- Query, replacement, match case, and open state are React state only. They are
  never written to the document, Yjs, the projection, history, or the digest.

Policy behaviour:

- Matches in read-only sections and locked blocks are still found and
  navigable, but are counted as skipped.
- **Replace** is disabled while the current match is ineligible.
- **Replace all** replaces eligible matches and reports the rest, for example
  `Replaced 3 · 2 skipped (locked/read-only)`.
- A read-only editor keeps find and navigation but hides replacement controls.

### Comments

When `comments` is configured:

- Open comment ranges are highlighted in amber.
- Hovering a thread card or gutter badge strengthens only that thread's
  highlight.
- Selecting text and choosing **Add comment** opens a composer next to the
  selection. The sidebar remains the thread list.
- Resolved threads stay hidden until reopened.
- Replies, resolve/unresolve, and delete are supported by the default HTTP
  adapter.
- Image threads are pins with normalized `x`/`y` coordinates on an image.
  Viewers may read pins but cannot create them.

Use `useComments(adapter, documentId, pollIntervalMs)` if you want to render your
own panel. Omit `comments` to remove all comment UI.

Comment bodies are plain text by design. A host that wants to notify reviewers
does so in its own comment UI.

### History

History is a platform feature with an append-only version log:

- Versions coalesce after 1.5 s of quiet (maximum 5 s), so a burst of typing is
  one readable change.
- The summary is a block-level diff (`added 2 blocks, edited 1 block`), not a
  character diff.
- Each version stores a full Yjs snapshot and actor attribution.
- `GET /api/documents/:id/history/:versionId` returns the snapshot rendered as
  Markdown for preview.
- Restoring writes the version back through the live room and appends a new
  “Restored version from …” entry. The old content is never deleted.
- A restore refuses to replace a sectioned document with a flat state
  (`409 SectionStructureMismatch`) or to change a locked block
  (`409 LockedBlockRestore`).

The React package does not render a history drawer. The Go app SPA demonstrates
history using the HTTP endpoints; hosts can build the same UI or call the API
directly. See [API — History](API.md#history).

### Side-by-side translation

`SideBySideTranslation` wraps the same collaborative editor with a language
toolbar and a **read-only** translated pane.

```tsx
import {useMemo} from 'react';
import {
  SideBySideTranslation,
  createHttpTranslationAdapter,
} from 'flowdoc';

const translation = useMemo(
  () => ({
    adapter: createHttpTranslationAdapter({baseUrl: 'https://api.example.com'}),
    sourceLanguage: 'en',
    targetLanguage: 'ar',
    languages: [
      {code: 'en', label: 'English'},
      {code: 'ar', label: 'Arabic'},
    ],
  }),
  [],
);

<SideBySideTranslation
  documentId={documentId}
  collabUrl="wss://collab.example.com"
  accessToken={token}
  user={{name: 'Alice', color: '#2563eb'}}
  translation={translation}
/>;
```

Behaviour:

- The source stays editable; the target is a block projection served by the
  translation API, never Yjs state for a second language.
- The **Translate** button forces a refresh.
- While **Live** is on, a later source edit re-translates after 800 ms of quiet.
  The first collaborative sync only loads the cached snapshot.
- Requesting a language with no cached rows returns `404`; `POST` creates the
  snapshot.
- Arabic and other RTL targets get `dir="rtl"` and a script-appropriate font
  stack automatically.
- The target pane is read-only. Editable translated documents are a later
  phase; see [Translation design](TRANSLATION.md) and
  [Platform strategy](PLATFORM.md).

Hoist `createHttpTranslationAdapter()` (module scope or `useMemo`). A new
adapter identity re-runs the cached GET.

### Assets, images, and anchors

When `assets` is configured, the toolbar and `/` menu offer **Insert image**.
Images are uploaded through your adapter, stored encrypted by the server, and
rendered by fetching decrypted bytes through your authenticated proxy. The
lightbox requests `full`; thumbnails use `thumb`/`medium` when available.

Image annotations are comment pins anchored to a normalized position on an
image. They use the same comments adapter and require `comments`.

When `anchors` is configured, the toolbar and `/` menu offer inline and block
anchor insertion. The editor stores `{anchorType, ref, label, display}` and
renders your component. Without `anchors`, existing anchors still show their
stored label and the insert actions disappear.

`readOnly` hides image/anchor insertion actions and passes `readOnly` to anchor
renderers. It is a UX flag, not the security boundary.

### Debug panel

Pass `debug` to show a fixed developer panel with four tabs:

| Tab | Contents |
| --- | --- |
| Overview | Connection status, user, read-only flag, section/block counts, locked blocks, comment counts, awareness size, Yjs state size, unsynced changes. |
| State | The editor JSON with copy. |
| Selection | Anchor/focus keys, block id, section. |
| Perf | Update count, dirty nodes, last key-to-update latency. |

It is off by default. The Go app SPA enables it with `?debug=1`. It never contains
access tokens or decrypted asset bytes and is not rendered for production
readers.

### Presence and connection status

The editor shows remote presence chips, remote cursors, and a connection badge.
`onStatusChange` reports `connecting`, `connected`, `disconnected`, or
`unauthorized`; `onError` reports provider errors. `connected` means the socket
is open, the provider authenticated, and the first sync completed;
`unauthorized` means the server rejected the token and the badge reads
“Authentication failed”.

## Applying section and lock policy

The server projection is the source; the editor props are a UX slice. Map the
projection once:

```tsx
const sectionPolicies = useMemo<SectionPolicyMap | undefined>(() => {
  const sections = projection?.sections;
  if (!sections?.length) return undefined;
  return Object.fromEntries(
    sections.map((section) => [
      section.key,
      {
        key: section.key,
        label: localized(section.label),
        instructions: section.instructions ? localized(section.instructions) : null,
        capabilities: section.capabilities,
        canUnlock: section.canUnlock,
        requiredTotal: section.requiredTotal,
        requiredMet: section.requiredMet,
      },
    ]),
  );
}, [projection]);

const blockPolicies = useMemo<BlockPolicyMap | undefined>(() => {
  const blocks = projection?.blocks;
  if (!blocks?.length) return undefined;
  return Object.fromEntries(
    blocks.map((block) => [
      block.blockId,
      {
        blockId: block.blockId,
        label: localized(block.label),
        instructions: block.instructions ? localized(block.instructions) : null,
        locked: block.locked,
      },
    ]),
  );
}, [projection]);

<CollaborativeEditor
  // …
  sections={sectionPolicies}
  blocks={blockPolicies}
/>;
```

What the editor enforces with these props:

| Situation | Behaviour |
| --- | --- |
| Section `capabilities.write === false` | Content commands, structural moves, `/` commands, and table edits are refused. Section chrome shows read-only/lock state and progress. |
| Missing section in `sections` | Fails closed: the editor treats the section as not writable. A flat document (`null` section) falls back to the host `readOnly` flag. |
| Block `locked: true` | Edits, deletion, drag, Backspace/Delete across the boundary, and replace are refused. Inserting after the block is still allowed. |
| Locked block in a read-only section | No gutter verbs; find still navigates; replace skips. |
| `readOnly` host flag | Hides insert actions and passes read-only to host renderers; the server still enforces. |

The editor's guards are intentionally not the security boundary. The server
re-checks every REST route and gates Hocuspocus connections. See
[Concepts — Roles and capabilities](concepts.md#roles-and-capabilities) and
[Concepts — Locks](concepts.md#locks-and-read-only-blocks).

## Styling

The package uses namespaced `lce-*` classes and `--lce-*` CSS variables. Override
the variables in your app stylesheet; do not depend on internal DOM selectors.
The package ships its CSS and also exports the `./styles.css` subpath.
