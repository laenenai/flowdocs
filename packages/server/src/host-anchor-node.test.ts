import {buildEditorFromExtensions} from '@lexical/extension';
import {LinkExtension} from '@lexical/link';
import {ListExtension} from '@lexical/list';
import {MarkStateExtension} from '@lexical/mark';
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
} from '@lexical/mdast';
import {RichTextExtension} from '@lexical/rich-text';
import {TableExtension} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  defineExtension,
  type LexicalEditor,
  type ParagraphNode,
} from 'lexical';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  $createHostAnchorNode,
  $isHostAnchorNode,
  anchorUrl,
  ANCHOR_URL_PREFIX,
  BLOCK_ANCHOR_MARKER,
  createHostAnchorNodeExtension,
  HOST_ANCHOR_NODE_VERSION,
  HOST_ANCHOR_TYPE,
  HostAnchorNode,
  HostAnchorNodeExtension,
  parseAnchorUrl,
  resolveAnchorExportRefs,
} from './host-anchor-node.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

function createTestEditor(
  hostAnchorExtension = HostAnchorNodeExtension,
): LexicalEditor {
  return buildEditorFromExtensions(
    defineExtension({
      name: '@lexical-collab/server-host-anchor-test',
      dependencies: [
        RichTextExtension,
        ListExtension,
        LinkExtension,
        TableExtension,
        MarkStateExtension,
        MdastCommonMarkExtension,
        MdastGfmExtension,
        MdastExtension,
        hostAnchorExtension,
      ],
    }),
  );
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

function importMarkdown(editor: LexicalEditor, markdown: string): void {
  editor.update(
    () => {
      $convertFromMarkdownString(markdown);
    },
    {discrete: true},
  );
}

function exportMarkdown(editor: LexicalEditor): string {
  return editor.read(() => $convertToMarkdownString());
}

function json(editor: LexicalEditor): string {
  return JSON.stringify(editor.getEditorState().toJSON());
}

describe('server host anchor headless twin', () => {
  it('serializes the same fixed JSON for inline and block nodes', () => {
    const editor = createTestEditor();
    addAnchors(editor);

    const state = editor.getEditorState().toJSON();
    const [paragraph, block] = state.root.children as Array<{
      children?: Array<Record<string, unknown>>;
    } & Record<string, unknown>>;

    expect(paragraph?.children?.[1]).toMatchObject({
      type: HOST_ANCHOR_TYPE,
      version: HOST_ANCHOR_NODE_VERSION,
      anchorType: 'customer',
      ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
      label: 'Acme Corp',
      display: 'inline',
    });
    expect(block).toMatchObject({
      type: HOST_ANCHOR_TYPE,
      version: HOST_ANCHOR_NODE_VERSION,
      anchorType: 'project',
      ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
      label: 'Apollo',
      display: 'block',
    });
  });

  it('clones both displays and reports isInline from display', () => {
    const editor = createTestEditor();
    addAnchors(editor);

    editor.getEditorState().read(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode | null;
        const block = $getRoot().getLastChild();
        const inline = paragraph?.getChildAtIndex(1) ?? null;
        if (!$isHostAnchorNode(inline) || !$isHostAnchorNode(block)) {
          throw new Error('Expected both anchors.');
        }

        const inlineClone = HostAnchorNode.clone(inline);
        const blockClone = HostAnchorNode.clone(block);
        expect(inlineClone.isInline()).toBe(true);
        expect(blockClone.isInline()).toBe(false);
        expect(inlineClone.exportJSON()).toEqual({
          type: HOST_ANCHOR_TYPE,
          version: HOST_ANCHOR_NODE_VERSION,
          anchorType: 'customer',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Acme Corp',
          display: 'inline',
        });
        expect(blockClone.exportJSON()).toEqual({
          type: HOST_ANCHOR_TYPE,
          version: HOST_ANCHOR_NODE_VERSION,
          anchorType: 'project',
          ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
          label: 'Apollo',
          display: 'block',
        });
        // A headless twin renders nothing.
        expect(inline.decorate()).toBeNull();
        expect(block.decorate()).toBeNull();
      },
      {editor},
    );
  });

  it('imports and exports JSON without losing fields', () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const original = $createHostAnchorNode({
          anchorType: 'ticket',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Bug report',
          display: 'block',
        });
        const serialized = original.exportJSON();
        expect(serialized).toMatchObject({
          type: HOST_ANCHOR_TYPE,
          version: HOST_ANCHOR_NODE_VERSION,
          anchorType: 'ticket',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Bug report',
          display: 'block',
        });
        const restored = HostAnchorNode.importJSON(serialized);
        expect($isHostAnchorNode(restored)).toBe(true);
        if (!$isHostAnchorNode(restored)) {
          throw new Error('Expected a valid restored anchor.');
        }
        expect(restored.getAnchorType()).toBe('ticket');
        expect(restored.getRef()).toBe('hJ7kQ2v9L0xYz3mP8rT5uA');
        expect(restored.getLabel()).toBe('Bug report');
        expect(restored.getDisplay()).toBe('block');
        expect(restored.isInline()).toBe(false);
      },
      {discrete: true},
    );
  });

  it('falls back to plain text when JSON contains an unsafe anchor', () => {
    const editor = createTestEditor();
    const unsafeState = {
      root: {
        children: [
          {
            children: [
              {
                anchorType: 'customer',
                display: 'inline',
                label: 'Unsafe imported label',
                ref: 'a'.repeat(5000),
                type: HOST_ANCHOR_TYPE,
                version: HOST_ANCHOR_NODE_VERSION,
              },
            ],
            direction: null,
            format: '',
            indent: 0,
            textFormat: 0,
            textStyle: '',
            type: 'paragraph',
            version: 1,
          },
        ],
        direction: null,
        format: '',
        indent: 0,
        type: 'root',
        version: 1,
      },
    };

    const parsed = editor.parseEditorState(JSON.stringify(unsafeState));
    parsed.read(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode;
        const child = paragraph.getChildAtIndex(0);
        expect($isHostAnchorNode(child)).toBe(false);
        expect(child?.getType()).toBe('text');
        expect(child?.getTextContent()).toBe('Unavailable link');
      },
      {editor},
    );
  });

  it('falls back to plain text when JSON refs contain controls', () => {
    const editor = createTestEditor();
    const unsafeState = {
      root: {
        children: [
          {
            children: [
              {
                anchorType: 'customer',
                display: 'inline',
                label: 'Control label',
                ref: 'customer\u0085ref',
                type: HOST_ANCHOR_TYPE,
                version: HOST_ANCHOR_NODE_VERSION,
              },
            ],
            direction: null,
            format: '',
            indent: 0,
            textFormat: 0,
            textStyle: '',
            type: 'paragraph',
            version: 1,
          },
        ],
        direction: null,
        format: '',
        indent: 0,
        type: 'root',
        version: 1,
      },
    };

    const parsed = editor.parseEditorState(JSON.stringify(unsafeState));
    parsed.read(
      () => {
        const paragraph = $getRoot().getFirstChild() as ParagraphNode;
        const child = paragraph.getChildAtIndex(0);
        expect($isHostAnchorNode(child)).toBe(false);
        expect(child?.getTextContent()).toBe('Unavailable link');
      },
      {editor},
    );
  });

  it('does not throw for an unsafe block anchor at the root', () => {
    const editor = createTestEditor();
    const unsafeState = {
      root: {
        children: [
          {
            anchorType: 'project',
            display: 'block',
            label: 'Unsafe root label',
            ref: 'a'.repeat(5000),
            type: HOST_ANCHOR_TYPE,
            version: HOST_ANCHOR_NODE_VERSION,
          },
        ],
        direction: null,
        format: '',
        indent: 0,
        type: 'root',
        version: 1,
      },
    };

    let parsed: ReturnType<LexicalEditor['parseEditorState']> | undefined;
    expect(() => {
      parsed = editor.parseEditorState(JSON.stringify(unsafeState));
    }).not.toThrow();
    parsed?.read(
      () => {
        const first = $getRoot().getFirstChild() as ParagraphNode;
        expect(first.getType()).toBe('paragraph');
        expect(first.getTextContent()).toBe('Unavailable link');
        expect($isHostAnchorNode(first)).toBe(false);
      },
      {editor},
    );
  });
});

describe('anchor URL helpers', () => {
  it('round-trips the internal anchor scheme', () => {
    const url = anchorUrl('customer', 'hJ7kQ2v9L0xYz3mP8rT5uA');
    expect(url.startsWith(ANCHOR_URL_PREFIX)).toBe(true);
    expect(parseAnchorUrl(url)).toEqual({
      anchorType: 'customer',
      ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
    });
  });

  it('rejects external, malformed, and empty anchor URLs', () => {
    expect(parseAnchorUrl('https://example.test/x')).toBeNull();
    expect(parseAnchorUrl('mailto:a@example.test')).toBeNull();
    expect(parseAnchorUrl('anchor:missing-separator')).toBeNull();
    expect(parseAnchorUrl('anchor::ref')).toBeNull();
    expect(parseAnchorUrl('anchor:type:')).toBeNull();
  });
});

describe('host anchor Markdown', () => {
  it('exports only labels by default, never refs', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: false}),
    );
    addAnchors(editor);

    const markdown = exportMarkdown(editor);
    expect(markdown).toContain('Acme Corp');
    expect(markdown).toContain('Apollo');
    expect(markdown).not.toContain('anchor:');
    expect(markdown).not.toContain('hJ7kQ2v9L0xYz3mP8rT5uA');
    expect(markdown).not.toContain('kM8sR3v1Q9wZ6yN4bV2cXA');
  });

  it('exports inline links and block paragraphs when ANCHOR_EXPORT_REFS=true', () => {
    vi.stubEnv('ANCHOR_EXPORT_REFS', 'true');
    const editor = createTestEditor(createHostAnchorNodeExtension());
    addAnchors(editor);

    const markdown = exportMarkdown(editor);
    expect(markdown).toContain('[Acme Corp](anchor:customer:hJ7kQ2v9L0xYz3mP8rT5uA)');
    expect(markdown).toContain(`${BLOCK_ANCHOR_MARKER}[Apollo](anchor:project:kM8sR3v1Q9wZ6yN4bV2cXA)`);
  });

  it('reads ANCHOR_EXPORT_REFS=false through the same factory', () => {
    vi.stubEnv('ANCHOR_EXPORT_REFS', 'false');
    expect(resolveAnchorExportRefs()).toBe(false);
    const editor = createTestEditor(createHostAnchorNodeExtension());
    addAnchors(editor);
    expect(exportMarkdown(editor)).not.toContain('anchor:');
  });

  it('imports a lone anchor link paragraph as an inline node', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    importMarkdown(editor, '[Inline label](anchor:customer:hJ7kQ2v9L0xYz3mP8rT5uA)');

    const state = JSON.parse(json(editor)) as {
      root: {
        children: Array<{children?: Array<Record<string, unknown>>}>;
      };
    };
    expect(state.root.children[0]?.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: HOST_ANCHOR_TYPE,
          anchorType: 'customer',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Inline label',
          display: 'inline',
        }),
      ]),
    );
  });

  it('imports the stable block marker as a block node', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    importMarkdown(
      editor,
      `${BLOCK_ANCHOR_MARKER}[Block label](anchor:project:kM8sR3v1Q9wZ6yN4bV2cXA)`,
    );

    const state = JSON.parse(json(editor)) as {
      root: {children: Array<Record<string, unknown>>};
    };
    expect(state.root.children).toHaveLength(1);
    expect(state.root.children[0]).toMatchObject({
      type: HOST_ANCHOR_TYPE,
      anchorType: 'project',
      ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
      label: 'Block label',
      display: 'block',
    });
  });

  it('imports an anchor link with sibling text as an inline node', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    importMarkdown(
      editor,
      'Before [Inline label](anchor:customer:hJ7kQ2v9L0xYz3mP8rT5uA) after',
    );

    const state = JSON.parse(json(editor)) as {
      root: {
        children: Array<{children?: Array<Record<string, unknown>>}>;
      };
    };
    expect(state.root.children[0]?.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: HOST_ANCHOR_TYPE,
          anchorType: 'customer',
          ref: 'hJ7kQ2v9L0xYz3mP8rT5uA',
          label: 'Inline label',
          display: 'inline',
        }),
      ]),
    );
  });

  it('ignores external links and never converts them to anchors', () => {
    const editor = createTestEditor();
    importMarkdown(editor, '[External](https://example.test/secret)');

    const markdown = exportMarkdown(editor);
    expect(json(editor)).not.toContain(HOST_ANCHOR_TYPE);
    expect(markdown).toContain('https://example.test/secret');
  });

  it('round-trips an anchor through Markdown when refs are enabled', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    addAnchors(editor);
    const markdown = exportMarkdown(editor);

    const reimported = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    importMarkdown(reimported, markdown);
    const state = JSON.parse(json(reimported)) as {
      root: {children: Array<Record<string, unknown>>};
    };
    expect(state.root.children).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: HOST_ANCHOR_TYPE,
          anchorType: 'project',
          ref: 'kM8sR3v1Q9wZ6yN4bV2cXA',
          display: 'block',
        }),
      ]),
    );
    expect(json(reimported)).toContain('"display":"inline"');
    expect(json(reimported)).toContain('"display":"block"');
  });

  it('falls back to label text for a hostile anchor link', () => {
    const editor = createTestEditor(
      createHostAnchorNodeExtension({exportRefs: true}),
    );
    const hostileRef = 'a'.repeat(5000);

    expect(() =>
      importMarkdown(
        editor,
        `[Hostile label](anchor:customer:${hostileRef})`,
      ),
    ).not.toThrow();

    const serialized = json(editor);
    expect(serialized).not.toContain(HOST_ANCHOR_TYPE);
    expect(serialized).not.toContain('aaaaaaaaaa');
    expect(exportMarkdown(editor)).toContain('Unavailable link');
    expect(exportMarkdown(editor)).not.toContain('Hostile label');
  });
});
