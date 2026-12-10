// @vitest-environment jsdom
// Lazy-loading proof for the PDF surface: a normal editor render — the base
// bundle, no `PdfExtension`, a document with no `lce-pdf` nodes — must not
// import `flowdoc-pdf/core` or `flowdoc-pdf/pdfium`, the engine-reaching
// entries, and must not fetch any PDFium/WASM resource. The shell injects
// the engine through the `renderer` prop, so hosts decide when (and whether)
// the WASM engine is ever downloaded.
//
// One deliberate exception: `flowdoc-pdf/provider` is the one allowed eager
// import. The editor render path uses its lean React context to wrap the
// tree; it does not import the CSS-bearing package root or an engine entry.
// Both forbidden entries are mocked, and the render must leave the load set
// empty.
//
// Why not `performance.getEntriesByType('resource')`? A probe against this
// jsdom environment showed the list stays empty even after a real dynamic
// `import()`, so filtering it for 'pdfium' can never fail — a vacuous test.
// Instead this spies on the import boundary itself: each `vi.mock` factory
// below runs only when its module is first imported, recording the load in a
// hoisted set the render must leave empty. Adding an eager import of either
// forbidden entry anywhere in the editor render path fails the test.
//
// The editor is imported from its module, not the package entry: the entry
// deliberately re-exports the PDF surface statically (`PdfViewer`,
// `PdfNode`, … components plus the engine-free `createPdfiumRenderer`
// loader factory, never the engine itself), and laziness is a property of
// the render path, not of the entry's export graph. A host that renders no
// PDF block never pays for the engine.
import {cleanup, render, waitFor} from '@testing-library/react';
import {createElement} from 'react';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';

/** Records which `src/pdf/*` modules the render path imported. */
const pdfModuleLoads = vi.hoisted(() => new Set<string>());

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
vi.mock('./PdfNode', () => {
  pdfModuleLoads.add('pdf/PdfNode');
  return {
    $createPdfNode: () => {
      throw new Error('pdf module must not load');
    },
    $isPdfNode: () => false,
    PDF_NODE_TYPE: 'lce-pdf',
    PDF_NODE_VERSION: 1,
    PdfNode: class PdfNode {},
    PdfThumbnail: () => null,
  };
});
vi.mock('./PdfExtension', () => {
  pdfModuleLoads.add('pdf/PdfExtension');
  return {PdfExtension: {}};
});

// Same session mocks as the CollaborativeEditor suite: a connected provider
// over an empty Y.Doc, so the rendered document genuinely has no PDF blocks.
vi.mock('@lexical/react/LexicalCollaborationPlugin', () => ({
  CollaborationPluginV2__EXPERIMENTAL: () => null,
}));
vi.mock('../useCollaborationSession', () => ({
  useCollaborationSession: vi.fn(),
}));

import {CollaborativeEditor} from '../CollaborativeEditor';
import {
  useCollaborationSession,
  type CollaborationSession,
} from '../useCollaborationSession';

const sessions: CollaborationSession[] = [];
const provider = {
  configuration: {websocketProvider: {status: 'connected'}},
  attach: vi.fn(),
  destroy: vi.fn(),
  off: vi.fn(),
  on: vi.fn(),
  sendStateless: vi.fn(),
};

/** Fetch spy; the render must not request any PDFium/WASM resource. */
const fetchSpy = vi.fn(
  async (_input: RequestInfo | URL) => ({ok: false} as Response),
);

const baseProps = {
  collabUrl: 'ws://collab.test',
  documentId: 'doc-without-pdf-blocks',
  placeholder: 'Document',
  user: {id: 'actor', name: 'Actor', color: '#000000'},
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('fetch', fetchSpy);
  const doc = new Y.Doc();
  const session: CollaborationSession = {
    awareness: new Awareness(doc),
    doc,
    lexicalProvider: provider as unknown as CollaborationSession['lexicalProvider'],
    provider: provider as unknown as CollaborationSession['provider'],
  };
  sessions.push(session);
  vi.mocked(useCollaborationSession).mockReturnValue({error: null, session});
});

afterEach(() => {
  cleanup();
  for (const session of sessions.splice(0)) {
    session.provider.destroy();
    session.awareness.destroy();
    session.doc.destroy();
  }
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('does not import the PDF engine for a document without PDF blocks', async () => {
  render(createElement(CollaborativeEditor, baseProps));
  // Wait for the editor surface to commit, then flush any microtask/timer an
  // effect could have scheduled (an async import() kicked off in an effect).
  await waitFor(() =>
    expect(document.querySelector('.lce-content')).not.toBeNull(),
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect([...pdfModuleLoads]).toEqual([]);
  const pdfiumFetches = fetchSpy.mock.calls
    .map(([input]) => String(input))
    .filter((url) => /pdfium|\.wasm/i.test(url));
  expect(pdfiumFetches).toHaveLength(0);
});
