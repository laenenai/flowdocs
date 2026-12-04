# Host Anchors, Image Variants, and Image Annotations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let hosts embed host-rendered inline/block anchors, serve encrypted responsive image variants with a lightbox, and anchor comments to image pixels.

**Architecture:** One generic `host-anchor` Lexical node stores only an opaque ref plus display metadata; the host supplies creation and rendering. Image uploads produce encrypted thumb/medium variants; the editor renders a medium blob and fetches full only for the lightbox. Comment threads gain optional normalized image coordinates rendered as pins.

**Tech Stack:** TypeScript, Lexical 0.54 decorator nodes, React 19, Express 5, Postgres, sharp, S3 SDK, OpenBao, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-04-host-anchors-images-annotations-design.md`

## Global Constraints

- No host payload beyond `{anchorType, ref, label, display}` in the document.
- `ref` is untrusted: validate length/type; never fetch arbitrary URLs from the editor.
- Markdown export is label-only unless `exportRefs: true`.
- SVG remains excluded.
- Every image object gets its own DEK and AAD; no key reuse across variants.
- Image cap remains 10 MiB (never above 15 MiB); pixel cap 40,000,000.
- Annotations use normalized coordinates in `[0,1]` and an immutable `assetId`.
- Viewers can read; only comment-capable roles can add annotations.
- No secrets, tokens, or signed URLs in documents or exports.
- `npm run e2e` must keep using real OpenBao and SeaweedFS.

## Review Focus

- A hostile anchor `ref` containing a URL, script, or enormous string must not cause a fetch or render injection.
- A viewer must not be able to create an image annotation through the API.
- A thumb/medium request must never return the full object or another asset's bytes.
- A changed image or asset id must revoke old blob URLs and pins.
- A missing host backend must render a safe fallback, not crash the editor.

---

### Task 1: Host anchor core (React + server twin + Markdown)

**Files:**
- Create: `packages/react/src/anchors/types.ts`
- Create: `packages/react/src/anchors/HostAnchorContext.tsx`
- Create: `packages/react/src/anchors/HostAnchorNode.tsx`
- Create: `packages/react/src/anchors/HostAnchorPlugin.tsx`
- Create: `packages/server/src/host-anchor-node.ts`
- Modify: `packages/react/src/types.ts`, `CollaborativeEditor.tsx`, `Toolbar.tsx`, `extensions.ts`, `index.ts`, `editor.css`
- Modify: `packages/server/src/editor.ts`, `markdown.ts` (rules)
- Test: `packages/react/src/anchors/HostAnchorNode.test.tsx`, `packages/react/src/anchors/HostAnchorPlugin.test.tsx`, `packages/server/src/host-anchor-node.test.ts`

**Interfaces:**
- `HostAnchorPayload = {anchorType: string; ref: string; label: string; display: 'inline' | 'block'}`
- `HostAnchorConfig = {create(context): Promise<HostAnchorPayload|null>; render: ComponentType<HostAnchorRenderProps>; maxRefLength?; maxLabelLength?; allowedTypes?; exportRefs?}`
- `CollaborativeEditorProps.anchors?: HostAnchorConfig`
- `INSERT_ANCHOR_COMMAND: LexicalCommand<'inline'|'block'>`
- Server `HostAnchorNode` type `'host-anchor'`, same JSON, `decorate(): null`.

- [ ] **Step 1: Write failing node/serialization tests** for inline/block JSON, clone, import/export, and rejection of oversized/invalid refs.
- [ ] **Step 2: Implement the node and host context.** `isInline()` returns `display === 'inline'`; display is immutable. Render children in an error boundary; missing renderer shows the label.
- [ ] **Step 3: Add the create plugin and toolbar buttons** `Insert anchor` and `Insert anchor block`; insert inline at the caret, block at the root; replace node on `update`; remove on `remove`.
- [ ] **Step 4: Add the server headless twin** and register it in `editor.ts`.
- [ ] **Step 5: Add Markdown export/import.** Default label-only. With `exportRefs`, inline uses `[label](anchor:<type>:<ref>)` and block uses a stable fenced form; import only accepts `anchor:`.
- [ ] **Step 6: Run React + server tests, typecheck, build.**
- [ ] **Step 7: Commit.**

### Task 2: Demo host anchor picker + renderer

**Files:**
- Create: `apps/web/src/demoAnchors.ts`
- Create: `apps/web/src/AnchorPicker.tsx`
- Modify: `apps/web/src/pages/DocumentPage.tsx`, `apps/web/src/styles.css`
- Test: `apps/web/src/demoAnchors.test.ts`

**Interfaces:**
- Demo types: `customer`, `project`, `ticket`; resolver returns `{title, subtitle, href, icon}` after a simulated delay.
- Picker returns `HostAnchorPayload` or `null`.

- [ ] **Step 1: Add failing resolver tests** for known/unknown refs and type allowlisting.
- [ ] **Step 2: Implement the fake host resolver and picker modal.**
- [ ] **Step 3: Wire `anchors` into both editors in `DocumentPage`.** The renderer fetches the resolver, shows loading/error/fallback, and supports inline and block layouts.
- [ ] **Step 4: Typecheck and build web.**
- [ ] **Step 5: Commit.**

### Task 3: Encrypted image variants (server)

**Files:**
- Modify: `packages/server/src/db.ts`, `assets-db.ts`, `assets-types.ts`, `assets.ts`, `assets-crypto.ts`, `api.ts`
- Create: `packages/server/src/assets-variants.ts`
- Test: `packages/server/src/assets-variants.test.ts`, `assets-image.test.ts`, `api-auth-http.test.ts`

**Interfaces:**
- Variant names: `thumb | medium | full`.
- `AssetSummary.variants: Array<{name, mimeType, byteSize, width, height, sha256}>`
- New table `document_asset_variants`.
- `GET /assets/:assetId?variant=thumb|medium|full`; default `full`.
- AAD includes `variant`; per-variant DEK context `asset-dek:v1:<assetId>:<variant>`.

- [ ] **Step 1: Write failing tests** for variant generation, per-variant AAD/DEK, default full, unknown variant 400, and no cross-variant bytes.
- [ ] **Step 2: Add schema and variant storage.** JPEG/PNG/WebP get thumb+medium; GIF/AVIF full only. Clean up all objects on failure.
- [ ] **Step 3: Extend upload response and GET handler.**
- [ ] **Step 4: Run server tests, typecheck, build.**
- [ ] **Step 5: Commit.**

### Task 4: React responsive image + lightbox

**Files:**
- Modify: `packages/react/src/assets/types.ts`, `ImageNode.tsx`, `AssetsContext.tsx`, `editor.css`, `index.ts`
- Create: `packages/react/src/assets/ImageLightbox.tsx`
- Modify: `apps/web/src/api.ts`, `apps/web/src/pages/DocumentPage.tsx`
- Test: `packages/react/src/assets/ImageLightbox.test.tsx`, `ImageNode.test.tsx`

**Interfaces:**
- `AssetsConfig.fetch(assetId, variant: 'thumb'|'medium'|'full', signal?)`
- `AssetSummary.variants`
- Lightbox props `{asset, alt, onClose, onAnnotate?}`.

- [ ] **Step 1: Write failing tests** for medium-by-default selection, full fetch only on open, Escape/backdrop close, and blob URL revocation.
- [ ] **Step 2: Implement variant selection + lightbox** with focus trap and zoom.
- [ ] **Step 3: Update web API and DocumentPage adapter.**
- [ ] **Step 4: Run React + web typecheck/build/tests.**
- [ ] **Step 5: Commit.**

### Task 5: Image-anchored comments (server)

**Files:**
- Modify: `packages/server/src/comments-db.ts`, `comments-types.ts`, `api.ts`, `db.ts`
- Test: `packages/server/src/comments-image.test.ts`, `api-auth-http.test.ts`

**Interfaces:**
- `CommentThread.anchor: {kind:'text'} | {kind:'image'; assetId:string; x:number; y:number}`
- POST body accepts `{quote?, body, assetId?, x?, y?}`.
- Server rejects non-finite/out-of-range coordinates and assets from another document.

- [ ] **Step 1: Write failing tests** for image thread creation, coordinate validation, cross-document asset rejection, and commenter capability.
- [ ] **Step 2: Add columns + DB mapping** while keeping existing text threads compatible.
- [ ] **Step 3: Add route validation and response shape.**
- [ ] **Step 4: Run server tests, typecheck, build.**
- [ ] **Step 5: Commit.**

### Task 6: React image pins + annotate flow

**Files:**
- Modify: `packages/react/src/comments/types.ts`, `useComments.ts`, `CommentMarks.ts`, `CommentsPanel.tsx`, `assets/ImageNode.tsx`, `assets/ImageLightbox.tsx`, `CollaborativeEditor.tsx`, `editor.css`
- Create: `packages/react/src/assets/ImageAnnotationsContext.tsx`
- Test: `packages/react/src/assets/ImageAnnotations.test.tsx`, `comments/useComments.test.ts`

**Interfaces:**
- `ImageAnnotationsContext = {threads, canAnnotate, onAnnotate(anchor), onOpenThread(id)}`
- Pins use `left: x*100%`, `top: y*100%`; filter image threads out of text-mark sync.
- Lightbox “Annotate” enters placement mode; click computes normalized coordinates.

- [ ] **Step 1: Write failing tests** for pin positions, viewer read-only, and text-mark sync excluding image threads.
- [ ] **Step 2: Implement the context, pins, and annotate mode.**
- [ ] **Step 3: Show image threads in the panel with an image badge.**
- [ ] **Step 4: Run React tests, typecheck, build.**
- [ ] **Step 5: Commit.**

### Task 7: E2E coverage for all three features

**Files:**
- Modify: `scripts/e2e.mjs`, `scripts/e2e-run.mjs`

- [ ] **Step 1: Add anchor steps** (inline + block, picker, host data loads, label-only Markdown export).
- [ ] **Step 2: Add variant/lightbox steps** (thumb/medium requests, full only after open, Escape closes).
- [ ] **Step 3: Add annotation steps** (annotate image, pin appears, comment persists after reload, viewer cannot add).
- [ ] **Step 4: Assert database ciphertext for every variant.**
- [ ] **Step 5: Run `npm run e2e` and commit.**

### Task 8: Embedding guide + docs

**Files:**
- Create: `docs/embedding-guide.html`
- Modify: `README.md`, `docs/API.md`, `docs/SECURITY.md`, `docs/PLATFORM.md`

- [ ] **Step 1: Write the standalone HTML guide** covering install, React props, anchor backend contract, image variants/annotations, auth, OpenBao, S3/SeaweedFS, env vars, security rules, and deployment checklist.
- [ ] **Step 2: Link it from README and document the new API/env fields.**
- [ ] **Step 3: Commit.**

### Task 9: Security review + full verification

- [ ] **Step 1: Run `npm run typecheck`, `npm test`, `npm run build`.**
- [ ] **Step 2: Run all smokes and `npm run e2e`.**
- [ ] **Step 3: Dispatch an adversarial review** focused on anchor ref handling, variant isolation, annotation authorization, export leakage, and blob URL lifecycle.
- [ ] **Step 4: Fix findings and re-run the full suite.**
- [ ] **Step 5: Commit the final state.**
