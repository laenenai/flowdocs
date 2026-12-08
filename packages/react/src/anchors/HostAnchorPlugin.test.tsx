// @vitest-environment jsdom
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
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
} from '@testing-library/react';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  type LexicalEditor,
} from 'lexical';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import type {JSX} from 'react';
import {Toolbar} from '../Toolbar';
import {AssetsProvider} from '../assets/AssetsContext';
import type {AssetsConfig} from '../assets/types';
import {HostAnchorProvider} from './HostAnchorContext';
import {HostAnchorNode} from './HostAnchorNode';
import {HostAnchorPlugin, INSERT_ANCHOR_COMMAND} from './HostAnchorPlugin';
import type {HostAnchorConfig, HostAnchorPayload} from './types';

// jsdom's Range has no layout box; Lexical's focus path reads it after an
// insertion. A zero rect is enough for these behavior tests.
beforeAll(() => {
  if (typeof Range.prototype.getBoundingClientRect !== 'function') {
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => new DOMRect(0, 0, 0, 0),
    });
  }
});

afterEach(cleanup);

let editorRef: LexicalEditor | null = null;

function CaptureEditor(): null {
  const [editor] = useLexicalComposerContext();
  editorRef = editor;
  return null;
}

function AnchorEditor({
  anchors,
  readOnly = false,
  withAssets = false,
  authorizationGeneration = 0,
  authorizationToken = 'token-a',
}: {
  anchors?: HostAnchorConfig | null;
  readOnly?: boolean;
  withAssets?: boolean;
  authorizationGeneration?: number;
  authorizationToken?: string;
}): JSX.Element {
  const assets: AssetsConfig = {
    fetch: vi.fn(),
    upload: vi.fn(),
  };
  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-host-anchor-plugin-test',
        nodes: [HostAnchorNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
        editorState: () => {
          const paragraph = $createParagraphNode();
          paragraph.append($createTextNode('Start'));
          $getRoot().append(paragraph);
          paragraph.selectEnd();
        },
      }}
    >
      <AssetsProvider assets={withAssets ? assets : null}>
        <HostAnchorProvider config={anchors} readOnly={readOnly} authorizationGeneration={authorizationGeneration} authorizationToken={authorizationToken}>
          <CaptureEditor />
          <Toolbar readOnly={readOnly} />
          <HostAnchorPlugin config={anchors} readOnly={readOnly} authorizationGeneration={authorizationGeneration} authorizationToken={authorizationToken} />
          <RichTextPlugin
            contentEditable={<ContentEditable aria-label="Anchor editor" />}
            placeholder={null}
            ErrorBoundary={LexicalErrorBoundary}
          />
        </HostAnchorProvider>
      </AssetsProvider>
    </LexicalComposer>
  );
}

function json(): string {
  if (editorRef === null) {
    throw new Error('Editor ref was not captured.');
  }
  return JSON.stringify(editorRef.getEditorState().toJSON());
}

const INLINE_PAYLOAD: HostAnchorPayload = {
  anchorType: 'customer',
  ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
  label: 'Acme Corp',
  display: 'inline',
};

const BLOCK_PAYLOAD: HostAnchorPayload = {
  anchorType: 'project',
  ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
  label: 'Apollo',
  display: 'block',
};

describe('host anchor toolbar actions', () => {
  it('hides both insert actions when no anchor config is supplied', () => {
    render(<AnchorEditor anchors={null} />);

    expect(screen.queryByRole('button', {name: 'Insert anchor'})).toBeNull();
    expect(
      screen.queryByRole('button', {name: 'Insert anchor block'}),
    ).toBeNull();
  });

  it('shows both actions with the exact labels when configured', () => {
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      render: () => <span />,
    };
    render(<AnchorEditor anchors={anchors} />);

    expect(
      screen.getByRole('button', {name: 'Insert anchor'}),
    ).not.toBeNull();
    expect(
      screen.getByRole('button', {name: 'Insert anchor block'}),
    ).not.toBeNull();
  });

  it('hides anchor and image insert actions when readOnly is true', () => {
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      render: () => <span />,
    };
    render(<AnchorEditor anchors={anchors} readOnly withAssets />);

    expect(screen.queryByRole('button', {name: 'Insert anchor'})).toBeNull();
    expect(
      screen.queryByRole('button', {name: 'Insert anchor block'}),
    ).toBeNull();
    expect(screen.queryByRole('button', {name: 'Insert image'})).toBeNull();
  });

  it('inserts an inline anchor at the current selection', async () => {
    const create = vi.fn(async () => INLINE_PAYLOAD);
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));

    await waitFor(() => expect(json()).toContain('"type":"host-anchor"'));
    expect(create).toHaveBeenCalledWith({defaultDisplay: 'inline'});
    const state = JSON.parse(json()) as {
      root: {children: Array<{children?: Array<Record<string, unknown>>}>};
    };
    const paragraphChildren = state.root.children[0]?.children ?? [];
    expect(paragraphChildren).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'host-anchor',
          display: 'inline',
          label: 'Acme Corp',
        }),
      ]),
    );
  });

  it('inserts a block anchor at the root after the current block', async () => {
    const create = vi.fn(async () => BLOCK_PAYLOAD);
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor block'}));

    await waitFor(() => expect(json()).toContain('"type":"host-anchor"'));
    expect(create).toHaveBeenCalledWith({defaultDisplay: 'block'});
    const state = JSON.parse(json()) as {
      root: {children: Array<Record<string, unknown>>};
    };
    expect(state.root.children).toHaveLength(2);
    expect(state.root.children[0]).toMatchObject({type: 'paragraph'});
    expect(state.root.children[1]).toMatchObject({
      type: 'host-anchor',
      display: 'block',
      label: 'Apollo',
    });
  });

  it('leaves the document unchanged when the host create flow returns null', async () => {
    const create = vi.fn(async () => null);
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(json()).not.toContain('host-anchor');
  });

  it('treats a rejected create flow as cancelled', async () => {
    const create = vi.fn(async () => {
      throw new Error('host cancelled');
    });
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(json()).not.toContain('host-anchor');
  });

  it('rejects an invalid payload without inserting a node', async () => {
    const create = vi.fn(async () => ({
      ...INLINE_PAYLOAD,
      ref: 'bad\nref',
    }));
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(json()).not.toContain('host-anchor');
  });

  it('discards late create responses after generation or token revocation', async () => {
    let resolveCreate: ((value: HostAnchorPayload) => void) | undefined;
    const create = vi.fn(() => new Promise<HostAnchorPayload>((resolve) => { resolveCreate = resolve; }));
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    const view = render(<AnchorEditor anchors={anchors} authorizationGeneration={0} />);
    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    view.rerender(<AnchorEditor anchors={anchors} authorizationGeneration={1} />);
    resolveCreate!(INLINE_PAYLOAD);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(json()).not.toContain('host-anchor');

    fireEvent.click(screen.getByRole('button', {name: 'Insert anchor'}));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    view.rerender(<AnchorEditor anchors={anchors} authorizationGeneration={1} authorizationToken="token-b" />);
    resolveCreate!(INLINE_PAYLOAD);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(json()).not.toContain('host-anchor');
  });

  it('passes selected text from a floating-toolbar selection', async () => {
    const create = vi.fn(async () => INLINE_PAYLOAD);
    const anchors: HostAnchorConfig = {create, render: () => <span />};
    render(<AnchorEditor anchors={anchors} />);

    if (editorRef === null) {
      throw new Error('Editor ref was not captured.');
    }
    const editor = editorRef;
    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild();
        const text = $isElementNode(paragraph)
          ? paragraph.getFirstChild()
          : null;
        if ($isTextNode(text)) {
          text.select(0, 5);
        }
      },
      {discrete: true},
    );
    editor.dispatchCommand(INSERT_ANCHOR_COMMAND, 'inline');

    await waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        defaultDisplay: 'inline',
        selectedText: 'Start',
      }),
    );
  });
});
