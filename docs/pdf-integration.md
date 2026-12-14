# PDF integration guide

How a third-party host adds PDF blocks and the PDF viewer to an app using only
the public `flowdoc` package. The package ships the PDF *surface* — an optional
block, a modal viewer with text, find, annotation, and comment tools, and the
adapter contracts — while the document bytes, the engine, annotations, and
their persistence stay on the host side. **The FlowDoc server is one adapter
implementation, not a requirement**; see
[FlowDoc is one implementation](#flowdoc-is-one-implementation-not-a-requirement).

## Scope of this milestone

The viewer owns the modal dialog, focus trapping, Escape and backdrop handling,
the toolbar, page navigation, loading / empty / error states, and tiled canvas,
text, and annotation layers. It supports native text selection, find with match
navigation, annotation marks, comment pins and threads, adapter-driven live
annotation refresh, and read-only gating. It opens a document through an
**injected renderer** and reports the authoritative page count. The block
renders the host's page-1 thumbnail or a file icon fallback.

What that means for a host today:

- You can register the block, insert it into documents, render thumbnails, and
  open the interactive viewer end to end.
- You supply the engine through the `renderer` prop. Without one, the viewer
  shows a typed `no-renderer` error instead of crashing — so UI can ship before
  the engine does.
- You supply annotation and comment adapters/callbacks to enable their tools.
  `canAnnotate={false}` keeps documents and threads readable while hiding
  mutation controls; your backend remains the authorization boundary.
- The adapter contracts below are stable landing pads: `AssetsConfig.pdf`,
  `PdfAnnotationsAdapter`, `PdfRenderer`, and `PdfCommentAnchor`.

This is a working showcase and browser proof, **not production sign-off**.
Worker isolation and the real-iPad rendering probe remain open; see
[Limitations and verification](#limitations-and-verification).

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

// Viewer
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
PdfTextSelection                                    // native selection
SerializedPdfNode, PdfNodePayload, PdfThumbnailProps
```

## Opt in with `PdfExtension`

PDF support is opt-in. A host that does not include `PdfExtension` keeps the
base editor bundle. The important guarantee: **the editor's render path never
reaches `pdf/`, and no module there touches an engine**, so a document without
PDF blocks never imports or downloads one. The package entry re-exports the
engine-free PDF viewer statically (`PdfViewer`, `PdfNode`, `PdfExtension`, and
the adapter types), so the guarantee is about the render path, not the entry's
export graph — importing `flowdoc` does load the viewer code, which is small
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
| `annotations` | `PdfAnnotationsAdapter` | no | — | Loads and mutates marks; optional `subscribe` refreshes the open asset. |
| `threads` | `PdfCommentThread[]` | no | — | Every PDF-anchored thread for the open asset. The viewer renders pins and a document-wide comments list, sorted by page. |
| `canAnnotate` | `boolean` | no | `false` | Enables annotation and thread mutation controls when their adapters/callbacks exist. This is UI gating, not backend authorization. |
| `onCreateThread` | `(input: {annotationId, assetId, page, quote, body?}) => Promise<PdfCommentThread>` | no | — | Persists a thread after the viewer has persisted its annotation. Bare pins send the composer's `body`; text marks omit it so the host can use the quote. |
| `onReplyThread` | `(threadId: string, body: string) => Promise<unknown>` | no | — | Persists a reply; the host refreshes `threads`. |
| `onResolveThread` | `(threadId: string, resolved: boolean) => Promise<unknown>` | no | — | Resolves or reopens a thread without changing its annotation. |
| `onDeleteThread` | `(threadId: string) => Promise<unknown>` | no | — | Deletes only the thread, never its annotation. |
| `onOpenThread` | `(threadId: string) => void` | no | — | Called when a reader opens a badge, an annotation pin, or a row in the document-wide comments list. |
| `initialPage` | `number` | no | `1` | 1-based; clamped to the page count. |
| `onClose` | `() => void` | yes | — | Called on Escape, backdrop click, and the close button. |
| `onPageChange` | `(page: number) => void` | no | — | New 1-based page when toolbar navigation or scrolling changes the page that owns most of the viewport. Not fired when `initialPage` is clamped during opening. |
| `onSelectionChange` | `(selection: PdfTextSelection \| null) => void` | no | — | Deduplicated native PDF character selection, or `null` when cleared. |
| `onError` | `(error: Error) => void` | no | — | Reports viewer and annotation failures. Document failures use `PdfViewerError` (`code`: `no-renderer`, `load`, or `open`, cause on `.cause`). Never fired for aborts. |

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

FlowDoc's own PDFium-WASM engine (the separate `pdfium-wasm` package) is one
`PdfRenderer` implementation and is injected by the standalone showcase. Any
engine — or a test double in jsdom — works; the viewer tests run against a fake
renderer with no WASM at all.

`createPdfiumRenderer()` uses `createWorkerPdfRenderer()` by default when the
browser has `Worker`, with `{worker: false}` as the explicit main-thread
fallback. The default worker resolves `pdfWorker.js` and both WASM files
relative to the built `flowdoc` package, so **all three assets must be available
from your app's origin**. It is not a standalone cross-origin CDN loader:
importing only the JavaScript from a CDN while leaving its sibling package
assets unavailable is unsupported. Self-host `flowdoc` and `pdfium-wasm`
through your bundler, or inject a custom `PdfRenderer` for a separately hosted
engine/CDN and align its CSP explicitly.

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

The viewer renders `threads` as annotation pins and in a document-wide
comments rail. The rail lists every thread for the open asset, ordered by page
with unresolved threads first within a page. Each row shows its page, author,
snippet, reply count, and resolved state. Selecting a row jumps to that page,
centres the pin (or text mark), opens the thread, and highlights the marker.
Resolved rows can be hidden with the rail's filter; the toolbar's **Comments**
button hides or reopens the rail, and selecting a pin reopens it automatically.

The host supplies `onCreateThread`, `onReplyThread`, `onResolveThread`, and
`onDeleteThread` to persist those actions; create the annotation first, then
anchor its thread as shown in the [HTTP adapter guide](pdf-annotations.md).
With `canAnnotate={false}`, pins and thread contents remain readable while the
annotation and thread mutation controls are hidden. A host must also refresh
`threads` from its comments subscription; `annotations.subscribe` refreshes
annotation geometry, not the thread list. Do not render a second selected-thread
panel beside the viewer: the viewer owns the list, selection, and page jump.

## Text extraction and selection

The text layer preserves PDFium's reading order for left-to-right documents,
including the exact CR/LF characters at physical line wraps, so native
selection, clipboard copy, and annotation quotes stay byte-identical to the
engine's text.

Right-to-left lines need more work because PDFium emits visual left-to-right
runs. The viewer reorders those runs into logical order while keeping each
shaped word and embedded Latin/digit run intact, repairs lam-alef ligatures
identified by shared glyph boxes, and normalizes whitespace so Arabic quotes
read naturally. Comment text renders with `dir="auto"` so the browser applies
the correct bidi direction.

Text marks store one quad per visual line. Zero-area boxes from spaces and
line separators are filtered out before annotation geometry is persisted, so a
highlight carries only the rectangles a reader can actually see.

Some PDFs ship a lossy `ToUnicode` map: the font renders correctly, but the
text layer returns `U+FFFD` for glyphs whose Unicode entry is missing or
explicitly `<FFFD>` (common in Arabic exports from office suites). No text
extractor can recover those letters from the metadata alone; OCR or a corrected
source PDF is required. The viewer treats such text as untrusted: creating a
comment from a selection with `U+FFFD` opens a **Corrected quote** review
instead of saving silently, and the save button stays disabled until the
replacement characters are gone. Existing saved quotes that still contain
`U+FFFD` are labelled in the thread panel. Re-export the document with a
complete Unicode map when accurate copy/search is required.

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
form-action 'self';
report-uri /api/csp-report;
```

What each piece is for:

- `'wasm-unsafe-eval'` — instantiating WebAssembly is blocked by `script-src`
  without it. Avoid the broader `'unsafe-eval'`.
- `worker-src 'self' blob:` — required to construct the default module worker;
  `worker-src` must include the worker URL's origin. CSP `child-src`, if used,
  does not replace it. The default worker also requires `script-src 'self'
  'wasm-unsafe-eval'` as shown above; any CDN variation needs explicit
  `worker-src`, `script-src`, and `connect-src` origins instead of an
  incompatible `'self'`-only policy.
- `connect-src` — must cover the `.wasm` module, the document bytes your
  `loadBytes` fetches, and your comment/annotation endpoints.
- `img-src blob: data:` — the block's thumbnail and viewer surfaces use
  short-lived object URLs.
- `report-uri /api/csp-report` — sends violation telemetry to the same-origin,
  sanitized intake below. This adds only a reporting destination; it does not
  widen any source directive.
- Add `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
  `Permissions-Policy`, and HSTS at your ingress. Add COOP/COEP only if the
  engine uses threads or `SharedArrayBuffer` — then prove it on Safari first.

Worker isolation rules the engine must meet:

- Parse and render in a dedicated worker with no DOM, no cookies, no storage
  credentials, and no network; give the worker's own document
  `connect-src 'none'`.
- Terminate and replace the worker on panic, OOM, or a resource breach; never
  share worker state across documents. Every request has a 30-second deadline;
  a silent worker rejects with `PdfWorkerTimeoutError` and is terminated.
- Prove worker `OffscreenCanvas` and `ImageBitmap` on Safari and iPad, not
  just Chrome.
- Serve PDF downloads with `Content-Disposition: attachment` and sensitive
  bytes with `Cache-Control: no-store`, or host the viewer on a dedicated
  origin.

None of this is required merely to *embed* the viewer UI — without a renderer
the viewer shows a typed error — but a host that wires an engine should treat
the list above as release requirements. The passing showcase E2E does not close
the worker-isolation or real-iPad items.

## Server audit and observability

The reference Node adapter writes `pdf_audit_events` rows with an actor id,
optional document/asset/annotation ids, action, result, and the existing
`X-Request-Id`. These are **identifiers only**: never PDF or annotation bodies,
quotes, geometry, document bytes, blocked/document/source URIs, or script
samples. Each annotation mutation and its success audit commit in one database
transaction, so an audit failure rolls the annotation change back. Upload audit
failure triggers `deleteAsset` compensation before the route returns an error;
a failed compensation is logged only through the sanitized operational sink, and
the route still fails rather than returning 201. Download audit is best-effort
so a failed insert cannot block an otherwise readable download; it emits a
sanitized operational event and increments `flowdoc_pdf_audit_failures_total`.
Every browser read of PDF bytes is a `download`: user downloads and viewer byte
fetches are the same attachment operation, with no separate `view` action.

| Action | Result | Emitted for |
| --- | --- | --- |
| `upload` | `success`, `failure` | Successful PDF storage and bad/failed upload attempts |
| `download` | `success` | Every PDF asset GET, including viewer fetches and user downloads |
| `annotation.create` | `success`, `failure` | Annotation creation attempts after document authorization |
| `annotation.update` | `success`, `failure` | Annotation patch attempts after document authorization |
| `annotation.delete` | `success`, `failure` | Annotation deletion attempts after document authorization |
| `worker.failure` | `failure` | Upload-time server parse-worker error/exit/fatal/OOM |
| `feature.denied` | `denied` | PDF upload or annotation mutation rejected by the feature flag |

The existing metrics registry exposes only these bounded PDF families. The
registry-wide instance id is the only additional label.

| Counter | Labels and fixed values |
| --- | --- |
| `flowdoc_pdf_parse_failures_total` | `reason`: `malformed`, `too_many_pages`, `timeout`, `worker`, `busy` |
| `flowdoc_pdf_worker_crashes_total` | `kind`: `error`, `exit`, `messageerror`, `fatal` |
| `flowdoc_pdf_oom_total` | no PDF-specific labels |
| `flowdoc_pdf_csp_reports_total` | `directive`: `script-src`, `worker-src`, `connect-src`, `img-src`, `style-src`, `default-src`, `unknown`; `disposition`: `enforce`, `report` |
| `flowdoc_pdf_audit_failures_total` | no PDF-specific labels |

The browser render worker and the Node upload parser are deliberately separate.
Browser PDF.js/PDFium failures surface as client-side typed viewer errors; they
are not server metrics or `worker.failure` rows. Server parse-worker failures at
upload time are the ones counted and audited above.

### Sanitized CSP report intake

`POST /api/csp-report` accepts unauthenticated CSP Level 2
(`{"csp-report": {...}}`) and Level 3 (`[{type: "csp-violation", body:
{...}}]`) reports. The Node endpoint accepts `application/csp-report`,
`application/reports+json`, `application/json`, and plain-text JSON, caps the
body at 8 KiB, rate-limits per client, increments only the whitelisted counter
labels, and logs a fixed operational event. Oversize requests return 413 and an
empty client bucket returns 429.

The Go BFF registers the exact path ahead of its session-requiring `/api/`
proxy. It enforces its own 8 KiB cap and per-client-IP limiter, forwards a fresh
POST to `<API_UPSTREAM>/api/csp-report` with no client `Authorization`, `Cookie`,
`Forwarded`, or other client headers and no BFF-minted token, and returns 204
regardless of upstream outcome. Its timestamped log contains no report fields.
Non-POST methods are rejected. Neither tier logs or stores blocked/document/
source URIs or script samples, even reduced to origins. This telemetry does not
constitute production-readiness sign-off.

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
styles for the viewer chrome ship with the package; use the `lce-pdf-*` hooks
for overrides and do not depend on internal DOM structure.

## Standalone PDF showcase

The Go BFF app is the reference host. Its [`/pdf`
route](../apps/flowdoc-app/web/src/pages/PdfShowcasePage.tsx) composes the public
`flowdoc` exports and `createPdfiumRenderer` directly; a standalone PDF review
does not need a Lexical document or `PdfNode`. The
[`pdf-e2e` CI job](../.github/workflows/ci.yml) runs the same proof in Chromium
and WebKit, separately from the Rust/WASM and supply-chain jobs.

### Runtime kill switch and opt-in

The reference host keeps PDF support **disabled by default**. Both switches must
be enabled deliberately:

- `PDF_FEATURE_ENABLED=true` enables new PDF work in the Node API. It uses the
  server's normal boolean parser; unset, blank, or `false` is disabled, and an
  invalid boolean prevents startup.
- `BFF_PDF_ENABLED=true` enables the PDF showcase in the Go BFF. Unset, blank,
  or `false` is disabled, and an invalid boolean prevents startup.

`GET /bff/config` keeps the existing `collabUrl` and `bucket` fields and adds
`pdfEnabled: boolean`, populated from `BFF_PDF_ENABLED`. The SPA treats a
missing field as `false`. It fetches this config on mount, on window focus, and
when the document becomes visible, so changing the deployed configuration takes
effect without another frontend deployment.

While disabled, the showcase shows a status notice and hides document creation,
PDF upload, sample upload, and viewer-open controls. A false refetch closes an
already-open viewer, drops its selected asset, clears thumbnail
state, and revokes the in-memory thumbnail object URLs. On subsequent focus or
visibility refreshes, an enabled value restores the normal controls.

The Node API is the enforcement boundary and fails closed independently of the
SPA: a body beginning with `%PDF-` is rejected with HTTP 503 and error code
`PdfFeatureDisabled` before parser or worker work starts, and nothing is stored.
PDF annotation create, update, and delete also return the same typed 503;
annotation listing remains available. Image upload is unaffected. Existing PDF
asset GET/download remains available with `Content-Disposition: attachment` and
`Cache-Control: no-store` so stored bytes stay recoverable.

For library consumers, `PdfProviderValue.pdfEnabled` defaults to `true` when
absent because the host—not the package—is the policy point. Passing
`pdfEnabled: false` renders PDF blocks with the existing `lce-pdf-fallback` file
icon, exposes no open control, loads no thumbnail or viewer, and retires the
provider-scoped thumbnail cache and its in-flight work.

For a manual showcase run, set both environment variables to `true` before
starting the app stack. `scripts/pdf-e2e.mjs` injects both values explicitly;
its assertions therefore exercise the enabled path without changing the secure
default for other stacks. This kill switch is an operational mitigation, not a
production-readiness claim or a replacement for the remaining release gates.

### Standalone-document authorization

The BFF—not the viewer or an annotation adapter—is the policy point for the
reference host:

- `POST /bff/pdf-documents` creates the Node document and records its app-DB
  `pdf_documents` row; the creator receives a `document_members` owner row.
  `GET /bff/pdf-documents` lists only the session person's documents.
- For a document-addressed asset, comment, or annotation request, the BFF
  resolves `pdf_documents` and checks `document_members` **before minting** a
  document-scoped token. A signed-in non-member receives no token and cannot
  reach upstream data through that path. Tree documents continue through the
  separate tree authorizer; standalone documents carry no tree grant.
- Tokens use the least privileged role for the operation: `viewer` for
  GET/HEAD, `commenter` for comment and annotation mutations, and `editor` only
  for asset writes that require the Node write capability. The browser cannot
  choose a role by changing the request path.
- The comments SSE path performs the same standalone `document_members` check
  before minting its read-only stream token. Live updates therefore do not
  bypass the ACL.

**A third-party host must replace this membership check with its own
authorization policy before minting upstream tokens or serving bytes.** The
React package's `canAnnotate` flag only gates controls; neither it nor the HTTP
adapters establish identity, membership, or permission.

### End-to-end walkthrough

The reference path is **create → upload → thumbnail → viewer → select/copy →
find → highlight → comment → resolve → live → reload**:

1. Sign in through Dex, open `/pdf`, enter a title, and choose **New PDF
   review**. Upload `showcase.pdf`; the host uses the injected PDFium renderer
   to draw the first-page thumbnail. **Open PDF 1** then proves a non-blank
   PDFium canvas and a populated text layer.
2. Select the first paragraph in the text layer and copy its exact native
   selection through a trusted user gesture. Search for `synthetic`, confirm
   both matches, and exercise next/previous match navigation.
3. Select the paragraph and create a highlight. The viewer persists the
   annotation before creating its PDF-anchored comment thread. Add a reply and
   resolve the thread from a second authenticated context. PDF comment events
   over the existing comments SSE stream refresh annotations and threads in
   both contexts; the E2E requires the second context's new pin and reply within
   two seconds, then verifies that resolved state propagates back. Reload both
   contexts and verify the highlight quads, exact quote, reply, and resolved
   state persist.
4. Open the **Comments** rail: every thread is listed by page with its author,
   snippet, reply count, and resolved state. Click a thread on another page and
   confirm the viewer jumps there, highlights its marker, and shows the thread
   detail; hide resolved threads and confirm they leave the list.

Run the real proof from a fresh checkout (Docker and Go are required):

```bash
mise install
npm ci
mise run pdf:build
npm run build -w flowdoc
npx playwright install chromium webkit
node scripts/pdf-e2e.mjs
```

The harness itself starts one isolated, free-port Compose stack for Dex,
Postgres, Redis, OpenBao, and SeaweedFS, plus the Go BFF, Node API, and Vite. It
cleans up after completion or failure and installs SIGINT/SIGTERM handlers that
tear the isolated stack down on cancellation. It also proves input delivery
before any product code runs: on macOS a locked or sleeping display moves the
WebKit window offscreen, so every click lands elsewhere and looks like an
`intercepts pointer events` page bug. Run locally with
`caffeinate -dimsu node scripts/pdf-e2e.mjs` (or unlock the display); the
harness fails fast with that remedy instead of timing out per click. The
workflow has no separate
always-run teardown step; those signal handlers are the cancellation cleanup
path. CI additionally installs Playwright's Ubuntu system dependencies with
`--with-deps`; omitting `--browser=` runs both engines and a failure in either
fails the job. The run writes
[`pdf-showcase-chromium.png`](screenshots/pdf-showcase-chromium.png) and
[`pdf-showcase-webkit.png`](screenshots/pdf-showcase-webkit.png). The CI job
removes stale images first and uses `if: always()` to upload any screenshots
produced before a failure.

### Sample provenance and verification

The E2E uploads `apps/flowdoc-app/web/public/showcase.pdf`, not customer data.
It is the MIT-licensed, synthetic `text-report-en` fixture produced by the safe
corpus pipeline: `scripts/pdf-corpus/generate.mjs` renders
`scripts/pdf-corpus/sources/text-report-en.html` with
`soffice --headless --convert-to pdf` (LibreOffice 26.8.3.1). The source,
generator, fixture path, license, and SHA-256 are committed in
`scripts/pdf-corpus/provenance.json`.

Run the standalone verifier:

```bash
node scripts/pdf-demo-sample.mjs
```

It requires byte-for-byte SHA-256 equality with the corpus fixture, checks the
PDF signature and provenance fields, and checks representative source text.
`scripts/pdf-e2e.mjs` invokes this verifier before starting the stack.

### Limitations and verification

**Archive gap:** annotation/comment archive export and re-import are covered by
a service-level round-trip against the same isolated, migrated database. The
standalone showcase has **no public browser archive export/re-import route or
UI**; the E2E does not claim or exercise one. Its service check is:

```bash
npm test -w @lexical-collab/server -- src/pdf-annotations-export.test.ts
```

**WebKit/iPad limitation:** the `pdf-e2e` proof runs the complete desktop
showcase flow in Playwright WebKit on Linux, but that is not a real iPad/iOS
device probe. Rendering defaults to a dedicated worker that owns the engine and
has per-request deadlines plus fatal-error termination (worker isolation), but
the required real-iPad proof of worker `OffscreenCanvas` and `ImageBitmap`
remains open. Treat the viewer and showcase as shipped integration progress,
not production-ready security or device-compatibility sign-off. The release
requirements above and the broader PDF security gate still apply.

## FlowDoc is one implementation, not a requirement

The package couples to contracts, not to FlowDoc:

| Concern | Required? | FlowDoc's implementation |
| --- | --- | --- |
| Collaboration server (the editor itself) | Yes — any Hocuspocus-compatible server | The FlowDoc server |
| PDF bytes, thumbnails, metadata (`AssetsConfig.pdf`) | No — any backend that can serve them | FlowDoc's encrypted `document_assets` pipeline |
| Annotation persistence (`PdfAnnotationsAdapter`) | No | FlowDoc's `pdf_annotations` API |
| Comments backend (`CommentsAdapter`) | No | `createHttpCommentsAdapter` speaks the FlowDoc REST shape; implement the interface for yours |
| PDF engine (`PdfRenderer`) | No — injected | The `pdfium-wasm` package, injected by the standalone showcase |

A host can adopt the block and viewer today with its own asset API and no
FlowDoc server tables, routes, or types — the package imports none of them.
