# Reusable PDF Package Surface Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a reusable PDF viewer, block, extension, and adapter contracts to the public `flowdoc` package, without coupling the package to the FlowDoc server.

**Architecture:** A new `packages/react/src/pdf/` module exposes `PdfViewer`, `PdfNode`, `PdfExtension`, `PdfAnnotationsAdapter`, and a `PdfRenderer` interface. The viewer shell owns modal, focus, toolbar, and layer containers; the renderer is injected and lazy. `CollaborativeEditor` gains an extension injection point so a host can include or omit the PDF extension without forking.

**Tech Stack:** React 19, TypeScript, Lexical 0.54 extensions, Vitest + jsdom + testing-library, tsup.

**Spec:** `docs/superpowers/specs/2026-12-09-flowdoc-pdf-block-design.md` (Reusable surface)

## Global Constraints

- The package must not import FlowDoc server types, routes, tables, or tree grants.
- The PDF engine is lazy; a host with no PDF block never downloads it.
- Defaults: max PDF 15 MiB, max 500 pages, thumbnail ~1200 px long edge, tile 512 CSS px, fallback 612×792.
- Public CSS is `lce-pdf-*` plus existing `--lce-*` variables.
- ESM only; React 18+ peer.
- Every task ends with a commit.

## Review Focus

- A host that does not include `PdfExtension` must load and edit documents unchanged.
- A document containing a `lce-pdf` node must not crash an older client; the fallback is a file icon.
- The viewer must work with a fake renderer in jsdom and with no comments backend.
- The package must not require a FlowDoc `document_assets` or `pdf_annotations` shape.
- Lazy loading must be provable: no engine import on a document without PDF blocks.

---

### Task 1: Add extension injection to `CollaborativeEditor`

**Files:**
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/extensions.ts`
- Modify: `packages/react/src/index.ts`
- Create: `packages/react/src/extensions.test.tsx`

**Interfaces:**
- Produces: `CollaborativeEditorProps.extensions?: readonly LexicalExtension[]`.
- Produces: exported `collaborativeEditorExtension` and `editorTheme`.
- Produces: a composed extension that includes the base bundle plus host extensions.

- [ ] **Step 1: Write the failing test**

```tsx
// @vitest-environment jsdom
import {defineExtension} from 'lexical';
import {DecoratorNode} from 'lexical';

class ProbeNode extends DecoratorNode<null> {
  static getType() { return 'probe'; }
  static clone(node: ProbeNode) { return new ProbeNode(node.__key); }
  createDOM() { return document.createElement('span'); }
  updateDOM() { return false; }
  decorate() { return null; }
}

const ProbeExtension = defineExtension({name: 'test/Probe', nodes: () => [ProbeNode]});

test('host extensions are registered without forking the editor', () => {
  render(<CollaborativeEditor {...baseProps} extensions={[ProbeExtension]} />);
  expect(editorHasNode('probe')).toBe(true);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/extensions.test.tsx`
Expected: FAIL because the prop and export do not exist.

- [ ] **Step 3: Implement extension composition**

Memoize a root extension:

```ts
const composed = useMemo(
  () => defineExtension({
    name: 'flowdoc/composed',
    dependencies: [collaborativeEditorExtension, ...(extensions ?? [])],
  }),
  [extensions],
);
```

Pass `composed` to `LexicalExtensionComposer`. If Lexical 0.54 cannot nest extensions, add `editorExtension?: LexicalExtension` as a replacement prop and document that hosts must include `collaborativeEditorExtension` as a dependency. Record which path works in the test.

- [ ] **Step 4: Export the base extension and theme, run tests**

Add `collaborativeEditorExtension` and `editorTheme` to `index.ts`. Run the test and the existing editor suite.

- [ ] **Step 5: Commit**

```bash
git add packages/react/src/types.ts packages/react/src/CollaborativeEditor.tsx packages/react/src/extensions.ts packages/react/src/index.ts packages/react/src/extensions.test.tsx
git commit -m "feat(flowdoc): allow hosts to inject editor extensions"
```

---

### Task 2: Add the `PdfViewer` shell and renderer contract

**Files:**
- Create: `packages/react/src/pdf/types.ts`
- Create: `packages/react/src/pdf/renderer.ts`
- Create: `packages/react/src/pdf/PdfViewer.tsx`
- Create: `packages/react/src/pdf/PdfViewer.test.tsx`
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- Produces:
  ```ts
  type PdfRect = {x: number; y: number; w: number; h: number};
  type PdfPageInfo = {widthPt: number; heightPt: number; rotation: number;
                      mediaBox: PdfRect; cropBox: PdfRect; userUnit: number};
  type PdfTextChar = {unicode: number; x: number; y: number; w: number; h: number;
                      size: number; dir: number};
  interface PdfDocumentHandle {
    pageCount(): number;
    pageInfo(page: number): Promise<PdfPageInfo>;
    renderTile(page: number, clip: PdfRect, scale: number, rotation: number):
      Promise<ImageBitmap | ImageData>;
    textPage(page: number): Promise<PdfTextChar[]>;
    close(): void;
  }
  interface PdfRenderer { open(bytes: ArrayBuffer | Uint8Array): Promise<PdfDocumentHandle>; }
  type PdfViewerSource = {assetId: string; title: string; pageCount: number | null;
                          metadata?: PdfAssetMetadata | null};
  type PdfViewerProps = {
    source: PdfViewerSource;
    loadBytes: (signal: AbortSignal) => Promise<ArrayBuffer | Blob>;
    renderer?: PdfRenderer;
    threads?: PdfCommentThread[];
    canAnnotate?: boolean;
    initialPage?: number;
    onClose: () => void;
    onPageChange?: (page: number) => void;
    onError?: (error: Error) => void;
  };
  ```

- [ ] **Step 1: Write the failing shell test**

```tsx
// @vitest-environment jsdom
test('opens, reports page count, and closes on Escape', async () => {
  const renderer = fakeRenderer({pageCount: 3});
  render(<PdfViewer source={{assetId: 'a', title: 'Doc', pageCount: 3}}
    loadBytes={async () => new ArrayBuffer(0)} renderer={renderer}
    onClose={onClose} />);
  expect(await screen.findByText('1 / 3')).toBeTruthy();
  fireEvent.keyDown(document, {key: 'Escape'});
  expect(onClose).toHaveBeenCalled();
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/PdfViewer.test.tsx`
Expected: FAIL because the component does not exist.

- [ ] **Step 3: Implement the shell**

Portal to `document.body`; `role="dialog"`, `aria-modal`, `aria-label`; focus trap and Escape; toolbar slots; a canvas container, text-layer container, and annotation-layer container; loading, empty, and typed error states. Load bytes with an `AbortController`; call `renderer.open`; close the handle on unmount. Do not implement tiling or text extraction here.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/PdfViewer.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf packages/react/src/index.ts
git commit -m "feat(flowdoc): add reusable PDF viewer shell"
```

---

### Task 3: Add `PdfNode`, `PdfThumbnail`, and `PdfExtension`

**Files:**
- Create: `packages/react/src/pdf/PdfNode.tsx`
- Create: `packages/react/src/pdf/PdfExtension.ts`
- Create: `packages/react/src/pdf/PdfNode.test.tsx`
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- Produces:
  ```ts
  const PDF_NODE_TYPE = 'lce-pdf';
  const PDF_NODE_VERSION = 1;
  type SerializedPdfNode = {type: 'lce-pdf'; version: 1; assetId: string;
    title: string; pageCount: number | null; width: number | null;
    height: number | null; thumbnailVersion: number};
  function $createPdfNode(payload: PdfNodePayload): PdfNode;
  function $isPdfNode(node: LexicalNode | null | undefined): node is PdfNode;
  const PdfExtension: LexicalExtension<...>;
  ```
- Produces: `PdfThumbnail` rendering a file icon when no thumbnail loader is available.

- [ ] **Step 1: Write the failing serialization test**

```tsx
test('round-trips the PDF node JSON and falls back to an icon', () => {
  const node = $createPdfNode({assetId: '11111111-1111-4111-8111-111111111111',
    title: 'Spec', pageCount: 12, width: 612, height: 792});
  expect(node.exportJSON()).toMatchObject({type: 'lce-pdf', version: 1, pageCount: 12});
  expect(node.createDOM()).toHaveClass('lce-pdf-container');
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/PdfNode.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement the node and extension**

Follow `ImageNode.tsx` for the decorator pattern. `decorate()` renders `PdfThumbnail`; no engine import. The thumbnail uses `useAssets()` if available and a `pdf.loadThumbnail` hook if the host provides one; otherwise a file icon and title. Add `PdfExtension = defineExtension({name: 'flowdoc/Pdf', nodes: () => [PdfNode]})`.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/PdfNode.test.tsx`
Expected: PASS.

```bash
git add packages/react/src/pdf packages/react/src/index.ts
git commit -m "feat(flowdoc): add optional PDF block and extension"
```

---

### Task 4: Add PDF asset metadata and annotation adapter types

**Files:**
- Create: `packages/react/src/pdf/annotations.ts`
- Modify: `packages/react/src/assets/types.ts`
- Create: `packages/react/src/pdf/annotations.test.ts`
- Modify: `packages/react/src/index.ts`

**Interfaces:**
- Produces:
  ```ts
  type PdfAssetMetadata = {pageCount: number; mediaBox: PdfRect;
    cropBox: PdfRect; rotation: number; userUnit: number};
  type PdfAnnotationKind = 'highlight' | 'underline' | 'strikeout' | 'pin' |
    'rect' | 'ink';
  type PdfAnnotationGeometry = {quads?: PdfRect[]; rect?: PdfRect;
    points?: Array<{x: number; y: number; pressure?: number}>};
  type PdfAnnotation = {id: string; assetId: string; page: number;
    kind: PdfAnnotationKind; geometry: PdfAnnotationGeometry;
    quote: string; style: Record<string, unknown>; authorId: string;
    createdAt: string; updatedAt: string};
  interface PdfAnnotationsAdapter {
    list(assetId: string, signal?: AbortSignal): Promise<PdfAnnotation[]>;
    create(input: Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'>): Promise<PdfAnnotation>;
    update(id: string, patch: Partial<PdfAnnotation>): Promise<PdfAnnotation>;
    delete(id: string): Promise<void>;
    subscribe?(assetId: string, listener: (e: {annotationId: string; kind: string}) => void,
      signal?: AbortSignal): () => void;
  }
  ```
- Produces: `AssetsConfig.pdf?: {metadata?, loadBytes?, loadThumbnail?}` and optional `pageCount`/`pdfMetadata` on `AssetSummary`.

- [ ] **Step 1: Write the failing adapter contract test**

```ts
test('an in-memory adapter round-trips a highlight', async () => {
  const adapter = memoryPdfAnnotations();
  const created = await adapter.create({assetId: 'a', page: 0, kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]}, quote: 'hello',
    style: {}, authorId: 'u'});
  expect((await adapter.list('a'))[0].id).toBe(created.id);
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npm test -w flowdoc -- src/pdf/annotations.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the types and validate finite geometry**

Reject non-finite coordinates and non-positive page numbers in a small `validatePdfAnnotation` helper. Do not couple to the server schema.

- [ ] **Step 4: Run tests and commit**

Run: `npm test -w flowdoc -- src/pdf/annotations.test.ts`
Expected: PASS.

```bash
git add packages/react/src/pdf packages/react/src/assets/types.ts packages/react/src/index.ts
git commit -m "feat(flowdoc): add PDF metadata and annotation adapter contracts"
```

---

### Task 5: Prove lazy loading and document the integration

**Files:**
- Create: `packages/react/src/pdf/lazy.test.ts`
- Create: `docs/pdf-integration.md`
- Modify: `packages/react/README.md`

**Interfaces:**
- Produces: a test that the PDF engine module is not imported on a normal editor render.

- [ ] **Step 1: Write the failing lazy test**

```ts
test('does not import the PDF engine for a document without PDF blocks', async () => {
  const before = performance.getEntriesByType('resource').length;
  render(<CollaborativeEditor {...baseProps} />);
  const after = performance.getEntriesByType('resource')
    .filter((e) => e.name.includes('pdfium'));
  expect(after).toHaveLength(0);
});
```

- [ ] **Step 2: Run it to verify it fails or is inconclusive**

Run: `npm test -w flowdoc -- src/pdf/lazy.test.ts`
Expected: FAIL if the shell imports the engine eagerly; adjust the import boundary until it passes.

- [ ] **Step 3: Write the integration guide**

Cover install, which exports to import, `PdfExtension`, `PdfViewer` props, `AssetsConfig.pdf`, `PdfAnnotationsAdapter`, comments, CSP/worker requirements, and a minimal host example. State that the FlowDoc server is one adapter implementation, not a requirement.

- [ ] **Step 4: Run the package gate and commit**

Run: `npm test -w flowdoc && npm run typecheck -w flowdoc && npm run build -w flowdoc`
Expected: PASS.

```bash
git add docs/pdf-integration.md packages/react/README.md packages/react/src/pdf/lazy.test.ts
git commit -m "docs: document reusable PDF viewer integration"
```
