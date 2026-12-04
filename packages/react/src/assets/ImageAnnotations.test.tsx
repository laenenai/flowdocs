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
import {$createParagraphNode, $getRoot} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {JSX} from 'react';
import {AssetsProvider} from './AssetsContext';
import {$createImageNode, ImageNode} from './ImageNode';
import {
  ImageAnnotationsProvider,
  resolveCanAnnotate,
  type ImageAnnotationsValue,
} from './ImageAnnotationsContext';
import {CommentsPanel} from '../comments/CommentsPanel';
import type {CommentThread, ImageCommentThread} from '../comments/types';
import type {UseCommentsResult} from '../comments/useComments';
import type {AssetsConfig} from './types';

const createObjectURL = vi.fn<(blob: Blob) => string>(
  () => 'blob:lce-annotation-test',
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

const author = {id: 'alice', name: 'Alice', color: '#dc2626'};

function imageThread(
  overrides: Partial<ImageCommentThread> = {},
): ImageCommentThread {
  const base: ImageCommentThread = {
    id: 'thread-image',
    documentId: 'doc-1',
    quote: '',
    body: 'Looks good here',
    author,
    anchor: {kind: 'image', assetId: 'asset-render', x: 0.25, y: 0.5},
    resolved: false,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    replies: [],
  };
  return {
    ...base,
    ...overrides,
    anchor: {...base.anchor, ...(overrides.anchor ?? {})},
  };
}

function textThread(): CommentThread {
  return {
    id: 'thread-text',
    documentId: 'doc-1',
    quote: 'quoted text',
    body: 'A text comment',
    author,
    anchor: {kind: 'text'},
    resolved: false,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    replies: [],
  };
}

function annotationValue(
  overrides: Partial<ImageAnnotationsValue> = {},
): ImageAnnotationsValue {
  return {
    activeThreadId: null,
    annotate: vi.fn(),
    canAnnotate: true,
    openThread: vi.fn(),
    threads: [imageThread()],
    ...overrides,
  };
}

const assets: AssetsConfig = {
  fetch: vi.fn().mockResolvedValue(new Blob(['image'], {type: 'image/png'})),
  upload: vi.fn(),
};

function ImageEditor({
  value,
}: {
  value: ImageAnnotationsValue;
}): JSX.Element {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-image-annotations-test',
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
              alt: 'Architecture diagram',
              width: 640,
              height: 360,
            }),
          );
          $getRoot().append(paragraph);
        },
      }}
    >
      <ImageAnnotationsProvider value={value}>
        <AssetsProvider assets={assets}>
          <RichTextPlugin
            contentEditable={<ContentEditable aria-label="Image editor" />}
            placeholder={null}
            ErrorBoundary={LexicalErrorBoundary}
          />
        </AssetsProvider>
      </ImageAnnotationsProvider>
    </LexicalComposer>
  );
}

describe('resolveCanAnnotate', () => {
  it('defaults on and turns off for viewers with canComment: false', () => {
    const adapter = {
      list: vi.fn(),
      create: vi.fn(),
      reply: vi.fn(),
      setResolved: vi.fn(),
      remove: vi.fn(),
    };

    expect(resolveCanAnnotate(undefined)).toBe(false);
    expect(resolveCanAnnotate({adapter, author})).toBe(true);
    expect(resolveCanAnnotate({adapter, author, canComment: false})).toBe(
      false,
    );
  });
});

describe('image annotation pins', () => {
  it('renders pins at percentage coordinates and opens the thread', async () => {
    const openThread = vi.fn();
    const value = annotationValue({activeThreadId: 'thread-image', openThread});

    render(<ImageEditor value={value} />);
    await screen.findByRole('img', {name: 'Architecture diagram'});

    const pin = screen.getByRole('button', {
      name: 'Comment by Alice: Looks good here',
    });
    expect(pin.style.left).toBe('25%');
    expect(pin.style.top).toBe('50%');
    expect(pin.style.backgroundColor).toBe('rgb(220, 38, 38)');
    expect(pin.className).toContain('lce-image-pin--active');

    fireEvent.click(pin);
    expect(openThread).toHaveBeenCalledWith('thread-image');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows pins to viewers but offers no annotate action', async () => {
    const value = annotationValue({canAnnotate: false});

    render(<ImageEditor value={value} />);
    const image = await screen.findByRole('img', {
      name: 'Architecture diagram',
    });
    expect(
      screen.getByRole('button', {
        name: 'Comment by Alice: Looks good here',
      }),
    ).not.toBeNull();

    fireEvent.click(image);
    const dialog = await screen.findByRole('dialog', {
      name: 'Image: Architecture diagram',
    });
    expect(
      within(dialog).queryByRole('button', {name: 'Annotate image'}),
    ).toBeNull();
  });

  it('calls annotate with normalized coordinates and closes the lightbox', async () => {
    const annotate = vi.fn();
    const value = annotationValue({annotate});

    render(<ImageEditor value={value} />);
    const image = await screen.findByRole('img', {
      name: 'Architecture diagram',
    });
    fireEvent.click(image);

    const dialog = await screen.findByRole('dialog', {
      name: 'Image: Architecture diagram',
    });
    fireEvent.click(
      within(dialog).getByRole('button', {name: 'Annotate image'}),
    );
    const fullImage = within(dialog).getByRole('img', {
      name: 'Architecture diagram',
    });
    vi.spyOn(fullImage, 'getBoundingClientRect').mockReturnValue({
      bottom: 200,
      height: 200,
      left: 100,
      right: 500,
      top: 0,
      width: 400,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.click(fullImage, {clientX: 300, clientY: 100});

    expect(annotate).toHaveBeenCalledWith('asset-render', 0.5, 0.5);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });
});

describe('CommentsPanel image threads', () => {
  it('shows an image badge and a quote fallback without changing text threads', () => {
    const comments: UseCommentsResult = {
      createThread: vi.fn(),
      error: null,
      loading: false,
      refresh: vi.fn(),
      removeThread: vi.fn(),
      reply: vi.fn(),
      setResolved: vi.fn(),
      threads: [textThread(), imageThread()],
    };

    render(
      <CommentsPanel
        author={author}
        comments={comments}
        onCancelPending={vi.fn()}
        onClose={vi.fn()}
        onDeleteThread={vi.fn()}
        onFocusThread={vi.fn()}
        onResolveThread={vi.fn()}
        onSubmitPending={vi.fn()}
        pending={null}
      />,
    );

    expect(screen.getByText('“quoted text”')).not.toBeNull();
    expect(screen.getByText('Image')).not.toBeNull();
    expect(screen.getAllByText('Image annotation').length).toBeGreaterThan(0);
  });
});
