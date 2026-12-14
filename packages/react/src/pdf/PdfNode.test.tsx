// @vitest-environment jsdom
// Contract tests for the optional PDF block. The node must round-trip the
// fixed `lce-pdf` JSON without importing any PDF engine, and the decorator
// must render the host thumbnail through `assets.pdf.loadThumbnail` when the
// host provides one — degrading to a file icon plus the stored title
// otherwise, so a document with PDF blocks never breaks the editor.
import {LexicalComposer} from '@lexical/react/LexicalComposer';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalErrorBoundary} from '@lexical/react/LexicalErrorBoundary';
import {RichTextPlugin} from '@lexical/react/LexicalRichTextPlugin';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  $createParagraphNode,
  $getRoot,
  createEditor,
  type CreateEditorArgs,
  type LexicalEditor,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, test, vi} from 'vitest';
import type {JSX} from 'react';
import {AssetsProvider} from '../assets/AssetsContext';
import {collaborativeEditorExtension} from '../extensions';
import type {AssetsConfig} from '../assets/types';
import {
  $createPdfNode,
  $isPdfNode,
  PDF_NODE_TYPE,
  PDF_NODE_VERSION,
  PdfNode,
  PdfThumbnail,
  type PdfAssetsHooks,
  type SerializedPdfNode,
} from './PdfNode';
import {PdfExtension} from './PdfExtension';
import {
  $createPdfNode as entryCreatePdfNode,
  $isPdfNode as entryIsPdfNode,
  PDF_NODE_TYPE as entryPdfNodeType,
  PDF_NODE_VERSION as entryPdfNodeVersion,
  PdfExtension as entryPdfExtension,
  PdfNode as entryPdfNode,
  PdfThumbnail as entryPdfThumbnail,
} from '../index';

// The repo has no @testing-library/jest-dom dependency; register the single
// DOM matcher the brief's assertions need (`toHaveClass`) against the real
// class list, as the template-authoring suite does for `toBeDisabled`.
expect.extend({
  toHaveClass(received: unknown, className: string) {
    const pass =
      received instanceof Element && received.classList.contains(className);
    return {
      pass,
      message: () =>
        `expected element to ${pass ? 'not ' : ''}have class "${className}"`,
    };
  },
});

declare module 'vitest' {
  interface Assertion<R extends void | Promise<void> = void, T = unknown> {
    toHaveClass(className: string): R;
  }
}

const createObjectURL = vi.fn<(blob: Blob) => string>(
  () => 'blob:lce-pdf-node-test',
);
const revokeObjectURL = vi.fn<(url: string) => void>();
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: createObjectURL,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURL,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  if (originalCreateObjectURL === undefined) {
    delete (URL as unknown as {createObjectURL?: unknown}).createObjectURL;
  } else {
    URL.createObjectURL = originalCreateObjectURL;
  }
  if (originalRevokeObjectURL === undefined) {
    delete (URL as unknown as {revokeObjectURL?: unknown}).revokeObjectURL;
  } else {
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

function createTestEditor(): LexicalEditor {
  const config: CreateEditorArgs = {
    namespace: 'lce-pdf-node-test',
    nodes: [PdfNode],
    onError: (error: Error) => {
      throw error;
    },
    theme: {},
  };
  return createEditor(config);
}

function PdfBlockEditor({
  assets,
}: {
  assets?: AssetsConfig | null;
}): JSX.Element {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-pdf-render-test',
        nodes: [PdfNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
        editorState: () => {
          $getRoot().append(
            $createPdfNode({
              assetId: 'asset-pdf-1',
              title: 'Spec',
              pageCount: 12,
              width: 612,
              height: 792,
            }),
          );
        },
      }}
    >
      <AssetsProvider assets={assets}>
        <RichTextPlugin
          contentEditable={<ContentEditable aria-label="PDF editor" />}
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </AssetsProvider>
    </LexicalComposer>
  );
}

// Lexical only mints node keys inside an active, writable editor, so tests
// that construct nodes run inside a scratch `editor.update`; every literal
// and assertion from the brief is kept verbatim below.
test('round-trips the PDF node JSON and falls back to an icon', () => {
  const editor = createTestEditor();
  let node!: PdfNode;
  editor.update(
    () => {
      node = $createPdfNode({assetId: '11111111-1111-4111-8111-111111111111',
        title: 'Spec', pageCount: 12, width: 612, height: 792});
    },
    {discrete: true},
  );
  expect(node.exportJSON()).toMatchObject({type: 'lce-pdf', version: 1, pageCount: 12});
  expect(node.createDOM()).toHaveClass('lce-pdf-container');
});

describe('PdfNode', () => {
  it('serializes the exact lce-pdf contract with normalized defaults', () => {
    const editor = createTestEditor();
    let node!: PdfNode;
    let versioned!: PdfNode;
    editor.update(
      () => {
        node = $createPdfNode({assetId: 'asset-pdf-1', title: 'Spec'});
        versioned = $createPdfNode({
          assetId: 'asset-pdf-1',
          title: 'Spec',
          thumbnailVersion: 3,
        });
        expect($isPdfNode($createParagraphNode())).toBe(false);
      },
      {discrete: true},
    );
    expect(node.exportJSON()).toEqual<SerializedPdfNode>({
      type: 'lce-pdf',
      version: 1,
      assetId: 'asset-pdf-1',
      title: 'Spec',
      pageCount: null,
      width: null,
      height: null,
      thumbnailVersion: 0,
    });
    expect(versioned.exportJSON()).toMatchObject({thumbnailVersion: 3});
    expect($isPdfNode(null)).toBe(false);
  });

  it('round-trips through the editor and keeps the stored fields', () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        $getRoot().append(
          $createPdfNode({
            assetId: 'asset-pdf-1',
            title: 'Architecture spec',
            pageCount: 12,
            width: 612,
            height: 792,
            thumbnailVersion: 2,
          }),
        );
      },
      {discrete: true},
    );

    const serialized = editor.getEditorState().toJSON();
    expect(serialized.root.children[0]).toMatchObject({
      type: 'lce-pdf',
      version: 1,
      assetId: 'asset-pdf-1',
      title: 'Architecture spec',
      pageCount: 12,
      width: 612,
      height: 792,
      thumbnailVersion: 2,
    });

    const parsed = editor.parseEditorState(JSON.stringify(serialized));
    parsed.read(
      () => {
        const node = $getRoot().getFirstChild();
        expect($isPdfNode(node)).toBe(true);
        if (!$isPdfNode(node)) {
          throw new Error('Expected a PdfNode after parsing.');
        }
        expect(node.getAssetId()).toBe('asset-pdf-1');
        expect(node.getTitle()).toBe('Architecture spec');
        expect(node.getPageCount()).toBe(12);
        expect(node.getWidth()).toBe(612);
        expect(node.getHeight()).toBe(792);
        expect(node.getThumbnailVersion()).toBe(2);
        expect(node.isInline()).toBe(false);
        expect(node.getTextContent()).toBe('Architecture spec');

        const clone = PdfNode.clone(node);
        expect(clone).not.toBe(node);
        expect($isPdfNode(clone)).toBe(true);
        expect(clone.exportJSON()).toEqual(node.exportJSON());

        expect($isPdfNode(null)).toBe(false);
      },
      {editor},
    );
  });

  it('normalizes hostile serialized values instead of storing them', () => {
    const editor = createTestEditor();
    let node!: PdfNode;
    editor.update(
      () => {
        node = PdfNode.importJSON({
          type: 'lce-pdf',
          version: 1,
          assetId: 'asset-pdf-1',
          title: 'Architecture spec',
          pageCount: Number.NaN,
          width: -612,
          height: Number.POSITIVE_INFINITY,
          thumbnailVersion: -1,
        });
      },
      {discrete: true},
    );
    expect(node.exportJSON()).toEqual<SerializedPdfNode>({
      type: 'lce-pdf',
      version: 1,
      assetId: 'asset-pdf-1',
      title: 'Architecture spec',
      pageCount: null,
      width: null,
      height: null,
      thumbnailVersion: 0,
    });
  });

  it('defines the optional extension without touching the base bundle', () => {
    expect(PDF_NODE_TYPE).toBe('lce-pdf');
    expect(PDF_NODE_VERSION).toBe(1);
    expect(PdfExtension.name).toBe('flowdoc/Pdf');
    const nodes = (PdfExtension as {nodes?: () => unknown[]}).nodes?.();
    expect(nodes).toContain(PdfNode);
    // The base extension stays PDF-free; hosts opt in explicitly.
    expect(collaborativeEditorExtension.dependencies).not.toContain(
      PdfExtension,
    );
  });

  it('exposes the PDF block surface through the package entry', () => {
    expect(entryPdfNodeType).toBe('lce-pdf');
    expect(entryPdfNodeVersion).toBe(1);
    expect(entryPdfNode).toBe(PdfNode);
    expect(entryPdfThumbnail).toBe(PdfThumbnail);
    expect(entryCreatePdfNode).toBe($createPdfNode);
    expect(entryIsPdfNode).toBe($isPdfNode);
    expect(entryPdfExtension).toBe(PdfExtension);
  });
});

describe('PdfThumbnail', () => {
  it('renders the file icon and title without an asset adapter', async () => {
    render(<PdfBlockEditor assets={undefined} />);
    const fallback = await screen.findByRole('img', {
      name: 'Spec (PDF, 12 pages)',
    });
    expect(fallback.className).toContain('lce-pdf-fallback');
    expect(within(fallback).getByText('PDF')).toBeTruthy();
    expect(within(fallback).getByText('Spec')).toBeTruthy();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('falls back to the icon when the adapter has no pdf.loadThumbnail hook', async () => {
    const assets: AssetsConfig = {fetch: vi.fn(), upload: vi.fn()};
    render(<PdfBlockEditor assets={assets} />);
    expect(
      await screen.findByRole('img', {name: 'Spec (PDF, 12 pages)'}),
    ).toBeTruthy();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('loads the thumbnail through assets.pdf.loadThumbnail and revokes the URL', async () => {
    const blob = new Blob(['thumbnail-bytes'], {type: 'image/jpeg'});
    const loadThumbnail = vi.fn(
      async (_assetId: string, _signal?: AbortSignal) => blob,
    );
    // `PdfAssetsHooks` is a pure alias of the public `AssetsConfig.pdf`
    // contract, so the hooks object assigns without a cast.
    const pdf: PdfAssetsHooks = {loadThumbnail};
    const assets: AssetsConfig = {fetch: vi.fn(), upload: vi.fn(), pdf};

    const {unmount} = render(<PdfBlockEditor assets={assets} />);
    const image = await screen.findByRole('img', {name: 'Spec'});

    expect(loadThumbnail).toHaveBeenCalledWith(
      'asset-pdf-1',
      expect.any(AbortSignal),
    );
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(image.getAttribute('src')).toBe('blob:lce-pdf-node-test');
    expect(image.getAttribute('alt')).toBe('Spec');
    expect(image.getAttribute('width')).toBe('612');
    expect(image.getAttribute('height')).toBe('792');
    expect(image.className).toContain('lce-pdf-thumb');
    expect(document.querySelector('.lce-pdf-container')).not.toBeNull();

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:lce-pdf-node-test');
  });

  it('falls back to the icon when the thumbnail fails to load', async () => {
    const loadThumbnail = vi.fn(
      async (_assetId: string, _signal?: AbortSignal): Promise<Blob> => {
        throw new Error('network down');
      },
    );
    const assets: AssetsConfig = {
      fetch: vi.fn(),
      upload: vi.fn(),
      pdf: {loadThumbnail},
    };

    render(<PdfBlockEditor assets={assets} />);
    const fallback = await screen.findByRole('img', {
      name: 'Spec (PDF, 12 pages)',
    });
    expect(fallback.className).toContain('lce-pdf-fallback');
    expect(fallback.getAttribute('title')).toBe('network down');
  });

  it('marks the loaded thumbnail selected when clicked', async () => {
    const blob = new Blob(['thumbnail-bytes'], {type: 'image/jpeg'});
    const loadThumbnail = vi.fn(
      async (_assetId: string, _signal?: AbortSignal) => blob,
    );
    const assets: AssetsConfig = {
      fetch: vi.fn(),
      upload: vi.fn(),
      pdf: {loadThumbnail},
    };

    render(<PdfBlockEditor assets={assets} />);
    const image = await screen.findByRole('img', {name: 'Spec'});
    expect(image.className).not.toContain('lce-pdf-thumb--selected');

    fireEvent.click(image);
    await waitFor(() => {
      expect(image.className).toContain('lce-pdf-thumb--selected');
    });
  });
});
