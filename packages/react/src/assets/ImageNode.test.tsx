// @vitest-environment jsdom
import {LexicalComposer} from '@lexical/react/LexicalComposer';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalErrorBoundary} from '@lexical/react/LexicalErrorBoundary';
import {RichTextPlugin} from '@lexical/react/LexicalRichTextPlugin';
import {cleanup, render, screen} from '@testing-library/react';
import {
  $createParagraphNode,
  $getRoot,
  createEditor,
  type CreateEditorArgs,
  type LexicalEditor,
  type ParagraphNode,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {JSX} from 'react';
import {AssetsProvider} from './AssetsContext';
import {
  $createImageNode,
  $isImageNode,
  ImageNode,
  type SerializedImageNode,
} from './ImageNode';
import type {AssetsConfig} from './types';

const createObjectURL = vi.fn<(blob: Blob) => string>(
  () => 'blob:lce-image-test',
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
    namespace: 'lce-image-node-test',
    nodes: [ImageNode],
    onError: (error: Error) => {
      throw error;
    },
    theme: {},
  };
  return createEditor(config);
}

function addImage(editor: LexicalEditor): void {
  editor.update(
    () => {
      const paragraph = $createParagraphNode();
      paragraph.append(
        $createImageNode({
          assetId: 'asset-1',
          alt: 'Architecture diagram',
          width: 640,
          height: 480,
        }),
      );
      $getRoot().append(paragraph);
    },
    {discrete: true},
  );
}

describe('ImageNode', () => {
  it('serializes the fixed lce-image JSON contract and parses it back', () => {
    const editor = createTestEditor();
    addImage(editor);

    const serialized = editor.getEditorState().toJSON();
    const paragraphJSON = serialized.root.children[0] as
      | {children?: unknown[]}
      | undefined;
    const nodeJSON = paragraphJSON?.children?.[0];

    expect(nodeJSON).toMatchObject({
      type: 'lce-image',
      version: 1,
      assetId: 'asset-1',
      alt: 'Architecture diagram',
      width: 640,
      height: 480,
    });

    const parsed = editor.parseEditorState(JSON.stringify(serialized));
    parsed.read(
      () => {
        const node = (
          $getRoot().getFirstChild() as ParagraphNode | null
        )?.getFirstChild();
        expect($isImageNode(node)).toBe(true);
        if (!$isImageNode(node)) {
          throw new Error('Expected an ImageNode after parsing.');
        }
        expect(node.getAssetId()).toBe('asset-1');
        expect(node.getAlt()).toBe('Architecture diagram');
        expect(node.getWidth()).toBe(640);
        expect(node.getHeight()).toBe(480);
        expect(node.exportJSON()).toEqual<SerializedImageNode>({
          type: 'lce-image',
          version: 1,
          assetId: 'asset-1',
          alt: 'Architecture diagram',
          width: 640,
          height: 480,
        });
      },
      {editor},
    );
  });

  it('clones its asset metadata and is detected by $isImageNode', () => {
    const editor = createTestEditor();
    addImage(editor);

    editor.getEditorState().read(
      () => {
        const node = (
          $getRoot().getFirstChild() as ParagraphNode | null
        )?.getFirstChild();
        expect($isImageNode(node)).toBe(true);
        if (!$isImageNode(node)) {
          throw new Error('Expected an ImageNode.');
        }

        const clone = ImageNode.clone(node);
        expect(clone).not.toBe(node);
        expect($isImageNode(clone)).toBe(true);
        expect(clone.getAssetId()).toBe('asset-1');
        expect(clone.getAlt()).toBe('Architecture diagram');
        expect(clone.getWidth()).toBe(640);
        expect(clone.getHeight()).toBe(480);
        expect(clone.exportJSON()).toEqual(node.exportJSON());
        expect($isImageNode(node.getParent())).toBe(false);
      },
      {editor},
    );
  });

  it('renders a fetched blob URL and revokes it on unmount', async () => {
    const blob = new Blob(['image-bytes'], {type: 'image/png'});
    const fetchAsset = vi.fn().mockResolvedValue(blob);
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    function ImageEditor(): JSX.Element {
      return (
        <LexicalComposer
          initialConfig={{
            namespace: 'lce-image-render-test',
            nodes: [ImageNode],
            onError: (error: Error) => {
              throw error;
            },
            theme: {},
            editorState: () => {
              const paragraph = $createParagraphNode();
              paragraph.append(
                $createImageNode({
                  assetId: 'asset-render',
                  alt: 'Loaded image',
                  width: 320,
                  height: 180,
                }),
              );
              $getRoot().append(paragraph);
            },
          }}
        >
          <AssetsProvider assets={assets}>
            <RichTextPlugin
              contentEditable={<ContentEditable aria-label="Image editor" />}
              placeholder={null}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </AssetsProvider>
        </LexicalComposer>
      );
    }

    const {unmount} = render(<ImageEditor />);
    const image = await screen.findByRole('img', {name: 'Loaded image'});

    expect(fetchAsset).toHaveBeenCalledWith(
      'asset-render',
      expect.any(AbortSignal),
    );
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(image.getAttribute('src')).toBe('blob:lce-image-test');
    expect(image.getAttribute('alt')).toBe('Loaded image');
    expect(image.getAttribute('width')).toBe('320');
    expect(image.getAttribute('height')).toBe('180');
    expect(image.className).toContain('lce-image');

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:lce-image-test');
  });

  it('renders an unavailable placeholder without an asset adapter', async () => {
    function ImageEditor(): JSX.Element {
      return (
        <LexicalComposer
          initialConfig={{
            namespace: 'lce-image-unavailable-test',
            nodes: [ImageNode],
            onError: (error: Error) => {
              throw error;
            },
            theme: {},
            editorState: () => {
              const paragraph = $createParagraphNode();
              paragraph.append(
                $createImageNode({
                  assetId: 'asset-missing',
                  alt: 'Missing image',
                }),
              );
              $getRoot().append(paragraph);
            },
          }}
        >
          <AssetsProvider assets={undefined}>
            <RichTextPlugin
              contentEditable={<ContentEditable aria-label="Image editor" />}
              placeholder={null}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </AssetsProvider>
        </LexicalComposer>
      );
    }

    render(<ImageEditor />);
    const placeholder = await screen.findByRole('img', {
      name: 'Missing image (image unavailable)',
    });
    expect(placeholder.textContent).toBe('Image unavailable');
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
