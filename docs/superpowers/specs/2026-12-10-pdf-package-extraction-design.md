# PDF viewer package extraction — design

**Date:** 2026-12-10
**Status:** approved; implementation plan at
`docs/superpowers/plans/2026-12-10-pdf-package-extraction.md`.
**Scope:** monorepo package extraction only. No new repository, no new PDF
features, no production-gate change.

## Intent

Make the PDF review surface reusable outside FlowDoc without carrying the
editor stack. Today `packages/react/src/pdf` is ~13k lines inside the `flowdoc`
package, and `flowdoc` depends on Lexical, Yjs, Hocuspocus, and the editor
extensions. A host that only needs a PDF viewer cannot install the viewer
without inheriting that graph.

The engine is already a separate private workspace package:
`packages/pdfium-wasm`. The viewer is the missing boundary.

## Goals

- Add a standalone `flowdoc-pdf` workspace package containing the React viewer,
  text layer, annotation layer, renderer contracts, worker renderer, and the
  default PDFium entry point.
- Keep `flowdoc` as the Lexical/asset/comments integration layer:
  `PdfNode`, `PdfExtension`, `PdfThumbnail`, asset hooks, and FlowDoc-specific
  adapters.
- Preserve the current public `flowdoc` exports as re-exports so existing hosts
  do not change imports.
- Make `pdfium-wasm` publishable (remove `private`) as a dependency of the
  PDFium entry point.
- Prove the boundary with package-level tests and an `npm pack` check.
- Keep the security gate, corpus, active-content probes, and R4 review in the
  monorepo and in force.

## Non-goals

- Moving to a separate repository. That is a later step after the package
  boundary is stable.
- Splitting the server, BFF, annotation HTTP adapter, or comments persistence.
- Changing the PDF behavioral contract, viewer UX, or gate status.
- Publishing to npm as part of this change. Publishing is a separate release
  decision.
- Solving the iPad probe or R4 visual pass.

## Approaches considered

1. **Extract packages inside the monorepo (chosen).** Move the viewer into
   `packages/pdf-viewer`; keep FlowDoc integration in `flowdoc`. Lowest risk,
   proves the API, keeps one security/release gate, and makes a future repo
   move mechanical.
2. **Publish a `flowdoc/pdf-viewer` subpath.** Cheapest, but consumers still
   install FlowDoc’s editor dependency graph and the package boundary stays
   implicit. Rejected for external reuse.
3. **Split into a standalone repository now.** Best isolation, highest cost:
   duplicate CI, security gate, release automation, version coordination, and
   comment-contract ownership. Deferred until external ownership is real.

## Package boundary

### `flowdoc-pdf` (working name)

New package at `packages/pdf-viewer`:

```
src/
  index.ts                 viewer entry, re-exports core, imports viewer CSS
  core.ts                  viewer, types, adapters, worker renderer, no CSS
  PdfViewer.tsx
  PdfProvider.tsx          provider + thumbnail scope for the FlowDoc block
  viewer/                  camera, text layer, annotation layer, selection,
                           tile scheduler, CSS
  annotations.ts           annotation contract + memory adapter
  renderer.ts              PdfRenderer / PdfDocumentHandle contracts
  pdfThreads.ts            thread filtering/anchoring helpers
  types.ts                 viewer/comment/annotation types
  pdfium/
    index.ts               createPdfiumRenderer, PDFIUM_MODULE_ID
    pdfiumRenderer.ts
    worker/                worker entry + worker renderer
```

Exports:

- `flowdoc-pdf` — viewer, contracts, annotations, provider, worker renderer,
  and CSS.
- `flowdoc-pdf/core` — the same API without the CSS import, for Node/SSR
  smoke tests and hosts that load CSS separately.
- `flowdoc-pdf/provider` — `PdfProvider`, `usePdf`, and the package-internal
  thumbnail scope types consumed by FlowDoc’s `PdfNode`/`PdfThumbnail`.
- `flowdoc-pdf/pdfium` — default PDFium renderer and engine module identity.
- `flowdoc-pdf/worker` — the module-worker entry, if the host needs to host it
  directly.
- `flowdoc-pdf/styles.css` — the viewer stylesheet.

The core/provider entries must not import Lexical, Yjs, Hocuspocus, FlowDoc
assets, or the FlowDoc comments module. The FlowDoc HTTP annotation adapter
stays in `flowdoc`; the viewer core owns only the annotation contract and
memory adapter.

### `pdfium-wasm`

Already a workspace package at `packages/pdfium-wasm`. It becomes a normal
publishable engine package (`private` removed) with its existing `files` list
and notices. The PDFium entry point depends on it; a host supplying a custom
renderer can still use only the core viewer.

### `flowdoc`

Keeps:

- `PdfNode`, `PdfExtension`, `PdfThumbnail`, `PdfNodePayload`, asset hooks.
- `PdfProvider` and `usePdf` if the provider remains useful to FlowDoc; the
  provider is engine-agnostic and can move to `flowdoc-pdf` with
  `flowdoc` re-exporting it.
- The comments/asset integration and showcase wiring.

`flowdoc` re-exports the current PDF symbols from `flowdoc-pdf` so existing
consumers keep working:

`PdfViewer`, `PdfViewerError`, all PDF types, `PdfAnnotation*`,
`memoryPdfAnnotations`, `validatePdfAnnotation`, the HTTP adapter,
`PdfRenderer`/`PdfDocumentHandle`, `createPdfiumRenderer`,
`createWorkerPdfRenderer`, `PDF_WORKER_REQUEST_TIMEOUT_MS`,
`PdfWorkerTimeoutError`, and the worker/Pdfium types.

## Dependency and type rules

- `flowdoc-pdf` peer-depends on `react`/`react-dom` only.
- `flowdoc-pdf` depends on `pdfium-wasm` for the `flowdoc-pdf/pdfium` entry.
  If engine-free consumers need a fully optional engine later, split the
  engine into an optional peer; that is not part of this change.
- `flowdoc` depends on `flowdoc-pdf` and keeps its existing editor deps.
- Remove the viewer’s runtime/type import of `../comments/types`:
  `flowdoc-pdf` owns a structural `PdfCommentThread` contract
  (`PdfCommentAuthor`, `PdfCommentReply`, `PdfCommentAnchor`). The required
  thread fields are `id`, `quote`, `body`, `author`, `anchor`, `resolved`,
  `createdAt`, `updatedAt`, and `replies`; `documentId` and optional `blockId`
  stay for structural compatibility with FlowDoc. `pdfThreadsForAsset` accepts
  a wider `PdfThreadLike` with any `anchor.kind`, so FlowDoc can pass its
  `CommentThread[]` without a mapping copy.
- Keep `createHttpPdfAnnotationsAdapter` and `CommentsApiError` in `flowdoc`;
  they are host/API concerns, not viewer concerns. The viewer exports the
  annotation contract and memory adapter only.
- Remove viewer tests’ imports of `../index`, `../assets`, and Lexical
  fixtures. Viewer tests use the new package entry and local test doubles.
- Keep the `PdfNode`, `PdfExtension`, and thumbnail-scope integration tests in
  `flowdoc`; they exercise the integration layer. `PdfProvider`/thumbnail
  scope tests move with the provider; `PdfNode` imports the provider through
  `flowdoc-pdf/provider`.

## Build and assets

- `packages/pdf-viewer/tsup.config.ts` mirrors the current PDF entries:
  `index`, `core`, `provider`, `pdfium`, `pdfWorker`, and worker-renderer
  exports. It extracts `viewer.css` into the package CSS entry and re-adds the
  CSS import only to the main `index` entry.
- The build copies `pdfium.wasm` and `pdfium_wasm_bg.wasm` into
  `packages/pdf-viewer/dist/engine/` from `pdfium-wasm`’s vendored/build
  artifacts. Worker defaults resolve those package-relative assets:
  `new URL('./engine/pdfium.wasm', import.meta.url)` and the facade equivalent.
  `createWorkerPdfRenderer` also accepts explicit `workerUrl`, `engineWasmUrl`,
  and `facadeWasmUrl` overrides for hosts that serve assets differently.
  A clean-install worker test covers the default path.
- `noExternal` continues to bundle `pdfium-wasm` and `pako` for the worker
  entry so hosts do not have to rebundle the engine worker.
- Sourcemaps, ESM, browser platform, React externals, and the current
  worker timeout contract stay unchanged.
- `flowdoc`’s styles entry imports/inlines `flowdoc-pdf/styles.css` so existing
  consumers that import only `flowdoc/styles.css` keep working. A CSS contract
  test asserts the viewer selectors are present in the built FlowDoc CSS.
- `flowdoc`’s build and typecheck depend on the built `flowdoc-pdf` package;
  `prebuild`/`pretypecheck` build `flowdoc-pdf` before `flowdoc`. The old
  `src/pdf` tree is removed after the move; no duplicate implementation.

## Testing and verification

- Move unit tests with their code: viewer, camera, text layer, selection,
  annotation layer, annotations, HTTP adapter, worker renderer, threads.
- Keep integration tests in `flowdoc`: `PdfNode`, `PdfExtension`, lazy
  loading, showcase.
- Add a package test script and workspace CI step for `flowdoc-pdf`.
- Acceptance checks:
  - `npm test -w flowdoc-pdf`
  - `npm test -w flowdoc`
  - `npm test -w @flowdoc/app-web`
  - `npm run typecheck`
  - `npm pack -w flowdoc-pdf --dry-run` shows only intended files and no
    editor deps
  - `npm pack -w flowdoc --dry-run` still includes the PDF re-exports
  - full PDF E2E and active-content probe unchanged
- A clean-package smoke test imports `flowdoc-pdf/core` with only React
  installed (no Lexical/Yjs/Hocuspocus), and a worker test resolves the
  default engine assets from the packed package. The core entry is CSS-free so
  this test is a real Node/bundler import, not an inspection of the dependency
  graph.

## Security and release gate

- The engine, corpus, active-content probe, annotation server adapter, and
  gate records stay in this repository.
- The extraction does not change the R2/R6 acceptance or reopen the gate.
- R4 remains the only open visual gate; R5 stays deferred.
- Any package rename or publish is a release decision after the extraction.

## Risks and mitigations

- **Worker URL resolution:** moving the worker changes package-relative
  resolution. Test the built worker entry from a clean package install, not
  only via the monorepo.
- **Duplicate React/engine copies:** keep React as a peer and `pdfium-wasm`
  as a single workspace dependency; verify with `npm ls`.
- **CSS ownership:** move `viewer.css` once; make `flowdoc` import the package
  CSS instead of keeping a copy.
- **Type compatibility:** the new `PdfCommentThread` contract must remain
  structurally compatible with FlowDoc’s comment threads; add a type-level
  integration test.
- **Test churn:** move tests with the code and keep a small number of
  integration tests in `flowdoc`; do not rewrite behavior.
- **Release timing:** do the extraction after R4/GO or on a dedicated branch;
  do not mix it with PDF behavior changes.

## Open decisions

- Package name: `flowdoc-pdf` (working) vs `@flowdoc/pdf-viewer` if the npm
  scope is available. The first extraction uses `flowdoc-pdf`; rename before
  any public publish if the scope is preferred.
- `PdfProvider` moves now; FlowDoc only re-exports it. The thumbnail-scope
  types are exposed through `flowdoc-pdf/provider` for the Lexical block.
- `flowdoc-pdf` publishes both the core viewer and the PDFium entry; the engine
  package remains a dependency. Engine-free consumers can use
  `flowdoc-pdf/core` with a custom renderer without importing the PDFium
  entry, though the dependency is still installed in this release.

## Approval

This design is ready for review. After approval, the implementation plan will
be written with `superpowers:writing-plans`; no code moves before that.
