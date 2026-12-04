// @vitest-environment jsdom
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

function ImageEditor({
  assets,
  alt = 'Loaded image',
  assetId = 'asset-render',
  width = 640,
  height = 360,
}: {
  assets?: AssetsConfig;
  alt?: string;
  assetId?: string;
  width?: number | null;
  height?: number | null;
}): JSX.Element {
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
              assetId,
              alt,
              width,
              height,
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

  it('fetches medium by default and revokes the URL on unmount', async () => {
    const blob = new Blob(['image-bytes'], {type: 'image/png'});
    const fetchAsset = vi.fn().mockResolvedValue(blob);
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    const {unmount} = render(<ImageEditor assets={assets} width={640} />);
    const image = await screen.findByRole('img', {name: 'Loaded image'});

    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(fetchAsset).toHaveBeenCalledWith(
      'asset-render',
      'medium',
      expect.any(AbortSignal),
    );
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(image.getAttribute('src')).toBe('blob:lce-image-test');
    expect(image.getAttribute('alt')).toBe('Loaded image');
    expect(image.getAttribute('width')).toBe('640');
    expect(image.getAttribute('height')).toBe('360');
    expect(image.className).toContain('lce-image');

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:lce-image-test');
  });

  it('fetches thumb for narrow rendered widths', async () => {
    const blob = new Blob(['thumb-bytes'], {type: 'image/png'});
    const fetchAsset = vi.fn().mockResolvedValue(blob);
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    render(<ImageEditor assets={assets} width={320} height={180} />);
    await screen.findByRole('img', {name: 'Loaded image'});

    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(fetchAsset).toHaveBeenCalledWith(
      'asset-render',
      'thumb',
      expect.any(AbortSignal),
    );
  });

  it('falls back to full when the preferred variant is unavailable', async () => {
    const fullBlob = new Blob(['full-bytes'], {type: 'image/gif'});
    const fetchAsset = vi
      .fn()
      .mockRejectedValueOnce(new Error('404 variant not found'))
      .mockResolvedValueOnce(fullBlob);
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    render(<ImageEditor assets={assets} width={320} height={180} />);
    await screen.findByRole('img', {name: 'Loaded image'});

    expect(fetchAsset.mock.calls.map((call) => call[1])).toEqual([
      'thumb',
      'full',
    ]);
  });

  it('opens the lightbox on click and only then fetches full', async () => {
    const mediumBlob = new Blob(['medium-bytes'], {type: 'image/png'});
    const fullBlob = new Blob(['full-bytes'], {type: 'image/png'});
    const fetchAsset = vi.fn((_assetId: string, variant: string) =>
      Promise.resolve(variant === 'full' ? fullBlob : mediumBlob),
    );
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    render(
      <ImageEditor assets={assets} alt="Architecture diagram" width={640} />,
    );
    const image = await screen.findByRole('img', {
      name: 'Architecture diagram',
    });

    expect(fetchAsset.mock.calls.map((call) => call[1])).toEqual(['medium']);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(image);

    const dialog = await screen.findByRole('dialog', {
      name: 'Image: Architecture diagram',
    });
    expect(
      within(dialog).getByRole('img', {name: 'Architecture diagram'}),
    ).not.toBeNull();
    await waitFor(() => {
      expect(fetchAsset.mock.calls.map((call) => call[1])).toEqual([
        'medium',
        'full',
      ]);
    });
  });

  it('renders an error state when both preferred and full fetches fail', async () => {
    const fetchAsset = vi
      .fn()
      .mockRejectedValue(new Error('network down'));
    const assets: AssetsConfig = {
      fetch: fetchAsset,
      upload: vi.fn(),
    };

    render(<ImageEditor assets={assets} alt="Broken image" width={640} />);

    const error = await screen.findByRole('img', {
      name: 'Broken image (failed to load)',
    });
    expect(error.textContent).toBe('Image failed to load');
    expect(fetchAsset.mock.calls.map((call) => call[1])).toEqual([
      'medium',
      'full',
    ]);
  });

  it('renders an unavailable placeholder without an asset adapter', async () => {
    render(
      <ImageEditor assets={undefined} alt="Missing image" assetId="asset-missing" />,
    );
    const placeholder = await screen.findByRole('img', {
      name: 'Missing image (image unavailable)',
    });
    expect(placeholder.textContent).toBe('Image unavailable');
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
