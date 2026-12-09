# PDF integration guide

How a third-party host adds PDF blocks and the PDF viewer to an app using only
the public `flowdoc` package. The package ships the PDF *surface* — an optional
block, a modal viewer shell, and the adapter contracts — while the document
bytes, the engine, annotations, and their persistence stay on the host side.
**The FlowDoc server is one adapter implementation, not a requirement**; see
[FlowDoc is one implementation](#flowdoc-is-one-implementation-not-a-requirement).

## Scope of this milestone

The viewer is a shell: it owns the modal dialog, focus trapping, Escape and
backdrop handling, the toolbar, page navigation, loading / empty / error
states, and the canvas, text, and annotation layer containers. It opens a
document through an **injected renderer** and reports the authoritative page
count. Tiling, text extraction, and annotation drawing arrive in later
milestones; the block renders the host's page-1 thumbnail or a file icon
fallback.

What that means for a host today:

- You can register the block, insert it into documents, render thumbnails,
  and open the viewer dialog end to end.
- You supply the engine through the `renderer` prop. Without one, the viewer
  shows a typed `no-renderer` error instead of crashing — so UI can ship before
  the engine does.
- The adapter contracts below are stable landing pads: `AssetsConfig.pdf`,
  `PdfAnnotationsAdapter`, `PdfRenderer`, and `PdfCommentAnchor`.

## Install

```bash
npm install flowdoc react react-dom
```

React 18+ is a peer dependency. The package is ESM-only and ships its CSS; the
default import includes the styles. The editor itself needs a
Hocuspocus-compatible collaboration server; the PDF feature needs nothing else
from FlowDoc.

## What to import

Everything below comes from the package entry (`import … from 'flowdoc'`).

```ts
// Block: opt in by adding the extension to the editor
PdfExtension                      // registers the optional lce-pdf node
$createPdfNode, $isPdfNode        // insert and detect the node
PdfNode, PdfThumbnail             // classes/components, rarely needed directly
PDF_NODE_TYPE, PDF_NODE_VERSION    // 'lce-pdf' and the schema version

// Viewer shell
PdfViewer, PdfViewerError         // component and its typed error

// Contracts your code implements or consumes
PdfRenderer, PdfRendererFactory, PdfDocumentHandle   // engine injection
PdfAnnotationsAdapter, PdfAnnotation, PdfAnnotationKind, PdfAnnotationGeometry
memoryPdfAnnotations, validatePdfAnnotation           // demo store + validation
createHttpPdfAnnotationsAdapter                       // optional FlowDoc REST adapter
AssetsConfig, AssetSummary                           // pdf hooks live here
PdfViewerProps, PdfViewerSource, PdfViewerErrorCode
PdfAssetMetadata, PdfPageInfo, PdfRect, PdfTextChar
PdfCommentAnchor, PdfCommentThread                   // comment anchoring
SerializedPdfNode, PdfNodePayload, PdfThumbnailProps
```

## Opt in with `PdfExtension`

PDF support is opt-in. A host that does not include `PdfExtension` keeps the
base editor bundle. The important guarantee: **the editor's render path never
reaches `pdf/`, and no module there touches an engine**, so a document without
PDF blocks never imports or downloads one. The package entry re-exports the
engine-free PDF shell statically (`PdfViewer`, `PdfNode`, `PdfExtension`, and
the adapter types), so the guarantee is about the render path, not the entry's
export graph — importing `flowdoc` does load the shell code, which is small
and engine-free. `src/pdf/lazy.test.ts` proves the render-path half at the
import boundary.

```tsx
import {CollaborativeEditor, PdfExtension} from 'flowdoc';

// Keep the array stable (module scope or useMemo): a new array identity
// recreates the Lexical editor and its state is lost.
const extensions = [PdfExtension];

<CollaborativeEditor
  documentId={documentId}
  collabUrl={collabUrl}
  accessToken={token}
  user={{id: 'alice', name: 'Alice', color: '#2563eb'}}
  extensions={extensions}
/>;
```

The block's stored JSON is only references and layout hints — never document
bytes or engine state, so a client that cannot render PDFs still opens the
document:

```ts
type SerializedPdfNode = {
  type: 'lce-pdf';
  version: 1;
  assetId: string;         // your asset id; bytes stay behind your backend
  title: string;           // alt text and fallback caption
  pageCount: number | null;   // upload-time hint; the opened doc is authoritative
  width: number | null;       // page-1 aspect hints for layout before render
  height: number | null;
  thumbnailVersion: number;   // bump to reload the thumbnail
};
```

Insert a block inside an editor update:

```ts
import {$createPdfNode} from 'flowdoc';
import {$insertNodeToNearestRoot} from '@lexical/utils';

editor.update(() => {
  $insertNodeToNearestRoot(
    $createPdfNode({
      assetId,
      title: file.name,
      pageCount: uploaded.pageCount ?? null,
      width: uploaded.width ?? null,
      height: uploaded.height ?? null,
    }),
  );
});
```

## Serve assets through `AssetsConfig.pdf`

`AssetsConfig` stays the single asset gateway. The `pdf` hooks are optional;
an image-only host needs none of them, and every hook is abortable.

| Hook | Signature | Used by |
| --- | --- | --- |
| `pdf.loadThumbnail` | `(assetId, signal) => Promise<Blob>` | The block's cover. Without it the block shows a file icon plus the stored title. |
| `pdf.loadBytes` | `(assetId, signal) => Promise<ArrayBuffer \| Blob>` | The viewer's document bytes. The host decrypts; the viewer aborts the signal on unmount or reload. |
| `pdf.metadata` | `(assetId, signal) => Promise<PdfAssetMetadata>` | Upload-time geometry hints (`pageCount`, `mediaBox`, `cropBox`, `rotation`, `userUnit`). An open document handle is always the source of truth. |

The base `upload`/`fetch` hooks continue to serve image blocks unchanged, and
`AssetSummary` may carry `pageCount` and `pdfMetadata` for uploads.

```tsx
import type {AssetsConfig} from 'flowdoc';

const assets: AssetsConfig = {
  upload: (file) => myApi.uploadAsset(file),          // returns AssetSummary
  fetch: (assetId, variant, signal) =>
    myApi.fetchAsset(assetId, variant, signal),       // image renditions
  pdf: {
    loadThumbnail: (assetId, signal) => myApi.pdfThumbnail(assetId, signal),
    loadBytes: (assetId, signal) => myApi.pdfBytes(assetId, signal),
  },
};

<CollaborativeEditor … assets={assets} extensions={extensions} />;
```

## `PdfViewer` props

| Prop | Type | Required | Default | Meaning |
| --- | --- | --- | --- | --- |
| `source` | `PdfViewerSource` | yes | — | `{assetId, title, pageCount, metadata?}`. References only — never bytes. |
| `loadBytes` | `(signal: AbortSignal) => Promise<ArrayBuffer \| Blob>` | yes | — | Fetches the (decrypted) document bytes. Keep it stable (module scope or `useCallback`); a new identity reloads the document. |
| `renderer` | `PdfRenderer` | no | — | The injected engine. Missing ⇒ typed `no-renderer` error state. |
| `initialPage` | `number` | no | `1` | 1-based; clamped to the page count. |
| `threads` | `PdfCommentThread[]` | no | — | Comment threads attached to PDF annotations. Accepted so the annotation layer (a later milestone) can render pins; not interpreted yet. |
| `canAnnotate` | `boolean` | no | — | Kept for the later annotation tools. |
| `onClose` | `() => void` | yes | — | Called on Escape, backdrop click, and the close button. |
| `onPageChange` | `(page: number) => void` | no | — | New 1-based page from toolbar navigation. Not fired when `initialPage` is clamped during opening. |
| `onError` | `(error: Error) => void` | no | — | Once per failure with a `PdfViewerError` (`code`: `no-renderer`, `load`, or `open`, cause on `.cause`). Never fired for aborts. |

A changed `source.assetId` reloads the document; the viewer aborts the fetch,
closes the previous handle exactly once, and closes the handle on unmount.

## The engine is injected

The viewer never imports a PDF engine. It knows only the `PdfRenderer`
contract, so the host decides *when* — and *whether* — a WASM engine is
downloaded:

```ts
interface PdfRenderer {
  open(bytes: ArrayBuffer | Uint8Array): Promise<PdfDocumentHandle>;
}

// Lazy supply: called by your code, only when a viewer actually opens.
type PdfRendererFactory = () => PdfRenderer | Promise<PdfRenderer>;
```

`PdfDocumentHandle` exposes `pageCount()`, `pageInfo(page)`,
`renderTile(page, clip, scale, rotation)`, `textPage(page)`, and `close()`.
Geometry is in PDF user space points (1/72 inch, origin bottom-left); zoom and
rotation are never baked into stored geometry.

The recommended host pattern keeps the engine out of the main bundle and off
the network until a user opens a PDF:

```tsx
// Your engine adapter. Nothing references it until a viewer opens, so a
// document without PDF blocks never triggers this import or its .wasm fetch.
const rendererFactory: PdfRendererFactory = () =>
  import('./pdf-engine').then((m) => m.createRenderer());

// Resolve the factory when you decide to open a viewer (see the example
// below), then pass the resolved PdfRenderer to the viewer.
```

FlowDoc's own PDFium-WASM engine (a separate `pdfium-wasm` package) will be one
`PdfRenderer` implementation. Any engine — or a test double in jsdom — works;
the shell's tests run against a fake renderer with no WASM at all.

## Persist annotations with `PdfAnnotationsAdapter`

Bare marks (highlights, underlines, strikeouts, pins, rectangles, ink strokes)
persist behind a dedicated adapter, deliberately separate from
`CommentsAdapter`: annotation geometry is not comment data.

```ts
interface PdfAnnotationsAdapter {
  list(assetId: string, signal?: AbortSignal): Promise<PdfAnnotation[]>;
  create(input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>): Promise<PdfAnnotation>;
  update(id: string, patch: Partial<PdfAnnotation>): Promise<PdfAnnotation>;
  delete(id: string): Promise<void>;
  subscribe?(assetId: string, listener: (event) => void, signal?: AbortSignal): () => void;
}
```

- `page` is the **0-based** page index.
- Geometry is in PDF points; text marks carry `quads` (one rectangle per line
  box), pins and rectangles carry `rect`, ink carries ordered `points`.
- Route every mutation through the exported `validatePdfAnnotation` so hostile
  or truncated payloads fail loudly at your backend boundary. It requires a
  non-negative integer page, a declared `kind`, string `assetId`/`authorId`/
  `quote`, plain-object `style` and `geometry`, and finite coordinates.
- For demos and tests, `memoryPdfAnnotations(seed)` is an in-memory adapter
  that validates like a server should and supports `subscribe`.
- FlowDoc hosts can use `createHttpPdfAnnotationsAdapter`; see the
  [PDF annotations HTTP adapter guide](pdf-annotations.md) for its document
  scope, routes, authorization, comment order, and archive format. It is
  optional: other hosts keep ownership of annotation persistence and adapter
  construction.

## Comments on PDF annotations

A comment thread can anchor to a PDF annotation:

```ts
type PdfCommentAnchor = {
  kind: 'pdf';
  assetId: string;
  annotationId: string;   // the PdfAnnotationsAdapter id
  page: number;           // 0-based, matching the annotation's page
};
type PdfCommentThread = Omit<CommentThread, 'anchor'> & {
  anchor: PdfCommentAnchor;
};
```

The viewer accepts `threads` and `canAnnotate` so the annotation layer can
render pins later. Wiring the `{kind: 'pdf'}` anchor into the bundled comments
panel is a later milestone; today text and image threads work as before, and
PDF threads may be passed to the viewer shell.

## CSP and worker requirements

Untrusted PDF rendering is a security boundary, so the host page that serves
the engine should adopt this document policy (the FlowDoc release gate uses
exactly this):

```
default-src 'none';
script-src 'self' 'wasm-unsafe-eval';
worker-src 'self' blob:;
connect-src <api/SSE origins>;
img-src 'self' blob: data:;
style-src 'self' 'unsafe-inline';
object-src 'none';
frame-ancestors 'none';
base-uri 'none';
```

What each piece is for:

- `'wasm-unsafe-eval'` — instantiating WebAssembly is blocked by `script-src`
  without it. Avoid the broader `'unsafe-eval'`.
- `worker-src 'self' blob:'` — the engine parses and renders inside a dedicated
  worker, possibly created from a blob.
- `connect-src` — must cover the `.wasm` module, the document bytes your
  `loadBytes` fetches, and your comment/annotation endpoints.
- `img-src blob: data:` — the block's thumbnail and viewer surfaces use
  short-lived object URLs.
- Add `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
  `Permissions-Policy`, and HSTS at your ingress. Add COOP/COEP only if the
  engine uses threads or `SharedArrayBuffer` — then prove it on Safari first.

Worker isolation rules the engine must meet:

- Parse and render in a dedicated worker with no DOM, no cookies, no storage
  credentials, and no network; give the worker's own document
  `connect-src 'none'`.
- Terminate and replace the worker on panic, OOM, or a resource breach; never
  share worker state across documents.
- Prove worker `OffscreenCanvas` and `ImageBitmap` on Safari and iPad, not
  just Chrome.
- Serve PDF downloads with `Content-Disposition: attachment` and sensitive
  bytes with `Cache-Control: no-store`, or host the viewer on a dedicated
  origin.

None of this is required merely to *embed* the shell — without a renderer the
viewer shows a typed error — but a host that wires an engine should treat the
list above as release requirements, exactly as FlowDoc does.

## Minimal host example

Everything below uses only the public package API:

```tsx
import {useCallback, useState} from 'react';
import {
  CollaborativeEditor,
  PdfExtension,
  PdfViewer,
  type AssetsConfig,
  type PdfRenderer,
  type PdfRendererFactory,
  type PdfViewerSource,
} from 'flowdoc';

const extensions = [PdfExtension];

// Your backend — any API that can upload, fetch, and decrypt:
const assets: AssetsConfig = {
  upload: (file) => myApi.uploadAsset(file),
  fetch: (assetId, variant, signal) => myApi.fetchAsset(assetId, variant, signal),
  pdf: {
    loadBytes: (assetId, signal) => myApi.pdfBytes(assetId, signal),
    loadThumbnail: (assetId, signal) => myApi.pdfThumbnail(assetId, signal),
  },
};

// Your engine, downloaded only when a viewer actually opens.
const rendererFactory: PdfRendererFactory = () =>
  import('./pdf-engine').then((m) => m.createRenderer());

function PdfDialog({source, renderer, onClose}: {
  source: PdfViewerSource;
  renderer: PdfRenderer;
  onClose: () => void;
}) {
  // Keep loadBytes stable: a new identity reloads the document.
  const loadBytes = useCallback(
    (signal: AbortSignal) => assets.pdf!.loadBytes!(source.assetId, signal),
    [source.assetId],
  );
  return (
    <PdfViewer
      loadBytes={loadBytes}
      onClose={onClose}
      onError={(error) => console.error(error)}
      renderer={renderer}
      source={source}
    />
  );
}

export function DocumentScreen({documentId, token}: Props) {
  const [pdf, setPdf] = useState<
    {source: PdfViewerSource; renderer: PdfRenderer} | null
  >(null);

  // Your UI calls this to open a PDF block. The engine downloads only here —
  // never for documents without PDF blocks.
  async function openPdf(source: PdfViewerSource) {
    setPdf({renderer: await rendererFactory(), source});
  }

  return (
    <>
      <CollaborativeEditor
        accessToken={token}
        assets={assets}
        collabUrl="wss://collab.example.com"
        documentId={documentId}
        extensions={extensions}
        user={{id: 'alice', name: 'Alice', color: '#2563eb'}}
      />

      {pdf ? (
        <PdfDialog
          onClose={() => setPdf(null)}
          renderer={pdf.renderer}
          source={pdf.source}
        />
      ) : null}
    </>
  );
}
```

Styling note: the PDF components render stable `lce-pdf-*` class names (for
example `lce-pdf-backdrop`, `lce-pdf-panel`, `lce-pdf-frame`,
`lce-pdf-fallback`) and follow the package's `--lce-*` variable theming. Base
styles for the viewer chrome ship with the rendering milestones; until then,
style the `lce-pdf-*` hooks in your own stylesheet and do not depend on
internal DOM structure.

## FlowDoc is one implementation, not a requirement

The package couples to contracts, not to FlowDoc:

| Concern | Required? | FlowDoc's implementation |
| --- | --- | --- |
| Collaboration server (the editor itself) | Yes — any Hocuspocus-compatible server | The FlowDoc server |
| PDF bytes, thumbnails, metadata (`AssetsConfig.pdf`) | No — any backend that can serve them | FlowDoc's encrypted `document_assets` pipeline |
| Annotation persistence (`PdfAnnotationsAdapter`) | No | FlowDoc's `pdf_annotations` API |
| Comments backend (`CommentsAdapter`) | No | `createHttpCommentsAdapter` speaks the FlowDoc REST shape; implement the interface for yours |
| PDF engine (`PdfRenderer`) | No — injected | The `pdfium-wasm` package (a later milestone) |

A host can adopt the block and viewer today with its own asset API and no
FlowDoc server tables, routes, or types — the package imports none of them.
