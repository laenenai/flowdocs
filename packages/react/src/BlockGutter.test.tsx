// @vitest-environment jsdom
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalComposer} from '@lexical/react/LexicalComposer';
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
  $createTextNode,
  $getRoot,
  type LexicalEditor,
} from 'lexical';
import type {JSX} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {AssetsProvider} from './assets/AssetsContext';
import {ImageNode} from './assets/ImageNode';
import {ImageUploadPlugin} from './assets/ImageUploadPlugin';
import type {AssetsConfig} from './assets/types';
import {BlockGutter} from './BlockGutter';
import {EditablePlugin} from './EditablePlugin';

let editorRef: LexicalEditor | null = null;

function CaptureEditor(): null {
  const [editor] = useLexicalComposerContext();
  editorRef = editor;
  return null;
}

function GutterEditor({
  assets,
  readOnly = false,
}: {
  assets?: AssetsConfig;
  readOnly?: boolean;
}): JSX.Element {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-block-gutter-test',
        nodes: [ImageNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
        editorState: () => {
          const first = $createParagraphNode().append($createTextNode('First'));
          const second = $createParagraphNode().append($createTextNode('Second'));
          $getRoot().clear();
          $getRoot().append(first, second);
          second.selectEnd();
        },
      }}
    >
      <AssetsProvider assets={assets}>
        <CaptureEditor />
        <EditablePlugin readOnly={readOnly} />
        <RichTextPlugin
          contentEditable={<ContentEditable aria-label="Gutter editor" />}
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <ImageUploadPlugin assets={assets} />
        <BlockGutter readOnly={readOnly} threads={[]} />
      </AssetsProvider>
    </LexicalComposer>
  );
}

function createAssets(): AssetsConfig {
  return {
    fetch: vi.fn(async () => new Blob(['image'], {type: 'image/png'})),
    upload: vi.fn(async () => ({
      id: 'asset-1',
      mimeType: 'image/png',
      byteSize: 3,
      width: 640,
      height: 480,
      sha256: 'image-sha',
    })),
  };
}

async function openFirstInsertMenu(): Promise<void> {
  const triggers = await screen.findAllByRole('button', {
    hidden: true,
    name: 'Insert block below',
  });
  fireEvent.click(triggers[0]!);
  await screen.findByRole('menu', {name: 'Insert block'});
}

type SerializedRootChild = {
  type: string;
  children?: Array<{type: string; assetId?: string}>;
};

function rootChildren(): SerializedRootChild[] {
  if (editorRef === null) {
    throw new Error('Editor ref was not captured.');
  }
  const state = editorRef.getEditorState().toJSON() as {
    root: {children: SerializedRootChild[]};
  };
  return state.root.children;
}

beforeEach(() => {
  editorRef = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:lce-block-gutter-test'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Range.prototype as unknown as {getBoundingClientRect?: unknown})
    .getBoundingClientRect;
});

describe('block gutter image insertion', () => {
  it('shows Image with an Upload hint when assets are configured', async () => {
    render(<GutterEditor assets={createAssets()} />);

    await openFirstInsertMenu();

    const image = screen.getByRole('menuitem', {name: 'Image'});
    expect(within(image).getByText('Upload')).not.toBeNull();
  });

  it('does not show Image when assets are absent', async () => {
    render(<GutterEditor />);

    await openFirstInsertMenu();

    expect(screen.getByRole('menuitem', {name: 'Paragraph'})).not.toBeNull();
    expect(screen.queryByRole('menuitem', {name: 'Image'})).toBeNull();
  });

  it('does not show Image when the editor is read-only', async () => {
    render(<GutterEditor assets={createAssets()} readOnly />);

    await openFirstInsertMenu();

    expect(screen.getByRole('menuitem', {name: 'Paragraph'})).not.toBeNull();
    expect(screen.queryByRole('menuitem', {name: 'Image'})).toBeNull();
  });

  it('opens the image picker and inserts the upload after the anchor block', async () => {
    const assets = createAssets();
    render(<GutterEditor assets={assets} />);
    const input = await screen.findByLabelText('Image file');
    const picker = vi.spyOn(input, 'click');

    await openFirstInsertMenu();
    fireEvent.click(screen.getByRole('menuitem', {name: 'Image'}));

    expect(picker).toHaveBeenCalledTimes(1);
    const file = new File(['png'], 'diagram.png', {type: 'image/png'});
    fireEvent.change(input, {target: {files: [file]}});

    await waitFor(() => expect(assets.upload).toHaveBeenCalledWith(file));
    await waitFor(() => {
      const children = rootChildren();
      expect(children.map((child) => child.type)).toEqual([
        'paragraph',
        'paragraph',
        'paragraph',
      ]);
      expect(children[1]?.children).toEqual([
        expect.objectContaining({type: 'lce-image', assetId: 'asset-1'}),
      ]);
    });
    expect(rootChildren()[0]?.children?.[0]).toEqual(
      expect.objectContaining({type: 'text'}),
    );
  });
});
