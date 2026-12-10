# FlowDoc PDF annotations HTTP adapter

FlowDoc ships `createHttpPdfAnnotationsAdapter` as an optional implementation
of `PdfAnnotationsAdapter`. The host application creates the adapter, supplies
authentication, and decides when to provide it to `PdfViewer` or `PdfProvider`.
A different backend needs no FlowDoc routes or types: implement the adapter
contract instead. Annotation bytes, quote text, geometry, and comment bodies
remain application data; the viewer package never imports server types.

The [standalone PDF showcase](pdf-integration.md#standalone-pdf-showcase) is the
complete reference composition: its `/pdf` page wires this adapter and the
comments adapter to `PdfViewer`, while the Go BFF enforces `document_members`
before minting tokens. Its walkthrough covers highlight, reply, resolve, live
SSE refresh, and persistence after reload, and states the archive and iPad
limitations explicitly.

## Construct the adapter

`baseUrl` is the **document-scoped FlowDoc API URL**, including the document id.
Trailing slashes are accepted. Tokens belong in `Authorization` headers, never
in the URL.

```ts
import {
  createHttpCommentsAdapter,
  createHttpPdfAnnotationsAdapter,
} from 'flowdoc';

const documentPath = `/api/documents/${encodeURIComponent(documentId)}`;
const annotations = createHttpPdfAnnotationsAdapter({
  baseUrl: `${origin}${documentPath}`,
  // Can also be a function returning HeadersInit or Promise<HeadersInit>.
  headers: {Authorization: `Bearer ${accessToken}`},
});

const comments = createHttpCommentsAdapter({
  baseUrl: origin,
  headers: () => Promise.resolve({Authorization: `Bearer ${getAccessToken()}`}),
});
```

Pass `annotations` as `PdfViewerProps.annotations` or as
`PdfProviderValue.annotations`. The viewer calls `list(assetId, signal)` when
it opens an asset. Because the adapter interface's `update(id, patch)` and
`delete(id)` omit the asset id while the REST routes are asset-scoped, the HTTP
adapter remembers associations returned by `list` and `create`; mutations
**must** therefore follow a list or create (the normal viewer lifecycle). An
update may instead pass `assetId` in its patch. Without a remembered
association or patch asset, update/delete reject with the exported
`PdfAnnotationsAdapterError` and stable code `'unknown-annotation'`; this is a
local routing-state failure, no request is sent, and it is distinct from HTTP
and validation errors. A successful delete forgets the association.

Request and response annotations are validated with the same rules as
`validatePdfAnnotation`; malformed success responses are rejected rather than
returned. A create response must have the requested `assetId`, and an update
response must have both the requested annotation id and asset id. Identity or
shape mismatches reject with a `CommentsApiError` whose status is `502`, before
the response is returned or cached. Other HTTP failures also reject with
`CommentsApiError`, which exposes the response `status` and `body`.

A caller abort rejects with `signal.reason`. If a list signal is already
aborted, the call rejects immediately with that reason without resolving auth
headers or invoking `fetch`. Create bodies are validated before any network
request, and JSON requests set `Content-Type` automatically unless the host
supplied it.

## Refresh and liveness

`subscribe(assetId, listener, signal)` reads `${baseUrl}/comments/events` with
the same static or function-provided headers as CRUD requests and an
`Accept: text/event-stream` header. It filters `comments` events to well-formed
payloads with an `annotationId`, emits `{annotationId, kind}`, and ignores
heartbeats, other event types, malformed JSON, and comment-only events. The
viewer responds by re-listing annotations for its open asset. Transport and
stream failures stay inside the adapter and reconnect with capped exponential
backoff; unsubscribing or aborting stops both the stream and any pending retry.

These are **PDF-anchored comment events** over the existing comments SSE
stream, not a separate annotation mutation stream. Creating a bare mark with
no comment thread produces no event for other viewers; those marks still
refresh on open/reload, and a host that needs live bare-mark updates can poll
or supply its own adapter/events. A later comment event causes subscribed
viewers to refresh and discover the associated mark.

## Routes and permissions

All ids in paths are URL-encoded by the adapter. `:id` is the document id,
`:assetId` is the PDF asset id, and `:annotationId` is the annotation id.

| Method and route | Required permission | Success response |
| --- | --- | --- |
| `GET /api/documents/:id/assets/:assetId/annotations` | document `read` | `{annotations: PdfAnnotation[]}` |
| `POST /api/documents/:id/assets/:assetId/annotations` | document `comment` | `201` and one `PdfAnnotation` |
| `PATCH /api/documents/:id/assets/:assetId/annotations/:annotationId` | document `comment`, plus author or `write` | one updated `PdfAnnotation` |
| `DELETE /api/documents/:id/assets/:assetId/annotations/:annotationId` | document `comment`, plus author or `write` | `204`, no body |

A commenter can update or delete their own annotation. Mutating another
author's annotation also requires document `write`. The server sets `authorId`
from the authenticated actor on create; a client-supplied value does not
override it. A document/asset mismatch, a cross-document annotation, or a
missing/deleted annotation returns `404`, without exposing another document's
data. Insufficient permission returns `403`. Only PDF assets expose these
routes, and `page` remains a 0-based page index with geometry in PDF points.

## Attach a comment thread

A PDF thread's `CommentThread.anchor` identifies its annotation independently
of the thread body:

```ts
type PdfCommentAnchor = {
  kind: 'pdf';
  assetId: string;
  annotationId: string;
  page: number; // 0-based; matches PdfAnnotation.page
};
```

Create the annotation **first**, wait for the server response, and only then
create the thread with that response's id and page:

```ts
const annotation = await annotations.create({
  assetId,
  page,
  kind: 'highlight',
  geometry: {quads},
  quote: selectedText,
  style: {color: '#ffff00'},
  authorId: currentUser.id,
});

const thread = await comments.create(documentId, {
  id: crypto.randomUUID(),
  quote: '',
  body: commentBody,
  author: currentUser,
  assetId: annotation.assetId,
  annotationId: annotation.id,
  page: annotation.page,
});
```

If thread creation fails, keep the annotation and surface an error/retry; do
not silently delete a mark the user can already see. Likewise, deleting an
annotation does not silently delete its comment thread. Refresh threads after
the mutation so the viewer receives the resulting `{kind: 'pdf'}` anchor.

## Document export shape

FlowDoc document archives include live annotations in `annotations.json`:

```ts
{
  version: 1,
  annotations: Array<PdfAnnotation & {assetId: string}>,
}
```

Each entry retains its source id, asset id, page, kind, geometry, quote, style,
author id, and timestamps. Soft-deleted annotations are omitted. Import
validates that every asset belongs to the target document, rejects duplicate
ids and cross-document asset references, then assigns fresh annotation ids and
remaps every PDF comment anchor through the same asset/annotation id maps. See
`flowdoc-format.md` for the manifest and remap contract.
