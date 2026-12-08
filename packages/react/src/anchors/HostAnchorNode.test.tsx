// @vitest-environment jsdom
import {LexicalComposer} from '@lexical/react/LexicalComposer';
import {ContentEditable} from '@lexical/react/LexicalContentEditable';
import {LexicalErrorBoundary} from '@lexical/react/LexicalErrorBoundary';
import {RichTextPlugin} from '@lexical/react/LexicalRichTextPlugin';
import {cleanup, render, screen, waitFor} from '@testing-library/react';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  type LexicalEditor,
  type ParagraphNode,
} from 'lexical';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {useEffect, type JSX} from 'react';
import type {HostAnchorRenderProps} from './types';
import {HostAnchorProvider} from './HostAnchorContext';
import {
  $createHostAnchorNode,
  $isHostAnchorNode,
  $updateHostAnchorNode,
  HostAnchorNode,
  type SerializedHostAnchorNode,
} from './HostAnchorNode';
import {fixedHostRoute,validateHostAnchorPayload, type HostAnchorConfig, type HostAnchorPayload} from './types';

const INLINE: SerializedHostAnchorNode = {
  type: 'host-anchor',
  version: 1,
  anchorType: 'customer',
  ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
  label: 'Acme Corp',
  display: 'inline',
};

const BLOCK: SerializedHostAnchorNode = {
  type: 'host-anchor',
  version: 1,
  anchorType: 'project',
  ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
  label: 'Apollo',
  display: 'block',
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createTestEditor(): LexicalEditor {
  return createEditor({
    namespace: 'lce-host-anchor-node-test',
    nodes: [HostAnchorNode],
    onError: (error: Error) => {
      throw error;
    },
    theme: {},
  });
}

function addAnchors(editor: LexicalEditor): void {
  editor.update(
    () => {
      $getRoot().clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode('Before '));
      paragraph.append(
        $createHostAnchorNode({
          anchorType: 'customer',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Acme Corp',
          display: 'inline',
        }),
      );
      paragraph.append($createTextNode(' after'));
      $getRoot().append(paragraph);
      $getRoot().append(
        $createHostAnchorNode({
          anchorType: 'project',
          ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
          label: 'Apollo',
          display: 'block',
        }),
      );
    },
    {discrete: true},
  );
}

function UntrustedAnchorEditor({
  anchors,
  editorState,
  payload,
}: {
  anchors: HostAnchorConfig;
  editorState?: string;
  payload?: HostAnchorPayload;
}): JSX.Element {
  return (
    <LexicalComposer
      initialConfig={{
        namespace: 'lce-host-anchor-untrusted-test',
        nodes: [HostAnchorNode],
        onError: (error: Error) => {
          throw error;
        },
        theme: {},
        editorState:
          editorState ??
          (() => {
            $getRoot().clear();
            const paragraph = $createParagraphNode();
            paragraph.append($createHostAnchorNode(payload as HostAnchorPayload));
            $getRoot().append(paragraph);
          }),
      }}
    >
      <HostAnchorProvider config={anchors}>
        <RichTextPlugin
          contentEditable={<ContentEditable aria-label="Anchor editor" />}
          placeholder={null}
          ErrorBoundary={LexicalErrorBoundary}
        />
      </HostAnchorProvider>
    </LexicalComposer>
  );
}

describe('HostAnchorNode', () => {
  it('serializes the fixed host-anchor JSON contract for inline and block', () => {
    const editor = createTestEditor();
    addAnchors(editor);

    const serialized = editor.getEditorState().toJSON();
    const [paragraphJSON, blockJSON] = serialized.root.children as Array<{
      children?: unknown[];
    }>;

    expect(
      (paragraphJSON?.children as unknown[] | undefined)?.[1],
    ).toMatchObject(INLINE);
    expect(blockJSON).toMatchObject(BLOCK);

    const parsed = editor.parseEditorState(JSON.stringify(serialized));
    parsed.read(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode;
        const inline = paragraph.getChildAtIndex(1);
        const block = $getRoot().getLastChild();
        expect($isHostAnchorNode(inline)).toBe(true);
        expect($isHostAnchorNode(block)).toBe(true);
        if (!$isHostAnchorNode(inline) || !$isHostAnchorNode(block)) {
          throw new Error('Expected both anchors to parse.');
        }
        expect(inline.isInline()).toBe(true);
        expect(block.isInline()).toBe(false);
        expect(inline.exportJSON()).toEqual(INLINE);
        expect(block.exportJSON()).toEqual(BLOCK);
        expect(inline.getTextContent()).toBe('Acme Corp');
        expect(block.getTextContent()).toBe('Apollo');
      },
      {editor},
    );
  });

  it('clones inline and block anchors without changing display', () => {
    const editor = createTestEditor();
    addAnchors(editor);

    editor.getEditorState().read(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode;
        const inline = paragraph.getChildAtIndex(1);
        const block = $getRoot().getLastChild();
        if (!$isHostAnchorNode(inline) || !$isHostAnchorNode(block)) {
          throw new Error('Expected both anchors.');
        }

        const inlineClone = HostAnchorNode.clone(inline);
        const blockClone = HostAnchorNode.clone(block);
        expect(inlineClone).not.toBe(inline);
        expect(blockClone).not.toBe(block);
        expect(inlineClone.isInline()).toBe(true);
        expect(blockClone.isInline()).toBe(false);
        expect(inlineClone.exportJSON()).toEqual(INLINE);
        expect(blockClone.exportJSON()).toEqual(BLOCK);
      },
      {editor},
    );
  });

  it('moves an inline anchor to the root when display becomes block', () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        $getRoot().clear();
        const paragraph = $createParagraphNode();
        paragraph.append($createTextNode('Before'));
        paragraph.append(
          $createHostAnchorNode({
            anchorType: 'customer',
            ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
            label: 'Acme Corp',
            display: 'inline',
          }),
        );
        $getRoot().append(paragraph);
      },
      {discrete: true},
    );

    editor.update(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode;
        const anchor = paragraph.getChildAtIndex(1);
        if (!$isHostAnchorNode(anchor)) {
          throw new Error('Expected an inline anchor.');
        }
        $updateHostAnchorNode(
          anchor,
          {
            anchorType: 'customer',
            ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
            label: 'Acme Corp',
            display: 'block',
          },
          null,
        );
      },
      {discrete: true},
    );

    editor.getEditorState().read(
      () => {
        const children = $getRoot().getChildren();
        expect(children.map((node) => node.getType())).toEqual([
          'paragraph',
          HostAnchorNode.getType(),
        ]);
        const block = children[1];
        expect($isHostAnchorNode(block)).toBe(true);
        if ($isHostAnchorNode(block)) {
          expect(block.getDisplay()).toBe('block');
          expect(block.isInline()).toBe(false);
        }
      },
      {editor},
    );
  });

  it('wraps a block anchor in a paragraph when display becomes inline', () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        $getRoot().clear();
        $getRoot().append(
          $createHostAnchorNode({
            anchorType: 'project',
            ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
            label: 'Apollo',
            display: 'block',
          }),
        );
      },
      {discrete: true},
    );

    editor.update(
      () => {
        const block = $getRoot().getFirstChild();
        if (!$isHostAnchorNode(block)) {
          throw new Error('Expected a block anchor.');
        }
        $updateHostAnchorNode(
          block,
          {
            anchorType: 'project',
            ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
            label: 'Apollo',
            display: 'inline',
          },
          null,
        );
      },
      {discrete: true},
    );

    editor.getEditorState().read(
      () => {
        const children = $getRoot().getChildren();
        expect(children).toHaveLength(1);
        const paragraph = children[0] as ParagraphNode;
        expect(paragraph.getType()).toBe('paragraph');
        const inline = paragraph.getChildAtIndex(0);
        expect($isHostAnchorNode(inline)).toBe(true);
        if ($isHostAnchorNode(inline)) {
          expect(inline.getDisplay()).toBe('inline');
          expect(inline.isInline()).toBe(true);
        }
      },
      {editor},
    );
  });

  it('renders a generic pre-resolution label when no host renderer is configured', async () => {
    function AnchorEditor(): JSX.Element {
      return (
        <LexicalComposer
          initialConfig={{
            namespace: 'lce-host-anchor-label-test',
            nodes: [HostAnchorNode],
            onError: (error: Error) => {
              throw error;
            },
            theme: {},
            editorState: () => {
              const paragraph = $createParagraphNode();
              paragraph.append(
                $createHostAnchorNode({
                  anchorType: 'customer',
                  ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
                  label: 'Acme Corp',
                  display: 'inline',
                }),
              );
              $getRoot().append(paragraph);
            },
          }}
        >
          <HostAnchorProvider config={null}>
            <RichTextPlugin
              contentEditable={<ContentEditable aria-label="Anchor editor" />}
              placeholder={null}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </HostAnchorProvider>
        </LexicalComposer>
      );
    }

    render(<AnchorEditor />);
    const label = await screen.findByText('Linked section');
    expect(label.className).toContain('lce-host-anchor-label');
    expect(screen.queryByText('Acme Corp')).toBeNull();
  });

  it('purges and remounts a resolved renderer when only the authorization token changes', async () => {
    const mounted = vi.fn();
    const unmounted = vi.fn();
    const resolve = vi.fn(async () => ({routeId: 'section'}));
    function ResolvedRenderer(props: HostAnchorRenderProps): JSX.Element {
      useEffect(() => { mounted(); return unmounted; }, []);
      return <span>resolved:{props.resolution?.routeId}</span>;
    }
    const anchors: HostAnchorConfig = {create: vi.fn(async () => null),render: ResolvedRenderer,resolve};
    function TokenEditor({token}: {token: string}): JSX.Element {
      return (
        <LexicalComposer initialConfig={{
          namespace: 'lce-host-anchor-token-purge-test',nodes: [HostAnchorNode],
          onError: (error: Error) => { throw error; },theme: {},
          editorState: () => {
            const paragraph = $createParagraphNode();
            paragraph.append($createHostAnchorNode({anchorType: 'customer',ref: INLINE.ref,label: 'Acme',display: 'inline'}));
            $getRoot().append(paragraph);
          },
        }}>
          <HostAnchorProvider config={anchors} authorizationToken={token}>
            <RichTextPlugin contentEditable={<ContentEditable aria-label="Anchor editor" />} placeholder={null} ErrorBoundary={LexicalErrorBoundary} />
          </HostAnchorProvider>
        </LexicalComposer>
      );
    }
    const view = render(<TokenEditor token="first" />);
    await screen.findByText('resolved:section');
    expect(mounted).toHaveBeenCalledTimes(1);
    view.rerender(<TokenEditor token="second" />);
    await waitFor(() => {
      expect(unmounted).toHaveBeenCalledTimes(1);
      expect(mounted).toHaveBeenCalledTimes(2);
      expect(resolve).toHaveBeenCalledTimes(2);
    });
    expect(document.querySelector('.lce-host-anchor-content')?.textContent).toBe('resolved:section');
  });

  it('replaces target-provided URLs with a fixed HTTPS allowlist route and permits loopback only in development',async () => {
    const fetchSpy = vi.spyOn(globalThis,'fetch');
    function FixedRenderer(props: HostAnchorRenderProps): JSX.Element {
      return <a href={props.resolution?.url ?? undefined}>fixed:{props.resolution?.url}</a>;
    }
    const origins = [{origin: 'https://anchors.example.test',routeIds: ['section']}];
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),render: FixedRenderer,allowedOrigins: origins,allowedRouteIds: ['section'],
      resolve: vi.fn(async () => ({routeId: 'section',url: 'https://attacker.invalid/target'})),
    };
    render(<UntrustedAnchorEditor anchors={anchors} payload={{anchorType: 'customer',ref: INLINE.ref,label: 'Acme',display: 'inline'}} />);
    const link = await screen.findByRole('link');
    expect(link.getAttribute('href')).toBe('https://anchors.example.test/sections/section');
    expect(link.textContent).not.toContain('attacker.invalid');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fixedHostRoute('section',[{origin: 'http://127.0.0.1:3000',routeIds: ['section']}],true)).toBe('http://127.0.0.1:3000/sections/section');
    expect(fixedHostRoute('section',[{origin: 'http://127.0.0.1:3000',routeIds: ['section']}],false)).toBeNull();
    expect(fixedHostRoute('section',[{origin: 'http://example.test',routeIds: ['section']}],true)).toBeNull();
  });

  it('evaluates later origin allowlist entries after malformed and nonmatching entries', () => {
    expect(fixedHostRoute('section', [
      {origin: 'https://wrong-route.example.test', routeIds: ['other']},
      {origin: 'not a URL', routeIds: ['section']},
      {origin: 'http://insecure.example.test', routeIds: ['section']},
      {origin: 'https://anchors.example.test', routeIds: ['section']},
    ])).toBe('https://anchors.example.test/sections/section');
  });

  it('renders the generic unavailable fallback when the host renderer throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function ExplodingRenderer(): JSX.Element {
      throw new Error('host renderer failed');
    }

    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      render: ExplodingRenderer,
    };

    function AnchorEditor(): JSX.Element {
      return (
        <LexicalComposer
          initialConfig={{
            namespace: 'lce-host-anchor-error-test',
            nodes: [HostAnchorNode],
            onError: (error: Error) => {
              throw error;
            },
            theme: {},
            editorState: () => {
              $getRoot().append(
                $createHostAnchorNode({
                  anchorType: 'customer',
                  ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
                  label: 'Safe fallback label',
                  display: 'block',
                }),
              );
            },
          }}
        >
          <HostAnchorProvider config={anchors}>
            <RichTextPlugin
              contentEditable={<ContentEditable aria-label="Anchor editor" />}
              placeholder={null}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </HostAnchorProvider>
        </LexicalComposer>
      );
    }

    render(<AnchorEditor />);
    const fallback = await screen.findByText('Unavailable link');
    expect(fallback.className).toContain('lce-host-anchor-fallback');
    expect(screen.queryByText('Safe fallback label')).toBeNull();
  });

  it.each([
    {
      name: 'an oversized ref',
      payload: {
        anchorType: 'customer',
        ref: 'a'.repeat(513),
        label: 'Oversized ref label',
        display: 'inline' as const,
      },
    },
    {
      name: 'a control character in the ref',
      payload: {
        anchorType: 'customer',
        ref: 'customer\u0085ref',
        label: 'Control ref label',
        display: 'inline' as const,
      },
    },
  ])('does not call the renderer for $name', async ({payload}) => {
    const renderer = vi.fn(() => <span>Unsafe renderer</span>);
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      maxRefLength: 512,
      render: renderer,
    };

    render(<UntrustedAnchorEditor anchors={anchors} payload={payload} />);

    const fallback = await screen.findByText('Unavailable link');
    expect(fallback.className).toContain('lce-host-anchor-fallback');
    expect(screen.queryByText(payload.label)).toBeNull();
    expect(renderer).not.toHaveBeenCalled();
    expect(screen.queryByText('Unsafe renderer')).toBeNull();
  });

  it('does not call the renderer for an allowedTypes mismatch', async () => {
    const renderer = vi.fn(() => <span>Unsafe renderer</span>);
    const anchors: HostAnchorConfig = {
      allowedTypes: ['project'],
      create: vi.fn(async () => null),
      render: renderer,
    };

    render(
      <UntrustedAnchorEditor
        anchors={anchors}
        payload={{
          anchorType: 'customer',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Disallowed type label',
          display: 'inline',
        }}
      />,
    );

    const fallback = await screen.findByText('Unavailable link');
    expect(fallback.className).toContain('lce-host-anchor-fallback');
    expect(screen.queryByText('Disallowed type label')).toBeNull();
    expect(renderer).not.toHaveBeenCalled();
  });

  it('renders a valid anchor loaded from JSON through the host renderer', async () => {
    const source = createTestEditor();
    source.update(
      () => {
        $getRoot().clear();
        const paragraph = $createParagraphNode();
        paragraph.append(
          $createHostAnchorNode({
            anchorType: 'customer',
            ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
            label: 'Json anchor label',
            display: 'inline',
          }),
        );
        $getRoot().append(paragraph);
      },
      {discrete: true},
    );
    const stateJson = JSON.stringify(source.getEditorState().toJSON());
    const renderer = vi.fn(
      ({anchor}: {anchor: HostAnchorPayload}) => <span>{anchor.label}</span>,
    );
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      render: renderer,
    };

    render(<UntrustedAnchorEditor anchors={anchors} editorState={stateJson} />);

    expect(await screen.findByText('Json anchor label')).not.toBeNull();
    expect(renderer.mock.calls[0]?.[0]).toMatchObject({
      anchor: expect.objectContaining({
        anchorType: 'customer',
        ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
        display: 'inline',
      }),
      readOnly: false,
    });
  });

  it('passes host readOnly to the renderer', async () => {
    const renderer = vi.fn(
      ({readOnly}: {readOnly: boolean}) => (
        <span>{readOnly ? 'readOnly true' : 'readOnly false'}</span>
      ),
    );
    const anchors: HostAnchorConfig = {
      create: vi.fn(async () => null),
      render: renderer,
    };

    function ReadOnlyEditor(): JSX.Element {
      return (
        <LexicalComposer
          initialConfig={{
            namespace: 'lce-host-anchor-read-only-test',
            nodes: [HostAnchorNode],
            onError: (error: Error) => {
              throw error;
            },
            theme: {},
            editorState: () => {
              $getRoot().clear();
              const paragraph = $createParagraphNode();
              paragraph.append(
                $createHostAnchorNode({
                  anchorType: 'customer',
                  ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
                  label: 'Read only anchor',
                  display: 'inline',
                }),
              );
              $getRoot().append(paragraph);
            },
          }}
        >
          <HostAnchorProvider config={anchors} readOnly>
            <RichTextPlugin
              contentEditable={<ContentEditable aria-label="Anchor editor" />}
              placeholder={null}
              ErrorBoundary={LexicalErrorBoundary}
            />
          </HostAnchorProvider>
        </LexicalComposer>
      );
    }

    render(<ReadOnlyEditor />);
    expect(await screen.findByText('readOnly true')).not.toBeNull();
  });
});

describe('validateHostAnchorPayload', () => {
  const valid = {
    anchorType: 'customer',
    ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
    label: 'Acme Corp',
    display: 'inline' as const,
  };

  it('accepts a valid payload', () => {
    expect(validateHostAnchorPayload(valid)).toEqual({ok: true, anchor: valid});
  });

  it('rejects disallowed types', () => {
    const result = validateHostAnchorPayload(valid, {
      allowedTypes: ['project'],
    });
    expect(result.ok).toBe(false);
  });

  it('rejects an empty or oversized ref', () => {
    expect(
      validateHostAnchorPayload({...valid, ref: '   '}).ok,
    ).toBe(false);
    expect(
      validateHostAnchorPayload(
        {...valid, ref: 'a'.repeat(513)},
        {maxRefLength: 512},
      ).ok,
    ).toBe(false);
  });

  it('rejects line breaks and control characters in the ref', () => {
    for (const ref of [
      'line\nbreak',
      'tab\there',
      'nul\u0000byte',
      'next-line\u0085ref',
    ]) {
      expect(validateHostAnchorPayload({...valid, ref}).ok).toBe(false);
    }
  });

  it('caps the label length', () => {
    expect(
      validateHostAnchorPayload(
        {...valid, label: 'a'.repeat(301)},
        {maxLabelLength: 300},
      ).ok,
    ).toBe(false);
  });

  it('rejects an unknown display value', () => {
    expect(
      validateHostAnchorPayload({...valid, display: 'sideways'}).ok,
    ).toBe(false);
  });

  it.each([
    'tree:tree-id/section:node-id', 'https://example.com/x', 'example.com',
    '127.0.0.1', '169.254.169.254', 'data:text/html,x', 'javascript:alert(1)',
    '//redirect.example/x', '%68%74%74%70%73%3a%2f%2fexample.com',
    'short-base64', 'label-looking-value', 'a'.repeat(65),
  ])('rejects structured, fetchable, derived, encoded and under-128-bit refs: %s', (ref) => {
    expect(validateHostAnchorPayload({...valid, ref}).ok).toBe(false);
  });
});
