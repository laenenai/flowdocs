# Host anchors, image variants, and image annotations

## Intent

Extend the reusable editor so a host application can:

1. Insert inline or block anchors that render a host-provided React component
   and resolve their content from the host backend using only an opaque ref
   stored in the document.
2. Serve responsive encrypted image variants and open a full-resolution image
   in a lightbox.
3. Anchor comment threads to normalized pixel coordinates on an image.

The document remains a thin, portable artifact. Host data, permissions, and
rendering stay in the host application.

## Goals

- One generic host-anchor node with `inline` and `block` presentation.
- Host-owned create flow and renderer; no host data fetched by the server.
- Refs are treated as untrusted input and never stored as tokens/signed URLs.
- Markdown export is label-only by default so refs do not leak into exports.
- Encrypted thumbnail/medium variants generated at upload; full image fetched
  only when the lightbox opens.
- Point annotations on images, stored as normalized coordinates and tied to the
  immutable asset id.
- Demo app exercises all three features with a fake host backend.
- Standalone HTML integration guide with backend configuration.

## Non-goals

- SVG uploads (active content; excluded).
- Real-time host-object subscriptions inside the editor.
- Rectangular image regions in the first annotation release.
- Two-way translation of host anchors.
- Storing anchor payload snapshots or image bytes in the document.

## Decisions

### Host anchors

- Node type `host-anchor`, version 1.
- JSON: `{type, version, anchorType, ref, label, display}`.
- `display` is fixed at insertion. Changing it replaces the node.
- Inline nodes insert at the caret; block nodes insert at the root.
- Host API:
  ```ts
  type HostAnchorPayload = {
    anchorType: string;
    ref: string;
    label?: string;
    display: 'inline' | 'block';
  };
  type HostAnchorConfig = {
    create: (context: {defaultDisplay?: 'inline' | 'block'}) =>
      Promise<HostAnchorPayload | null>;
    render: React.ComponentType<{
      anchor: HostAnchorPayload;
      readOnly: boolean;
      update: (next: HostAnchorPayload) => void;
      remove: () => void;
    }>;
    maxRefLength?: number;
    maxLabelLength?: number;
    allowedTypes?: string[];
    exportRefs?: boolean;
  };
  ```
- The server registers a headless twin with the same JSON. It preserves the
  node through Yjs, history, restore, and Markdown.
- Markdown defaults to the label only. `exportRefs: true` opts into a stable
  `[label](anchor:<type>:<ref>)` inline form and a fenced block form. Import
  accepts only the internal `anchor:` scheme.

### Image variants

- Variants: `thumb` (320 px long edge), `medium` (960 px), `full` (processed
  original, still capped at 10 MiB).
- JPEG, PNG, and WebP get thumb/medium. GIF and AVIF keep only `full` to avoid
  animation and CPU surprises.
- Every object gets its own DEK and AAD; no key reuse across variants.
- `document_assets` remains the logical asset + full object. A new
  `document_asset_variants` table stores encrypted thumb/medium objects.
- API: `GET /assets/:assetId?variant=thumb|medium|full` (default `full`).
- Upload response includes the available variants.
- React uses `medium` (or `thumb` on small screens) and fetches `full` only
  when the lightbox opens.
- Lightbox: focus trap, Escape/backdrop close, zoom in/out, alt text.

### Image annotations

- Comment threads gain an optional image anchor:
  `{kind:'image', assetId, x, y}` with `x`/`y` normalized to 0..1.
- Text threads keep the existing quote/mark behavior.
- Server validates that the asset belongs to the document and coordinates are
  finite and within 0..1.
- The editor renders pins over the displayed image at percentage coordinates.
- Normal image click opens the lightbox. An explicit “Annotate” control in the
  lightbox enters pin placement mode; the next click opens the comment
  composer with the image anchor.
- Viewers see pins but cannot add them unless the host enables comment writes.

## Security

- Anchor `ref` is untrusted: length/type validation, allowlisted anchor types,
  no arbitrary URL fetch by the editor, no tokens or signed URLs in the doc.
- Host components run in the host page; wrap them in an error boundary and
  render the label on failure.
- Document access and referenced-object access are separate; the host renderer
  owns authorization and must show a safe “no access” state.
- Image objects remain ciphertext-only; variants use per-object DEKs.
- Annotations are metadata only; they do not weaken encryption.
- Markdown exports omit refs by default to avoid leaking internal identifiers.
- SVG stays excluded.

## Data model

```sql
CREATE TABLE document_asset_variants (
  asset_id     text NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
  variant      text NOT NULL,
  storage_key  text NOT NULL,
  mime_type    text NOT NULL,
  byte_size    bigint NOT NULL,
  sha256       text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  encryption   text NOT NULL,
  wrapped_dek  text NOT NULL,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  nonce        bytea NOT NULL,
  tag          bytea NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset_id, variant)
);

ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS anchor_kind text NOT NULL DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS asset_id    text,
  ADD COLUMN IF NOT EXISTS asset_x     double precision,
  ADD COLUMN IF NOT EXISTS asset_y     double precision;
```

## Host backend contract (documented, not owned by the editor)

The host exposes something like:

```text
GET  /api/anchors/:type/:ref     -> {title, subtitle, href, icon?}
POST /api/documents/:id/anchors  -> optional audit/usage record
```

The editor never calls these. The host renderer does, using the host’s own
session and authorization. The document stores only `anchorType`, `ref`,
`label`, and `display`.

## Acceptance

- Anchors render in both inline and block form from host components.
- The document contains no host payload beyond the ref and label.
- Markdown export is label-only by default.
- Image upload produces encrypted variants; the lightbox fetches full only on
  demand.
- A comment can be placed at an image coordinate and re-renders at the same
  relative position after resize/reload.
- `npm run e2e` covers all three against real OpenBao and SeaweedFS.
- `docs/embedding-guide.html` explains install, React props, backend config,
  security rules, and deployment.
