# PDF Viewer Package Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract the PDF viewer, provider, PDFium adapter, and worker from `flowdoc` into a standalone `flowdoc-pdf` workspace package while keeping FlowDoc's Lexical/asset/comments integration working unchanged.

**Architecture:** Build `packages/pdf-viewer` as `flowdoc-pdf` with `core`, `provider`, `pdfium`, `worker`, and `styles.css` entries. Copy code and its tests into the package first, keeping every commit green; the final swap deletes the duplicated `flowdoc/src/pdf` copy, rewires FlowDoc through `flowdoc-pdf/core` and `flowdoc-pdf/provider`, and moves the viewer CSS into `flowdoc-pdf/styles.css`. The engine stays a separate publishable `pdfium-wasm` package; the viewer copies its two WASM binaries and notices into `flowdoc-pdf/dist/engine`.

**Tech Stack:** TypeScript 5.9, React 19, tsup 9 (ESM, dts, CSS extraction), Vitest 5 + jsdom + Testing Library, npm workspaces, PDFium WASM via `pdfium-wasm`, `mise` for security checks and engine builds.

**Spec:** `docs/superpowers/specs/2026-12-10-pdf-package-extraction-design.md`

## Global Constraints

- Package directory is `packages/pdf-viewer`; package name is `flowdoc-pdf`; version `0.1.0`.
- `flowdoc-pdf/core` and `flowdoc-pdf/provider` MUST NOT import Lexical, Yjs, Hocuspocus, FlowDoc assets, or the FlowDoc comments module.
- `flowdoc-pdf/core` is CSS-free; only `flowdoc-pdf` (root) and `flowdoc-pdf/styles.css` carry viewer CSS.
- `flowdoc/styles.css` MUST continue to contain the viewer CSS; existing consumers import only that file.
- Preserve every current `flowdoc` PDF export and the `30_000` ms worker request timeout.
- No PDF behavior change, no gate-status change, no new repository, no npm publish, no reopen of R2/R6, no change to R4/R5 status.
- Worker engine defaults MUST resolve inside the packed package: `dist/engine/pdfium.wasm`, `dist/engine/pdfium_wasm_bg.wasm`, and `dist/pdfWorker.js`.
- Every task ends with a commit; run `git diff --check` before each commit.
- Security commands run under `mise exec --`.

## Review Focus

- A host installs `flowdoc-pdf` without Lexical/Yjs/Hocuspocus: `flowdoc-pdf/core` must import and render with only React installed.
- A FlowDoc consumer imports only `flowdoc/styles.css`: the built FlowDoc CSS must still contain `.lce-pdf-backdrop`, `.lce-pdf-panel`, and the text-layer rules.
- A host serves assets from a CDN: `createWorkerPdfRenderer({workerUrl, engineWasmUrl, facadeWasmUrl})` must override all three defaults without breaking the default worker path.
- A FlowDoc host passes `CommentThread[]` containing text, image, and PDF anchors to `pdfThreadsForAsset`: it must filter to the requested PDF asset without a mapping copy and without throwing on non-PDF anchors.
- An editor document with no PDF blocks must not load `flowdoc-pdf/core` or `flowdoc-pdf/pdfium`; the lazy-loading proof must still pass after `PdfProvider` moves.

---

### Task 1: Scaffold `flowdoc-pdf` and move the core contracts

**Files:**
- Create: `packages/pdf-viewer/package.json`
- Create: `packages/pdf-viewer/tsconfig.json`
- Create: `packages/pdf-viewer/tsup.config.ts`
- Create: `packages/pdf-viewer/src/css.d.ts`
- Create: `packages/pdf-viewer/src/core.ts`
- Create: `packages/pdf-viewer/src/index.ts`
- Create: `packages/pdf-viewer/src/types.ts` (copy of `packages/react/src/pdf/types.ts`)
- Create: `packages/pdf-viewer/src/renderer.ts` (copy)
- Create: `packages/pdf-viewer/src/annotations.ts` (copy)
- Create: `packages/pdf-viewer/src/annotations.test.ts` (copy, minus the FlowDoc asset-hook block)
- Modify: `packages/react/package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `PdfCommentAuthor`, `PdfCommentReply`, `PdfCommentThread` (structural viewer contract), `PdfRect`, `PdfPageInfo`, `PdfTextChar`, `PdfTextSelection`, `PdfAssetMetadata`, `PdfCommentAnchor`, `PdfViewerSource`, `PdfViewerError`, `PdfViewerProps`, `PdfDocumentHandle`, `PdfRenderer`, `PdfRendererFactory`, `PdfAnnotation`, `PdfAnnotationsAdapter`, `memoryPdfAnnotations`, `validatePdfAnnotation`.

- [ ] **Step 1: Create the package manifest**

Write `packages/pdf-viewer/package.json`:

```json
{
  "name": "flowdoc-pdf",
  "version": "0.1.0",
  "description": "Reusable React PDF viewer with PDFium WASM and annotations",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {"types": "./dist/index.d.ts", "import": "./dist/index.js"},
    "./core": {"types": "./dist/core.d.ts", "import": "./dist/core.js"},
    "./provider": {"types": "./dist/provider.d.ts", "import": "./dist/provider.js"},
    "./pdfium": {"types": "./dist/pdfium.d.ts", "import": "./dist/pdfium.js"},
    "./worker": {"types": "./dist/pdfWorker.d.ts", "import": "./dist/pdfWorker.js"},
    "./styles.css": "./dist/index.css"
  },
  "files": ["dist"],
  "sideEffects": ["*.css"],
  "scripts": {
    "build": "tsup",
    "prepack": "npm run build",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run --passWithNoTests"
  },
  "publishConfig": {"access": "public"},
  "dependencies": {
    "pdfium-wasm": "0.1.0"
  },
  "peerDependencies": {
    "react": ">=18",
    "react-dom": ">=18"
  },
  "devDependencies": {
    "@testing-library/dom": "^10.4.2",
    "@testing-library/react": "^16.3.3",
    "@types/react": "^19.2.7",
    "@types/react-dom": "^19.2.3",
    "jsdom": "^31.0.1",
    "react": "^19.3.1",
    "react-dom": "^19.3.1",
    "tsup": "^9.0.0",
    "typescript": "^5.9.3",
    "vitest": "^5.1.2"
  },
  "license": "MIT"
}
```

The export map already names entries that Task 4 and Task 5 create; until then only `.` and `./core` are used by the build.

- [ ] **Step 2: Add the TypeScript and build configs**

Write `packages/pdf-viewer/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "include": ["src", "tsup.config.ts"]
}
```

Write `packages/pdf-viewer/src/css.d.ts`:

```ts
declare module '*.css';
```

Write `packages/pdf-viewer/tsup.config.ts`:

```ts
import {defineConfig} from 'tsup';

export default defineConfig({
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
  },
  external: ['react', 'react-dom'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
```

- [ ] **Step 3: Copy the core modules**

Run:

```bash
mkdir -p packages/pdf-viewer/src
cp packages/react/src/pdf/types.ts packages/pdf-viewer/src/types.ts
cp packages/react/src/pdf/renderer.ts packages/pdf-viewer/src/renderer.ts
cp packages/react/src/pdf/annotations.ts packages/pdf-viewer/src/annotations.ts
cp packages/react/src/pdf/annotations.test.ts packages/pdf-viewer/src/annotations.test.ts
```

- [ ] **Step 4: Replace the FlowDoc comment import with the structural viewer contract**

In `packages/pdf-viewer/src/types.ts`, delete `import type {CommentThread} from '../comments/types';`. Keep the existing `PdfCommentAnchor` definition. Add `PdfCommentAuthor` and `PdfCommentReply` immediately above `PdfCommentThread`, and replace the `PdfCommentThread` definition with:

```ts
export type PdfCommentAuthor = {
  id: string;
  name: string;
  color?: string;
};

export type PdfCommentReply = {
  id: string;
  threadId: string;
  body: string;
  author: PdfCommentAuthor;
  createdAt: string;
};

/** A comment thread narrowed to a PDF anchor. */
export type PdfCommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: PdfCommentAuthor;
  anchor: PdfCommentAnchor;
  blockId?: string | null;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: PdfCommentReply[];
};
```

This keeps `PdfCommentThread` in the same position in the file and removes the last FlowDoc type import from the viewer core.

- [ ] **Step 5: Create the package entries**

Write `packages/pdf-viewer/src/core.ts`:

```ts
export * from './types';
export * from './renderer';
export * from './annotations';
```

Write `packages/pdf-viewer/src/index.ts`:

```ts
export * from './core';
```

- [ ] **Step 6: Trim the copied annotation test and confirm the package entry**

In `packages/pdf-viewer/src/annotations.test.ts`:

- Delete the `import type {AssetSummary, AssetsConfig} from '../assets/types';` line.
- Delete the `import type {PdfAssetMetadata} from './types';` line when the asset block below is removed (it is used only by that block).
- Delete the whole `describe('AssetsConfig.pdf and AssetSummary PDF metadata', ...)` block.
- Change both `from '../index'` imports to `from './core'`.

- [ ] **Step 7: Add the workspace dependency and install the link**

In `packages/react/package.json`, add to `dependencies`:

```json
"flowdoc-pdf": "0.1.0",
```

Run:

```bash
npm install
npm ls flowdoc-pdf
```

Expected: `flowdoc@0.1.0 -> ./packages/react` depends on `flowdoc-pdf@0.1.0 -> ./packages/pdf-viewer`, with no missing dependency error.

- [ ] **Step 8: Run the package checks**

Run:

```bash
npm run typecheck -w flowdoc-pdf
npm test -w flowdoc-pdf
npm run build -w flowdoc-pdf
```

Expected: all three pass; `packages/pdf-viewer/dist/index.js`, `dist/core.js`, and their `.d.ts` files exist.

- [ ] **Step 9: Commit**

```bash
git add packages/pdf-viewer packages/react/package.json package-lock.json
git commit -m "feat(pdf): scaffold the flowdoc-pdf package and core contracts"
```

---

### Task 2: Move the viewer geometry and text modules

**Files:**
- Create: `packages/pdf-viewer/src/viewer/camera.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/camera.test.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/selection.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/selection.test.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/textLayer.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/textLayer.test.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/tileScheduler.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/tileScheduler.test.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/find.ts` (copy)
- Create: `packages/pdf-viewer/src/viewer/find.test.ts` (copy)

**Interfaces:**
- Consumes: `PdfPageInfo`, `PdfTextChar`, `PdfRect` from `./types`.
- Produces: `Camera`, `buildSelectionQuads`, `pdfRectToViewport`, `viewportRectToPdf`, `buildTextSpans`, `logicalTextChars`, `readSelectionRange`, `renderTextSpans`, `findMatches`, `applyFindHighlights`, `TileScheduler`, `fullPageClip`, `selectPageTopology`, `PageTopology`, `PdfTileBuffer`.

- [ ] **Step 1: Copy the modules and tests**

Run:

```bash
mkdir -p packages/pdf-viewer/src/viewer
for f in camera selection textLayer tileScheduler find; do
  cp "packages/react/src/pdf/viewer/$f.ts" "packages/pdf-viewer/src/viewer/$f.ts"
  cp "packages/react/src/pdf/viewer/$f.test.ts" "packages/pdf-viewer/src/viewer/$f.test.ts"
done
```

The copied tests already import `../types`, which resolves to `packages/pdf-viewer/src/types.ts`. No import edits are needed.

- [ ] **Step 2: Run the viewer tests in the new package**

Run:

```bash
npm test -w flowdoc-pdf
```

Expected: PASS for the copied camera, selection, text-layer, tile-scheduler, and find suites plus the Task 1 annotation suite.

- [ ] **Step 3: Confirm the modules are internal**

Do not add exports for these modules to `src/core.ts`. They are implementation details of `PdfViewer`; the current `flowdoc` entry does not export them.

- [ ] **Step 4: Commit**

```bash
git add packages/pdf-viewer/src/viewer
git commit -m "refactor(pdf): copy the viewer geometry and text modules into flowdoc-pdf"
```

---

### Task 3: Move the annotation layer, viewer shell, threads, and CSS

**Files:**
- Create: `packages/pdf-viewer/src/viewer/annotationLayer.tsx` (copy)
- Create: `packages/pdf-viewer/src/viewer/annotationLayer.test.tsx` (copy)
- Create: `packages/pdf-viewer/src/PdfViewer.tsx` (copy)
- Create: `packages/pdf-viewer/src/PdfViewer.test.tsx` (copy)
- Create: `packages/pdf-viewer/src/pdfThreads.ts` (copy, structural thread input)
- Create: `packages/pdf-viewer/src/pdfThreads.test.tsx` (copy, structural thread input)
- Create: `packages/pdf-viewer/src/viewer.css` (copy)
- Modify: `packages/pdf-viewer/src/core.ts`
- Modify: `packages/pdf-viewer/src/index.ts`
- Modify: `packages/pdf-viewer/tsup.config.ts`

**Interfaces:**
- Consumes: `PdfAnnotation`, `PdfCommentThread`, `PdfRect`, `PdfViewerProps` from earlier tasks.
- Produces: `PdfViewer`, `pdfThreadsForAsset`, `pdfThreadsForAnnotation`, `pdfThreadAnchorRect`, `unresolvedPdfThreadCount`, and:

```ts
export type PdfThreadLike = {
  anchor: {kind: string; assetId?: string};
};

export function pdfThreadsForAsset<T extends PdfThreadLike>(
  threads: readonly T[],
  assetId: string,
): PdfCommentThread[];
```

- [ ] **Step 1: Copy the files**

Run:

```bash
cp packages/react/src/pdf/viewer/annotationLayer.tsx packages/pdf-viewer/src/viewer/annotationLayer.tsx
cp packages/react/src/pdf/viewer/annotationLayer.test.tsx packages/pdf-viewer/src/viewer/annotationLayer.test.tsx
cp packages/react/src/pdf/PdfViewer.tsx packages/pdf-viewer/src/PdfViewer.tsx
cp packages/react/src/pdf/PdfViewer.test.tsx packages/pdf-viewer/src/PdfViewer.test.tsx
cp packages/react/src/pdf/pdfThreads.ts packages/pdf-viewer/src/pdfThreads.ts
cp packages/react/src/pdf/pdfThreads.test.tsx packages/pdf-viewer/src/pdfThreads.test.tsx
cp packages/react/src/pdf/viewer.css packages/pdf-viewer/src/viewer.css
```

- [ ] **Step 2: Make `pdfThreads` accept wider FlowDoc threads**

In `packages/pdf-viewer/src/pdfThreads.ts`, replace the `CommentThread` import and the first function with:

```ts
import type {PdfAnnotation} from './annotations';
import type {PdfCommentThread, PdfRect} from './types';

/** Any record with an anchor; FlowDoc's `CommentThread` satisfies this. */
export type PdfThreadLike = {
  anchor: {kind: string; assetId?: string};
};

/** Only PDF anchors for the open asset may enter the viewer's thread layer. */
export function pdfThreadsForAsset<T extends PdfThreadLike>(
  threads: readonly T[],
  assetId: string,
): PdfCommentThread[] {
  return threads.filter(
    (thread): thread is T & PdfCommentThread =>
      thread.anchor.kind === 'pdf' && thread.anchor.assetId === assetId,
  );
}
```

Keep `pdfThreadsForAnnotation`, `pdfThreadAnchorRect`, and `unresolvedPdfThreadCount` unchanged.

- [ ] **Step 3: Update the viewer test imports**

In `packages/pdf-viewer/src/PdfViewer.test.tsx`, change `from '../index'` to `from './core'` for the package-entry imports.

In `packages/pdf-viewer/src/pdfThreads.test.tsx`:

- Delete `import type {CommentThread} from '../comments/types';`.
- Add `import {pdfThreadsForAsset, type PdfThreadLike} from './pdfThreads';`.
- Replace `threads?: CommentThread[];` with `threads?: PdfThreadLike[];` in `ViewerOptions`, and keep the existing `threads={threads as PdfCommentThread[]}` cast at the `PdfViewer` prop.
- Replace the `const textThread: CommentThread = {...}` fixture with a `PdfThreadLike` fixture that has `anchor: {kind: 'text'}`.

Add this test at the top of the suite:

```ts
it('filters wider thread records without a mapping copy', () => {
  const pdf = pdfThread({id: 'pdf-1'});
  const text: PdfThreadLike = {anchor: {kind: 'text'}};
  const image: PdfThreadLike = {
    anchor: {kind: 'image', assetId: 'asset-1'},
  };
  const wider: PdfThreadLike[] = [pdf, text, image];

  expect(pdfThreadsForAsset(wider, 'asset-1').map((thread) => thread.id)).toEqual([
    'pdf-1',
  ]);
  expect(wider).toHaveLength(3);
});
```

- [ ] **Step 4: Export the viewer and add the CSS entry**

Append to `packages/pdf-viewer/src/core.ts`:

```ts
export * from './pdfThreads';
export * from './PdfViewer';
```

Replace `packages/pdf-viewer/src/index.ts` with:

```ts
import './viewer.css';

export * from './core';
```

- [ ] **Step 5: Re-add the CSS import to the built viewer entry**

Replace `packages/pdf-viewer/tsup.config.ts` with:

```ts
import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

export default defineConfig({
  // tsup extracts the CSS import and drops it from the ESM output. Re-add it
  // only to the main viewer entry, never to the CSS-free `core` entry.
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const source = await readFile(entryUrl, 'utf8');
    if (!source.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + source);
    }
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
  },
  external: ['react', 'react-dom'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
```

- [ ] **Step 6: Run the tests and build**

Run:

```bash
npm test -w flowdoc-pdf
npm run build -w flowdoc-pdf
```

Expected: all viewer tests pass; `dist/index.css`, `dist/index.js`, and `dist/core.js` exist; `dist/index.js` begins with `import "./index.css";`; `dist/core.js` has no CSS import.

- [ ] **Step 7: Commit**

```bash
git add packages/pdf-viewer/src/viewer packages/pdf-viewer/src/PdfViewer.tsx packages/pdf-viewer/src/PdfViewer.test.tsx packages/pdf-viewer/src/pdfThreads.ts packages/pdf-viewer/src/pdfThreads.test.tsx packages/pdf-viewer/src/viewer.css packages/pdf-viewer/src/core.ts packages/pdf-viewer/src/index.ts packages/pdf-viewer/tsup.config.ts
git commit -m "refactor(pdf): move the viewer shell, threads, and styles into flowdoc-pdf"
```

---

### Task 4: Move the PDFium adapter and worker, and package the engine assets

**Files:**
- Create: `packages/pdf-viewer/src/pdfium/index.ts`
- Create: `packages/pdf-viewer/src/pdfium/pdfiumRenderer.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/pdfiumRenderer.test.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/protocol.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/pdfWorker.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/pdfWorker.test.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/workerRenderer.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/workerRenderer.test.ts` (copy)
- Create: `packages/pdf-viewer/src/pdfium/worker/pdfium-vendor.d.ts` (copy)
- Modify: `packages/pdf-viewer/src/core.ts`
- Modify: `packages/pdf-viewer/tsup.config.ts`

**Interfaces:**
- Consumes: `PdfDocumentHandle`, `PdfRenderer`, `PdfPageInfo`, `PdfRect`, `PdfTextChar` from earlier tasks.
- Produces: `createPdfiumRenderer`, `PDFIUM_MODULE_ID`, `createWorkerPdfRenderer`, `PDF_WORKER_REQUEST_TIMEOUT_MS`, `PdfWorkerTimeoutError`, `CreatePdfiumRendererOptions`, `PdfiumDocument`, `PdfiumModule`, `PdfiumPageInfo`, `PdfiumRect`, `PdfiumTextChar`, and:

```ts
export type CreateWorkerPdfRendererOptions = {
  workerFactory?: () => Worker;
  workerUrl?: string | URL;
  engineWasmUrl?: string | URL;
  facadeWasmUrl?: string | URL;
};
```

- [ ] **Step 1: Copy the engine adapter and worker**

Run:

```bash
mkdir -p packages/pdf-viewer/src/pdfium/worker
cp packages/react/src/pdf/pdfiumRenderer.ts packages/pdf-viewer/src/pdfium/pdfiumRenderer.ts
cp packages/react/src/pdf/pdfiumRenderer.test.ts packages/pdf-viewer/src/pdfium/pdfiumRenderer.test.ts
for f in protocol.ts pdfWorker.ts pdfWorker.test.ts workerRenderer.ts workerRenderer.test.ts pdfium-vendor.d.ts; do
  cp "packages/react/src/pdf/worker/$f" "packages/pdf-viewer/src/pdfium/worker/$f"
done
```

- [ ] **Step 2: Fix the relative imports**

Apply these exact changes:

- `src/pdfium/pdfiumRenderer.ts`: `./renderer` → `../renderer`; `./types` → `../types`; keep `./worker/workerRenderer`.
- `src/pdfium/pdfiumRenderer.test.ts`: `./pdfiumRenderer` stays; `./types` → `../types`; `../index` → `../core`.
- `src/pdfium/worker/protocol.ts`: `../types` → `../../types`.
- `src/pdfium/worker/pdfWorker.ts`: `../pdfiumRenderer` stays; `../types` → `../../types`.
- `src/pdfium/worker/workerRenderer.ts`: `../renderer` → `../../renderer`; `../types` → `../../types`.
- `src/pdfium/worker/workerRenderer.test.ts`: `../pdfiumRenderer` stays; `../renderer` → `../../renderer`.
- `src/pdfium/worker/pdfWorker.test.ts`: keep `./protocol`.

- [ ] **Step 3: Point the worker at package-local engine assets and add URL overrides**

In `src/pdfium/worker/workerRenderer.ts`, replace the two `../../pdfium-wasm/...` URL constants with:

```ts
const DEFAULT_ENGINE_WASM_URL = new URL('./engine/pdfium.wasm', import.meta.url);
const DEFAULT_FACADE_WASM_URL = new URL(
  './engine/pdfium_wasm_bg.wasm',
  import.meta.url,
);
```

Replace the options type and worker factory with:

```ts
export type CreateWorkerPdfRendererOptions = {
  workerFactory?: () => Worker;
  /** Overrides the packaged module worker (`dist/pdfWorker.js`). */
  workerUrl?: string | URL;
  /** Overrides the packaged PDFium engine binary. */
  engineWasmUrl?: string | URL;
  /** Overrides the packaged Rust facade binary. */
  facadeWasmUrl?: string | URL;
};

// Keep the default worker construction statically analyzable: Vite only emits
// and rewrites a worker when it sees `new Worker(new URL(...), ...)` with a
// literal path. The override path is the host's responsibility.
function defaultWorkerFactory(): Worker {
  return new Worker(new URL('./pdfWorker.js', import.meta.url), {
    type: 'module',
  });
}
```

Change `fetchBinary(url: URL)` to `fetchBinary(url: string | URL)`. Inside `createWorkerPdfRenderer`, resolve:

```ts
const workerFactory =
  options.workerFactory ??
  (options.workerUrl === undefined
    ? defaultWorkerFactory
    : () => new Worker(options.workerUrl!, {type: 'module'}));
const engineWasmUrl = options.engineWasmUrl ?? DEFAULT_ENGINE_WASM_URL;
const facadeWasmUrl = options.facadeWasmUrl ?? DEFAULT_FACADE_WASM_URL;
```

and use `fetchBinary(engineWasmUrl)` / `fetchBinary(facadeWasmUrl)` in `ensureBinaries`.

- [ ] **Step 4: Add the URL override and default-resolution tests**

Append to `src/pdfium/worker/workerRenderer.test.ts`:

```ts
it('uses explicit worker, engine, and facade URLs', async () => {
  const constructed: string[] = [];
  vi.stubGlobal(
    'Worker',
    function (url: string | URL) {
      constructed.push(String(url));
      return new FakeWorker();
    } as unknown as typeof Worker,
  );
  const renderer = createWorkerPdfRenderer({
    workerUrl: 'https://cdn.test/pdfWorker.js',
    engineWasmUrl: 'https://cdn.test/pdfium.wasm',
    facadeWasmUrl: 'https://cdn.test/facade.wasm',
  });

  const document = await openDocument(renderer);

  expect(constructed).toEqual(['https://cdn.test/pdfWorker.js']);
  expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([
    'https://cdn.test/pdfium.wasm',
    'https://cdn.test/facade.wasm',
  ]);
  document.close();
});

it('resolves the default worker and engine assets next to the package', async () => {
  const constructed: string[] = [];
  const fetched: string[] = [];
  vi.stubGlobal(
    'Worker',
    function (url: string | URL) {
      constructed.push(String(url));
      return new FakeWorker();
    } as unknown as typeof Worker,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response(new Uint8Array([0, 97, 115, 109]));
    }),
  );

  const document = await openDocument(createWorkerPdfRenderer());

  expect(constructed[0]).toMatch(/pdfWorker\.js$/);
  expect(fetched.map((url) => new URL(url).pathname)).toEqual([
    expect.stringMatching(/\/engine\/pdfium\.wasm$/),
    expect.stringMatching(/\/engine\/pdfium_wasm_bg\.wasm$/),
  ]);
  document.close();
});
```

- [ ] **Step 5: Create the `pdfium` entry and export it from core**

Write `packages/pdf-viewer/src/pdfium/index.ts`:

```ts
export {createPdfiumRenderer, PDFIUM_MODULE_ID} from './pdfiumRenderer';
export type {
  CreatePdfiumRendererOptions,
  PdfiumDocument,
  PdfiumModule,
  PdfiumPageInfo,
  PdfiumRect,
  PdfiumTextChar,
} from './pdfiumRenderer';
export {
  createWorkerPdfRenderer,
  PDF_WORKER_REQUEST_TIMEOUT_MS,
  PdfWorkerTimeoutError,
} from './worker/workerRenderer';
export type {CreateWorkerPdfRendererOptions} from './worker/workerRenderer';
```

Append to `packages/pdf-viewer/src/core.ts`:

```ts
export * from './pdfium';
```

- [ ] **Step 6: Add the worker entries and copy the engine artifacts**

Replace `packages/pdf-viewer/tsup.config.ts` with:

```ts
import {cp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

const ENGINE_ASSETS = [
  ['../pdfium-wasm/vendor/pdfium/pdfium.wasm', 'pdfium.wasm'],
  ['../pdfium-wasm/pkg/pdfium_wasm_bg.wasm', 'pdfium_wasm_bg.wasm'],
  ['../pdfium-wasm/vendor/pdfium/LICENSE.md', 'LICENSE.md'],
  ['../pdfium-wasm/vendor/pdfium/THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['../pdfium-wasm/vendor/pdfium/provenance.json', 'provenance.json'],
] as const;

async function copyEngineAssets() {
  const engineDir = new URL('./dist/engine/', import.meta.url);
  await mkdir(engineDir, {recursive: true});
  for (const [from, to] of ENGINE_ASSETS) {
    await cp(new URL(from, import.meta.url), new URL(to, engineDir));
  }
}

export default defineConfig({
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const source = await readFile(entryUrl, 'utf8');
    if (!source.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + source);
    }
    await copyEngineAssets();
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    pdfium: 'src/pdfium/index.ts',
    pdfWorker: 'src/pdfium/worker/pdfWorker.ts',
    pdfWorkerRenderer: 'src/pdfium/worker/workerRenderer.ts',
  },
  external: ['react', 'react-dom'],
  // The worker must be directly executable as a browser module worker.
  noExternal: ['pdfium-wasm', 'pako'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
```

- [ ] **Step 7: Run the engine tests and build**

Run:

```bash
npm test -w flowdoc-pdf
npm run build -w flowdoc-pdf
test -f packages/pdf-viewer/dist/engine/pdfium.wasm
test -f packages/pdf-viewer/dist/engine/pdfium_wasm_bg.wasm
test -f packages/pdf-viewer/dist/pdfWorker.js
test -f packages/pdf-viewer/dist/pdfWorkerRenderer.js
```

Expected: all tests pass, the build succeeds, and all four files exist.

- [ ] **Step 8: Commit**

```bash
git add packages/pdf-viewer/src/pdfium packages/pdf-viewer/src/core.ts packages/pdf-viewer/tsup.config.ts
git commit -m "feat(pdf): package the PDFium adapter, worker, and engine assets in flowdoc-pdf"
```

---

### Task 5: Move `PdfProvider` and prove the standalone provider contract

**Files:**
- Create: `packages/pdf-viewer/src/PdfProvider.tsx` (copy)
- Create: `packages/pdf-viewer/src/provider.test.tsx`
- Modify: `packages/pdf-viewer/src/core.ts`
- Modify: `packages/pdf-viewer/tsup.config.ts`

**Interfaces:**
- Consumes: `PdfAnnotationsAdapter`, `PdfRenderer`, `PdfCommentThread`, `PdfCreateThreadInput`.
- Produces: `PdfProvider`, `usePdf`, `usePdfThumbnailScope`, `PdfProviderProps`, `PdfProviderValue`, `PdfThumbnailScope`, `PDF_THUMBNAIL_MAX_EDGE`, `PDF_THUMBNAIL_CACHE_MAX_ENTRIES`.

- [ ] **Step 1: Copy the provider**

```bash
cp packages/react/src/pdf/PdfProvider.tsx packages/pdf-viewer/src/PdfProvider.tsx
```

Its imports (`./annotations`, `./renderer`, `./types`) already resolve inside `src`.

Update the two package-internal comments on `PdfThumbnailScope` and
`usePdfThumbnailScope`: they are now exported through `flowdoc-pdf/provider`
for FlowDoc's block, while `PdfProvider`/`usePdf` remain the public viewer
wiring.

- [ ] **Step 2: Write the standalone provider test**

Write `packages/pdf-viewer/src/provider.test.tsx`:

```tsx
// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it} from 'vitest';
import {
  PDF_THUMBNAIL_MAX_EDGE,
  PdfProvider,
  usePdf,
  usePdfThumbnailScope,
} from './PdfProvider';
import type {PdfRenderer} from './renderer';

afterEach(cleanup);

function Probe() {
  const pdf = usePdf();
  const scope = usePdfThumbnailScope();
  return <output>{`${pdf === null ? 'none' : 'pdf'}:${
    scope === null ? 'none' : 'scope'
  }`}</output>;
}

describe('PdfProvider package contract', () => {
  it('is a safe no-op without a value', () => {
    render(
      <PdfProvider>
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('none:none');
  });

  it('provides the wired value and a thumbnail scope', () => {
    const renderer: PdfRenderer = {
      open: async () => {
        throw new Error('unused');
      },
    };
    render(
      <PdfProvider value={{renderer, loadBytes: async () => new ArrayBuffer(0)}}>
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('pdf:scope');
  });

  it('withholds the scope when pdfEnabled is false', () => {
    const renderer: PdfRenderer = {
      open: async () => {
        throw new Error('unused');
      },
    };
    render(
      <PdfProvider
        value={{pdfEnabled: false, renderer, loadBytes: async () => new ArrayBuffer(0)}}
      >
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('pdf:none');
  });

  it('exports the cover budget', () => {
    expect(PDF_THUMBNAIL_MAX_EDGE).toBe(320);
  });
});
```

- [ ] **Step 3: Export the provider and add the subpath entry**

Append to `packages/pdf-viewer/src/core.ts`:

```ts
export * from './PdfProvider';
```

Add to the `entry` object in `packages/pdf-viewer/tsup.config.ts`:

```ts
provider: 'src/PdfProvider.tsx',
```

- [ ] **Step 4: Run the tests and build**

Run:

```bash
npm test -w flowdoc-pdf
npm run build -w flowdoc-pdf
test -f packages/pdf-viewer/dist/provider.js
test -f packages/pdf-viewer/dist/provider.d.ts
```

Expected: all tests pass and the provider entry exists.

- [ ] **Step 5: Commit**

```bash
git add packages/pdf-viewer/src/PdfProvider.tsx packages/pdf-viewer/src/provider.test.tsx packages/pdf-viewer/src/core.ts packages/pdf-viewer/tsup.config.ts
git commit -m "feat(pdf): move the PDF provider into flowdoc-pdf"
```

---

### Task 6: Swap FlowDoc onto `flowdoc-pdf` and delete the duplicated viewer

**Files:**
- Delete: `packages/react/src/pdf/PdfViewer.tsx`
- Delete: `packages/react/src/pdf/PdfViewer.test.tsx`
- Delete: `packages/react/src/pdf/annotations.ts`
- Delete: `packages/react/src/pdf/annotations.test.ts`
- Delete: `packages/react/src/pdf/renderer.ts`
- Delete: `packages/react/src/pdf/types.ts`
- Delete: `packages/react/src/pdf/pdfThreads.ts`
- Delete: `packages/react/src/pdf/pdfThreads.test.tsx`
- Delete: `packages/react/src/pdf/pdfiumRenderer.ts`
- Delete: `packages/react/src/pdf/pdfiumRenderer.test.ts`
- Delete: `packages/react/src/pdf/PdfProvider.tsx`
- Delete: `packages/react/src/pdf/viewer.css`
- Delete: `packages/react/src/pdf/viewer/` (all files)
- Delete: `packages/react/src/pdf/worker/` (all files)
- Modify: `packages/react/src/index.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/assets/types.ts`
- Modify: `packages/react/src/pdf/PdfNode.tsx`
- Modify: `packages/react/src/pdf/httpAnnotations.ts`
- Modify: `packages/react/src/pdf/httpAnnotations.test.ts`
- Modify: `packages/react/src/pdf/PdfProvider.test.tsx`
- Modify: `packages/react/src/pdf/lazy.test.ts`
- Create: `packages/react/src/assets/pdfHooks.test.ts`
- Create: `packages/react/src/pdf/pdfContract.test.ts`
- Modify: `packages/react/tsup.config.ts`
- Modify: `packages/react/package.json`
- Create: `packages/react/vitest.config.ts`

**Interfaces:**
- Consumes: `flowdoc-pdf/core`, `flowdoc-pdf/provider`, `flowdoc-pdf/pdfium`, and `flowdoc-pdf/styles.css` from Tasks 1–5.
- Produces: the unchanged public `flowdoc` PDF export surface, now backed by the package; `CommentThread` structural compatibility is proven by `pdfContract.test.ts`.

- [ ] **Step 1: Delete the moved implementation and tests**

Before deleting anything, copy the `AssetsConfig.pdf and AssetSummary PDF metadata` describe block out of `packages/react/src/pdf/annotations.test.ts` into a scratch buffer (or directly into `packages/react/src/assets/pdfHooks.test.ts` per Step 5). Step 5 depends on that block surviving this deletion.

Run:

```bash
git rm packages/react/src/pdf/PdfViewer.tsx \
  packages/react/src/pdf/PdfViewer.test.tsx \
  packages/react/src/pdf/annotations.ts \
  packages/react/src/pdf/annotations.test.ts \
  packages/react/src/pdf/renderer.ts \
  packages/react/src/pdf/types.ts \
  packages/react/src/pdf/pdfThreads.ts \
  packages/react/src/pdf/pdfThreads.test.tsx \
  packages/react/src/pdf/pdfiumRenderer.ts \
  packages/react/src/pdf/pdfiumRenderer.test.ts \
  packages/react/src/pdf/PdfProvider.tsx \
  packages/react/src/pdf/viewer.css
git rm -r packages/react/src/pdf/viewer packages/react/src/pdf/worker
```

Expected remaining PDF files in `flowdoc`: `PdfNode.tsx`, `PdfNode.test.tsx`, `PdfExtension.ts`, `PdfProvider.test.tsx`, `lazy.test.ts`, `httpAnnotations.ts`, `httpAnnotations.test.ts`.

- [ ] **Step 2: Rewire the package entry**

In `packages/react/src/index.ts`:

- Replace `import './pdf/viewer.css';` with `import 'flowdoc-pdf/styles.css';`.
- Replace the entire PDF export block with:

```ts
export {PdfViewer} from 'flowdoc-pdf/core';
export {PdfViewerError} from 'flowdoc-pdf/core';
export type {
  PdfAssetMetadata,
  PdfCommentAnchor,
  PdfCommentAuthor,
  PdfCommentReply,
  PdfCommentThread,
  PdfCreateThreadInput,
  PdfPageInfo,
  PdfRect,
  PdfTextChar,
  PdfTextSelection,
  PdfViewerErrorCode,
  PdfViewerProps,
  PdfViewerSource,
} from 'flowdoc-pdf/core';
export type {
  PdfAnnotation,
  PdfAnnotationGeometry,
  PdfAnnotationKind,
  PdfAnnotationsAdapter,
} from 'flowdoc-pdf/core';
export {memoryPdfAnnotations, validatePdfAnnotation} from 'flowdoc-pdf/core';
export {
  createHttpPdfAnnotationsAdapter,
  PdfAnnotationsAdapterError,
} from './pdf/httpAnnotations';
export type {HttpPdfAnnotationsAdapterOptions} from './pdf/httpAnnotations';
export type {
  PdfDocumentHandle,
  PdfRenderer,
  PdfRendererFactory,
} from 'flowdoc-pdf/core';
export {PdfExtension} from './pdf/PdfExtension';
export {PdfProvider, usePdf} from 'flowdoc-pdf/core';
export type {PdfProviderProps, PdfProviderValue} from 'flowdoc-pdf/core';
export {
  $createPdfNode,
  $isPdfNode,
  PDF_NODE_TYPE,
  PDF_NODE_VERSION,
  PdfNode,
  PdfThumbnail,
} from './pdf/PdfNode';
export type {
  PdfNodePayload,
  PdfThumbnailProps,
  SerializedPdfNode,
} from './pdf/PdfNode';
export {createPdfiumRenderer, PDFIUM_MODULE_ID} from 'flowdoc-pdf/pdfium';
export {
  createWorkerPdfRenderer,
  PDF_WORKER_REQUEST_TIMEOUT_MS,
  PdfWorkerTimeoutError,
} from 'flowdoc-pdf/core';
export type {CreateWorkerPdfRendererOptions} from 'flowdoc-pdf/core';
export type {
  CreatePdfiumRendererOptions,
  PdfiumDocument,
  PdfiumModule,
  PdfiumPageInfo,
  PdfiumRect,
  PdfiumTextChar,
} from 'flowdoc-pdf/pdfium';
```

- [ ] **Step 3: Rewire the FlowDoc consumers**

Apply these imports:

- `packages/react/src/CollaborativeEditor.tsx`: `import {PdfProvider} from 'flowdoc-pdf/provider';`
- `packages/react/src/types.ts`: `import type {PdfProviderValue} from 'flowdoc-pdf/provider';`
- `packages/react/src/assets/types.ts`: `import type {PdfAssetMetadata} from 'flowdoc-pdf/core';`
- `packages/react/src/pdf/PdfNode.tsx`: `import {PdfViewer} from 'flowdoc-pdf/core';` and `import {usePdf, usePdfThumbnailScope} from 'flowdoc-pdf/provider';`
- `packages/react/src/pdf/httpAnnotations.ts`: import `PdfAnnotation`, `PdfAnnotationsAdapter`, and `validatePdfAnnotation` from `'flowdoc-pdf/core'`; keep `CommentsApiError` from `'../comments/httpAdapter'`.

- [ ] **Step 4: Update the FlowDoc tests**

In `packages/react/src/pdf/PdfProvider.test.tsx`:

- Import `PdfCommentThread`, `PdfViewerProps`, `PdfDocumentHandle`, `PdfRenderer`, and `memoryPdfAnnotations` from `'flowdoc-pdf/core'`.
- Import `PDF_THUMBNAIL_MAX_EDGE`, `PdfProvider`, `usePdf`, and `PdfProviderValue` from `'flowdoc-pdf/provider'`.
- Keep the `../index` entry checks.
- Replace `vi.mock('./PdfViewer', ...)` with:

```ts
vi.mock('flowdoc-pdf/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('flowdoc-pdf/core')>();
  return {
    ...actual,
    PdfViewer: function PdfViewerRecorder(
      props: Parameters<typeof actual.PdfViewer>[0],
    ) {
      recordedViewerProps.push(props);
      return actual.PdfViewer(props);
    },
  };
});
```

In `packages/react/src/pdf/httpAnnotations.test.ts`, change `from './annotations'` to `from 'flowdoc-pdf/core'`.

In `packages/react/src/pdf/lazy.test.ts`:

- Keep the `./pdf/PdfNode` and `./pdf/PdfExtension` mocks.
- Delete the mocks for `./PdfViewer`, `./annotations`, `./renderer`, `./pdfiumRenderer`, and `./types`.
- Add:

```ts
vi.mock('flowdoc-pdf/core', () => {
  pdfModuleLoads.add('flowdoc-pdf/core');
  return {
    PdfViewer: () => null,
    PdfViewerError: class PdfViewerError extends Error {},
    memoryPdfAnnotations: () => ({
      create: vi.fn(),
      delete: vi.fn(),
      list: vi.fn(async () => []),
      update: vi.fn(),
    }),
    validatePdfAnnotation: () => undefined,
  };
});
vi.mock('flowdoc-pdf/pdfium', () => {
  pdfModuleLoads.add('flowdoc-pdf/pdfium');
  return {
    PDFIUM_MODULE_ID: 'pdfium-wasm',
    createPdfiumRenderer: () => {
      throw new Error('pdf module must not load');
    },
  };
});
```

Update the header comment: `flowdoc-pdf/provider` is the one allowed eager import; `flowdoc-pdf/core` and `flowdoc-pdf/pdfium` are the forbidden engine-reaching entries.

- [ ] **Step 5: Move the asset-hook assertions into FlowDoc**

Before deleting `packages/react/src/pdf/annotations.test.ts` in Step 1, copy its
`AssetsConfig.pdf and AssetSummary PDF metadata` describe block verbatim into
`packages/react/src/assets/pdfHooks.test.ts`. Add the imports the block needs:

```ts
import {describe, expect, it} from 'vitest';
import type {PdfAssetMetadata} from 'flowdoc-pdf/core';
import type {AssetSummary, AssetsConfig} from './types';
```

Do not change the assertions; this is a move of the FlowDoc asset-hook contract
out of the viewer package.

- [ ] **Step 6: Add the structural comment-contract test**

Create `packages/react/src/pdf/pdfContract.test.ts`:

```ts
import {describe, expect, it} from 'vitest';
import {pdfThreadsForAsset, type PdfCommentThread} from 'flowdoc-pdf/core';
import type {CommentThread} from '../comments/types';

const pdfThread: PdfCommentThread = {
  id: 'thread-1',
  documentId: 'doc-1',
  quote: 'quote',
  body: 'body',
  author: {id: 'user-1', name: 'User'},
  anchor: {
    kind: 'pdf',
    assetId: 'asset-1',
    annotationId: 'annotation-1',
    page: 0,
  },
  resolved: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  replies: [],
};

describe('FlowDoc and flowdoc-pdf comment contracts', () => {
  it('keeps viewer threads assignable to FlowDoc comment threads', () => {
    const flowdocThread: CommentThread = pdfThread;
    expect(flowdocThread.anchor.kind).toBe('pdf');
  });

  it('filters mixed FlowDoc threads without a mapping copy', () => {
    const mixed: CommentThread[] = [
      pdfThread,
      {...pdfThread, id: 'text-thread', anchor: {kind: 'text'}},
      {
        ...pdfThread,
        id: 'image-thread',
        anchor: {kind: 'image', assetId: 'asset-1', x: 0.5, y: 0.5},
      },
    ];

    expect(pdfThreadsForAsset(mixed, 'asset-1').map((thread) => thread.id)).toEqual([
      'thread-1',
    ]);
    expect(mixed).toHaveLength(3);
  });
});
```

- [ ] **Step 7: Add the FlowDoc Vitest aliases**

Write `packages/react/vitest.config.ts`:

```ts
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vitest/config';

const source = (path: string) =>
  fileURLToPath(new URL(`../pdf-viewer/src/${path}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {find: /^flowdoc-pdf\/styles\.css$/, replacement: source('viewer.css')},
      {find: /^flowdoc-pdf\/provider$/, replacement: source('PdfProvider.tsx')},
      {find: /^flowdoc-pdf\/pdfium$/, replacement: source('pdfium/index.ts')},
      {find: /^flowdoc-pdf\/core$/, replacement: source('core.ts')},
      {find: /^flowdoc-pdf$/, replacement: source('core.ts')},
    ],
  },
});
```

Aliasing the root to `core.ts` keeps tests CSS-free while still exercising the package's full core surface.

- [ ] **Step 8: Simplify the FlowDoc build**

Replace `packages/react/tsup.config.ts` with:

```ts
import {readFile, writeFile} from 'node:fs/promises';
import {defineConfig} from 'tsup';

const cssBanner = 'import "./index.css";\n';

export default defineConfig({
  async onSuccess() {
    const entryUrl = new URL('./dist/index.js', import.meta.url);
    const source = await readFile(entryUrl, 'utf8');
    if (!source.startsWith(cssBanner)) {
      await writeFile(entryUrl, cssBanner + source);
    }
  },
  clean: true,
  dts: true,
  entry: {
    index: 'src/index.ts',
  },
  external: ['react', 'react-dom'],
  format: ['esm'],
  platform: 'browser',
  sourcemap: true,
  target: 'es2020',
});
```

In `packages/react/package.json`, add:

```json
"prebuild": "npm run build -w flowdoc-pdf",
"pretypecheck": "npm run build -w flowdoc-pdf",
```

- [ ] **Step 9: Run the FlowDoc checks**

Run:

```bash
npm run build -w flowdoc-pdf
npm test -w flowdoc
npm run typecheck -w flowdoc
npm run build -w flowdoc
node -e "const fs=require('fs'); const css=fs.readFileSync('packages/react/dist/index.css','utf8'); for (const s of ['.lce-pdf-backdrop','.lce-pdf-panel','.lce-pdf-text-layer']) { if (!css.includes(s)) throw new Error('missing '+s); } console.log('flowdoc CSS contains viewer rules');"
```

Expected: all tests pass, typecheck and build pass, and the CSS check prints `flowdoc CSS contains viewer rules`.

- [ ] **Step 10: Commit**

```bash
git add -A packages/react
git commit -m "refactor(pdf): consume flowdoc-pdf from FlowDoc"
```

---

### Task 7: Make the engine package publishable and clean the dependency graph

**Files:**
- Modify: `packages/pdfium-wasm/package.json`
- Modify: `packages/react/package.json`
- Modify: `package-lock.json`

**Interfaces:**
- Consumes: the swapped FlowDoc from Task 6.
- Produces: `pdfium-wasm` without `private`, with `publishConfig`; FlowDoc no longer declares a direct engine dependency.

- [ ] **Step 1: Make `pdfium-wasm` publishable**

In `packages/pdfium-wasm/package.json`, remove `"private": true` and add:

```json
"publishConfig": {"access": "public"},
```

Keep the existing `files` list (`js`, `pkg`, `vendor/pdfium`) and `license: "MIT"`.

- [ ] **Step 2: Remove FlowDoc's direct engine dependency**

In `packages/react/package.json`, delete:

```json
"pdfium-wasm": "*",
```

Keep `"flowdoc-pdf": "0.1.0"`.

- [ ] **Step 3: Refresh the lockfile and verify one engine copy**

Run:

```bash
npm install
npm ls flowdoc-pdf pdfium-wasm
```

Expected: one `flowdoc-pdf@0.1.0 -> ./packages/pdf-viewer` and one `pdfium-wasm@0.1.0 -> ./packages/pdfium-wasm`; no duplicate engine versions.

- [ ] **Step 4: Verify the engine tarball contents**

Run:

```bash
npm pack -w pdfium-wasm --dry-run --json > /tmp/pdfium-pack.json
node -e "const p=require('/tmp/pdfium-pack.json'); const files=p[0].files.map(f=>f.path); for (const f of ['js/index.mjs','pkg/pdfium_wasm_bg.wasm','vendor/pdfium/pdfium.wasm','vendor/pdfium/THIRD_PARTY_NOTICES.md']) { if (!files.includes(f)) throw new Error('missing '+f); } console.log('pdfium-wasm tarball complete');"
```

If the worktree has no generated `pkg/` or `vendor/pdfium/pdfium.wasm`, run `mise run pdf:build` first and repeat.

- [ ] **Step 5: Commit**

```bash
git add packages/pdfium-wasm/package.json packages/react/package.json package-lock.json
git commit -m "chore(pdf): make pdfium-wasm publishable and narrow FlowDoc dependencies"
```

---

### Task 8: Add the package integrity check and wire the build/CI order

**Files:**
- Create: `scripts/pdf-package-check.mjs`
- Modify: `package.json`
- Modify: `mise.toml`
- Modify: `apps/flowdoc-app/web/vite.config.ts`
- Modify: `scripts/security-release-manifest.json`

**Interfaces:**
- Consumes: built `flowdoc-pdf`, `flowdoc`, and `pdfium-wasm` artifacts.
- Produces: `npm run pack:pdf`, which verifies the tarball file list, engine hash, CSS contract, and the absence of editor imports.

- [ ] **Step 1: Write the package integrity check**

Create `scripts/pdf-package-check.mjs`:

```js
#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerDist = path.join(root, 'packages/pdf-viewer/dist');
const flowdocCss = path.join(root, 'packages/react/dist/index.css');
const engineSha256 =
  'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

function fail(message) {
  console.error(`pdf package check: ${message}`);
  process.exit(1);
}

for (const file of ['dist/index.js', 'dist/core.js', 'dist/provider.js', 'dist/index.css']) {
  if (!existsSync(path.join(root, 'packages/pdf-viewer', file))) {
    fail(`${file} is missing; run npm run build first`);
  }
}
if (!existsSync(flowdocCss)) {
  fail('packages/react/dist/index.css is missing; run npm run build first');
}

// `dist/core.js` must be a valid ESM module with no editor imports. The
// static scan below proves the absence of editor packages; this import
// proves the emitted file is loadable on its own.
await import(pathToFileURL(path.join(viewerDist, 'core.js')).href);

const pack = JSON.parse(
  execFileSync('npm', ['pack', '-w', 'flowdoc-pdf', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }),
);
const files = new Set(pack[0].files.map((entry) => entry.path));
const required = [
  'dist/index.js',
  'dist/core.js',
  'dist/provider.js',
  'dist/pdfium.js',
  'dist/pdfWorker.js',
  'dist/pdfWorkerRenderer.js',
  'dist/index.css',
  'dist/index.d.ts',
  'dist/core.d.ts',
  'dist/provider.d.ts',
  'dist/pdfium.d.ts',
  'dist/engine/pdfium.wasm',
  'dist/engine/pdfium_wasm_bg.wasm',
  'dist/engine/LICENSE.md',
  'dist/engine/THIRD_PARTY_NOTICES.md',
  'dist/engine/provenance.json',
];
for (const file of required) {
  if (!files.has(file)) fail(`tarball is missing ${file}`);
}

const engine = readFileSync(path.join(viewerDist, 'engine/pdfium.wasm'));
const digest = createHash('sha256').update(engine).digest('hex');
if (digest !== engineSha256) {
  fail(`dist/engine/pdfium.wasm sha256 ${digest} != ${engineSha256}`);
}

for (const file of readdirSync(viewerDist, {recursive: true})) {
  if (!/\.(js|d\.ts)$/.test(file)) continue;
  const source = readFileSync(path.join(viewerDist, file), 'utf8');
  if (/\bfrom\s+["'](lexical|yjs|@hocuspocus)/.test(source)) {
    fail(`dist/${file} imports an editor package`);
  }
}

const distScripts = readdirSync(viewerDist, {recursive: true}).filter((file) =>
  file.endsWith('.js'),
);
const distSource = distScripts
  .map((file) => readFileSync(path.join(viewerDist, file), 'utf8'))
  .join('\n');
for (const asset of ['./pdfWorker.js', './engine/pdfium.wasm', './engine/pdfium_wasm_bg.wasm']) {
  if (!distSource.includes(asset)) {
    fail(`the built viewer does not reference ${asset}`);
  }
}

const css = readFileSync(flowdocCss, 'utf8');
for (const selector of ['.lce-pdf-backdrop', '.lce-pdf-panel', '.lce-pdf-text-layer']) {
  if (!css.includes(selector)) fail(`flowdoc CSS is missing ${selector}`);
}

console.log('pdf package check passed');
```

- [ ] **Step 2: Add the root script**

In root `package.json`, add to `scripts`:

```json
"pack:pdf": "node scripts/pdf-package-check.mjs",
```

Also update `prebuild` and `pretypecheck` so the package is built before any workspace that consumes it:

```json
"prebuild": "npm run build -w flowdoc-pdf && npm run build -w flowdoc-canonical",
"pretypecheck": "npm run build -w flowdoc-pdf && npm run build -w flowdoc-canonical && npm run build -w flowdoc && npm run build -w flowdoc-template-authoring",
```

- [ ] **Step 3: Add the package check to the mise CI gate**

In `mise.toml`, add a task after `pack-react`:

```toml
[tasks."pack-pdf"]
description = "Verify the publishable flowdoc-pdf tarball and viewer wiring"
run = "npm run pack:pdf"
```

Append `&& npm run pack:pdf` to the `[tasks.ci]` `run` string, after `npm run pack:react`.

- [ ] **Step 4: Record the intentional manifest changes for the security gate**

The supply-chain gate (`scripts/tree-security-release-checks.mjs`) fails on any
manifest delta that is not listed with its exact SHA-256 in
`scripts/security-release-manifest.json`. This extraction changes five
manifests, so update the allowlist after the `package.json` edits above and
before running the security check.

Run:

```bash
node -e "const {createHash}=require('crypto'); const fs=require('fs'); for (const f of ['package.json','package-lock.json','packages/react/package.json','packages/pdfium-wasm/package.json','packages/pdf-viewer/package.json']) console.log(f, createHash('sha256').update(fs.readFileSync(f)).digest('hex'))"
```

Then, in `scripts/security-release-manifest.json`:

- Replace the `sha256` for `package.json`, `package-lock.json`,
  `packages/react/package.json`, and `packages/pdfium-wasm/package.json` with
  the values printed above.
- Add a new entry for `packages/pdf-viewer/package.json`.
- Keep the reasons concrete:
  - `package.json`: adds the `flowdoc-pdf` prebuild/pretypecheck order and `pack:pdf`; no new third-party dependency.
  - `package-lock.json`: adds the `flowdoc-pdf` workspace link and moves `pdfium-wasm` from a direct `flowdoc` dependency to a `flowdoc-pdf` dependency; no version upgrade.
  - `packages/react/package.json`: replaces the direct `pdfium-wasm` dependency with `flowdoc-pdf`; no editor dependency change.
  - `packages/pdfium-wasm/package.json`: removes `private` and adds `publishConfig`; no dependency change.
  - `packages/pdf-viewer/package.json`: new first-party MIT package; React peer only and the reviewed workspace `pdfium-wasm` dependency.

Verify the allowlist matches the working tree:

```bash
mise exec -- npm run security:check
```

Expected: the manifest stage reports reviewed intentional deltas, the audit is
clean, and the license/notices inventory passes. If the gate reports a
different hash, recompute after the last manifest edit rather than editing the
allowlist by hand.

- [ ] **Step 5: Exclude the new package from Vite pre-bundling**

In `apps/flowdoc-app/web/vite.config.ts`, change:

```ts
exclude: ['pdfium-wasm', 'flowdoc'],
```

to:

```ts
exclude: ['pdfium-wasm', 'flowdoc', 'flowdoc-pdf'],
```

This keeps the in-place workspace rebuild visible to the dev server, including the worker and engine assets.

- [ ] **Step 6: Build and run the package check**

Run:

```bash
npm run build
npm run pack:pdf
```

Expected: the build succeeds and the check prints `pdf package check passed`.

- [ ] **Step 7: Commit**

```bash
git add scripts/pdf-package-check.mjs scripts/security-release-manifest.json package.json mise.toml apps/flowdoc-app/web/vite.config.ts
git commit -m "test(pdf): verify the flowdoc-pdf package and wire the build order"
```

---

### Task 9: Run the full verification and record the extraction

**Files:**
- Modify: `docs/superpowers/specs/2026-12-10-pdf-package-extraction-design.md`
- Modify: `reports/pdf-release-gate.md`

**Interfaces:**
- Consumes: all prior tasks.
- Produces: a recorded verification result and an explicit statement that the extraction did not change R4/R5.

- [ ] **Step 1: Run typecheck, tests, and the build**

Run:

```bash
mise exec -- npm run typecheck
mise exec -- npm test
mise exec -- npm run build
```

Expected: all three pass from the worktree. If the engine artifacts are absent, run `mise run pdf:build` first; do not skip the build.

- [ ] **Step 2: Run the packaging and security checks**

Run:

```bash
mise exec -- npm run pack:react
mise exec -- npm run pack:pdf
mise exec -- npm run security:check
```

Expected: both tarball checks pass, `pdf package check passed` prints, and the security gate reports manifests, audit, licenses, and notices clean.

- [ ] **Step 3: Run the browser proof**

Run:

```bash
mise exec -- npx playwright test --config=scripts/pdf-probe/playwright.config.ts active-content.spec.ts
```

Expected: 18/18 pass across Chromium and WebKit. If browsers are not installed, run `npx playwright install --with-deps chromium webkit` first; a skipped probe is not a pass.

- [ ] **Step 4: Run the showcase E2E when Docker is available**

Run:

```bash
node scripts/pdf-e2e.mjs
```

Expected: Chromium and WebKit showcase proofs pass. If Docker is unavailable, record that CI owns this step in the task notes; do not claim it ran locally.

- [ ] **Step 5: Record the extraction without changing the gate**

In `docs/superpowers/specs/2026-12-10-pdf-package-extraction-design.md`, change:

```markdown
**Status:** proposed; awaiting approval
```

to:

```markdown
**Status:** approved; implementation plan at
`docs/superpowers/plans/2026-12-10-pdf-package-extraction.md`.
```

Append to `reports/pdf-release-gate.md`:

```markdown
## Package extraction (2026-12-10)

The PDF viewer, provider, PDFium adapter, and worker now live in the
`flowdoc-pdf` workspace package (`packages/pdf-viewer`). FlowDoc keeps the
Lexical block, extension, asset hooks, comments integration, and HTTP
annotation adapter, and re-exports the same PDF surface from
`flowdoc-pdf/core` and `flowdoc-pdf/pdfium`.

This is a package-boundary change only: PDF behavior, the R2/R6 acceptance,
and the R3 active-content proof are unchanged. **R4 remains open** (the manual
visual corpus pass is not signed) and **R5 remains deferred** (no iPad release
or support claim).
```

- [ ] **Step 6: Commit**

```bash
git add docs/superpowers/specs/2026-12-10-pdf-package-extraction-design.md reports/pdf-release-gate.md
git commit -m "docs(pdf): record the flowdoc-pdf package extraction"
```

---

## Self-Review

**Spec coverage:** Package boundaries and entries (Tasks 1–5), FlowDoc preservation and re-exports (Task 6), comment contract and HTTP adapter ownership (Tasks 1 and 6), worker asset packaging and URL overrides (Task 4), CSS continuity (Tasks 3 and 6), engine publishability (Task 7), package/CI verification and the reviewed manifest deltas (Task 8), and gate-status preservation (Task 9).

**Type consistency:** `PdfThreadLike`, `PdfCommentThread`, `PdfCommentAuthor`, `PdfCommentReply`, `CreateWorkerPdfRendererOptions` (`workerUrl`, `engineWasmUrl`, `facadeWasmUrl`), and the `flowdoc-pdf/*` export names are used identically across tasks.

**Review Focus coverage:** standalone core import and lazy loading (Tasks 6 and 8), CSS continuity (Tasks 6 and 8), URL overrides (Task 4), mixed-anchor thread filtering (Tasks 3 and 6), and the absence of editor imports in the package (Tasks 6 and 8).
