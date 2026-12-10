# flowdoc

A reusable Lexical + Yjs collaborative editor for React. It owns the editor
session — Y.Doc, Hocuspocus provider, awareness, toolbar, presence, cursors,
block ids, and optional comments/translation — and nothing else. Your app owns
routing, the document list, identity, and the anchor backend.

> **Status:** `0.1.0`, the first public release. The repository's
> `docs/runbooks/release-packages.md` covers publishing and verification.

## Install

```bash
npm install flowdoc react react-dom
```

React 18 or newer is a peer dependency. The package is ESM-only and ships its
CSS; the default import includes the styles.

You also need a running FlowDoc server:

```bash
# In the FlowDoc repository
npm run dev:server
```

The host mints a document-scoped JWT and passes the WebSocket URL. The editor
does not create documents or mint tokens.

## Quick start

```tsx
import {CollaborativeEditor} from 'flowdoc';

export function DocumentScreen({documentId, token}: Props) {
  return (
    <CollaborativeEditor
      documentId={documentId}
      collabUrl="wss://collab.example.com"
      accessToken={token}
      user={{name: 'Alice', color: '#2563eb'}}
      placeholder="Start writing…"
      onStatusChange={(status) => console.log(status)}
      onError={(error) => console.error(error)}
    />
  );
}
```

Import `flowdoc/styles.css` explicitly only if your bundler does
not honor the package's CSS import.

The `/styles.css` subpath is exported, and the package marks CSS as a side
effect so it survives tree-shaking.

## What the host provides

| Concern | Provided by |
| --- | --- |
| Document id, title, routing | Your app |
| JWT and its refresh | Your auth service |
| Hocuspocus URL and REST base URL | Your deployment |
| Document list, create, move | Your app (or the FlowDoc API) |
| Host anchors and their targets | Your app |
| Comments backend | The bundled HTTP adapter, or your `CommentsAdapter` |
| Translation provider | The bundled HTTP adapter, or your `TranslationAdapter` |

The editor sends the bearer token to the collaboration server and to the REST
adapters you configure. Tokens should be document-scoped and short-lived.

## Comments

```tsx
import {CollaborativeEditor, createHttpCommentsAdapter} from 'flowdoc';

const comments = {
  adapter: createHttpCommentsAdapter({
    baseUrl: 'https://api.example.com',
    headers: () => ({Authorization: `Bearer ${token}`}),
  }),
  author: {id: 'alice', name: 'Alice', color: '#2563eb'},
  pollIntervalMs: 15000,
};

<CollaborativeEditor documentId={documentId} collabUrl={collabUrl} accessToken={token}
  user={{name: 'Alice', color: '#2563eb'}} comments={comments} />;
```

Omit `comments` and all comment UI disappears. Set `comments.canComment` to
`false` for viewers; threads and marks remain visible.

## Translation

Use `createHttpTranslationAdapter` with the FlowDoc API, or implement the
`TranslationAdapter` interface. `SideBySideTranslation` and `TranslationPane`
are exported for hosts that want the built-in panel; Arabic RTL is detected
from the language tag.

## PDF blocks and viewer

`flowdoc` exports an optional PDF block (`PdfExtension`), a modal viewer shell
(`PdfViewer`), and the adapter contracts a host implements (`AssetsConfig.pdf`,
`PdfAnnotationsAdapter`, and the injected `PdfRenderer`). No PDF engine ships
with the package: the renderer is injected, the editor's render path never
reaches the `pdf/` directory, and no module there touches an engine — the
entry re-exports that engine-free shell statically. See
[`docs/pdf-integration.md`](../docs/pdf-integration.md) in this repository for
the full guide — install, exports, props, adapters, comments, CSP/worker
requirements, and a minimal host example.

## Theming

The editor uses `--lce-*` CSS variables and a namespaced class on its root.
Override the variables in your app's stylesheet; do not depend on internal DOM
selectors.

## Compatibility

- ESM only (`"type": "module"`), TypeScript declarations included.
- React 18+ and React DOM 18+.
- Lexical 0.54 and Yjs 13 are regular dependencies; do not install a second
  copy of `lexical` in the host app.
- Browser-only; there is no server-side rendering of the editor session.

## Versioning

The package follows SemVer. While the major version is `0`, a minor release may
contain breaking changes; read the release notes before upgrading. The server
and React package are versioned independently — pin both and upgrade together.

## Development

```bash
npm run build -w flowdoc
npm run typecheck -w flowdoc
npm test -w flowdoc
```

## License

MIT. See `LICENSE` in this package.
