import type {Hocuspocus} from '@hocuspocus/server';
import {$createCodeNode} from '@lexical/code-core';
import {$createHorizontalRuleNode} from '@lexical/extension';
import {$createLinkNode} from '@lexical/link';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$createHeadingNode, $createQuoteNode} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  type TableCellNode,
  type TableRowNode,
} from '@lexical/table';
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTabNode,
  $createTextNode,
  $getRoot,
  IS_BOLD,
  IS_CODE,
  IS_HIGHLIGHT,
  IS_ITALIC,
  IS_STRIKETHROUGH,
  IS_SUBSCRIPT,
  IS_SUPERSCRIPT,
  IS_UNDERLINE,
  type LexicalEditor,
} from 'lexical';
import {describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';
import {
  canonicalBlockIds,
  validateCanonicalDocument,
  walkCanonicalBlocks,
  type CanonicalBlock,
  type CanonicalDocument,
} from 'flowdoc-canonical';

import {withAgentDocumentLock} from '../document-locks.js';
import {createHeadlessEditor, bindHeadlessDocument} from '../editor.js';
import {$createHostAnchorNode} from '../host-anchor-node.js';
import {$createImageNode} from '../image-node.js';
import {$createMentionNode} from '../mention-node.js';
import {$createSectionNode} from '../section-node.js';
import {
  CanonicalMissingAssetHashError,
  CanonicalTooLargeError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import type {CanonicalConversionContext} from './inline.js';
import {
  $documentToCanonical,
  MAX_CANONICAL_BYTES,
  assertCanonicalWithinLimit,
  canonicalByteLength,
  projectCanonicalDocument,
} from './project.js';

const lockMocks = vi.hoisted(() => ({
  lockClient: {query: vi.fn(async () => ({rows: []}))},
  readStoredState: vi.fn(async () => null),
}));

vi.mock('../document-locks.js', () => ({
  withAgentDocumentLock: vi.fn(
    async (
      _documentId: string,
      fn: (client: unknown) => Promise<unknown>,
    ): Promise<unknown> => fn(lockMocks.lockClient),
  ),
  DocumentLockTimeoutError: class DocumentLockTimeoutError extends Error {},
  documentLocks: {
    withAgentLock: vi.fn(),
    withTransaction: vi.fn(),
  },
  createDocumentLocks: vi.fn(),
}));

vi.mock('../document-store.js', () => ({
  readStoredState: lockMocks.readStoredState,
}));

const LIVE_CTX: CanonicalConversionContext = {
  assets: (assetId) =>
    assetId === 'asset-1' ? 'a'.repeat(64) : undefined,
  requireAssetHashes: true,
};

const HISTORICAL_CTX: CanonicalConversionContext = {
  ...LIVE_CTX,
  requireAssetHashes: false,
};

function buildEditor(populate: () => void): LexicalEditor {
  const editor = createHeadlessEditor();
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      populate();
    },
    {discrete: true},
  );
  return editor;
}

function project(
  editor: LexicalEditor,
  ctx: CanonicalConversionContext = LIVE_CTX,
): CanonicalDocument {
  return editor.read('latest', () => $documentToCanonical(ctx));
}

function collectBlocks(blocks: readonly CanonicalBlock[]): CanonicalBlock[] {
  return blocks.flatMap((block) => [
    block,
    ...collectBlocks(block.children ?? []),
  ]);
}

function allMarks(): number {
  return (
    IS_BOLD |
    IS_ITALIC |
    IS_UNDERLINE |
    IS_STRIKETHROUGH |
    IS_CODE |
    IS_SUBSCRIPT |
    IS_SUPERSCRIPT |
    IS_HIGHLIGHT
  );
}

describe('$documentToCanonical', () => {
  it('projects an empty root to an empty schema-1 document', () => {
    const editor = buildEditor(() => {});

    expect(project(editor)).toEqual({schemaVersion: 1, blocks: []});
  });

  it('projects every block and inline type in document order', () => {
    const editor = buildEditor(() => {
      const root = $getRoot();

      root.append(
        $createHeadingNode('h2').append($createTextNode('Heading')),
      );

      root.append(
        $createParagraphNode().append(
          $createTextNode('All marks').setFormat(allMarks()),
          $createTextNode(' '),
          $createLinkNode('https://example.test', {
            title: 'Example',
          }).append($createTextNode('link')),
          $createImageNode('asset-1', 'diagram', 640, 480),
          $createMentionNode({id: 'user-1', label: 'Ada'}),
          $createHostAnchorNode({
            anchorType: 'claim',
            ref: 'ref-1',
            label: 'Claim A',
            display: 'inline',
          }),
          $createLineBreakNode(),
          $createTabNode(),
        ),
      );

      const checkList = $createListNode('check').append(
        $createListItemNode(true).append($createTextNode('done')),
        $createListItemNode(false).append($createTextNode('todo')),
      );
      const numberedList = $createListNode('number', 3).append(
        $createListItemNode().append($createTextNode('three'), checkList),
      );
      root.append(
        $createListNode('bullet').append(
          $createListItemNode().append(
            $createTextNode('parent'),
            numberedList,
          ),
        ),
      );

      const table = $createTableNodeWithDimensions(2, 3, true);
      const firstRow = table.getChildAtIndex(0) as TableRowNode;
      const firstCell = firstRow.getChildAtIndex(1) as TableCellNode;
      firstCell.setRowSpan(2);
      const secondRow = table.getChildAtIndex(1) as TableRowNode;
      (secondRow.getChildAtIndex(2) as TableCellNode).setColSpan(2);
      root.append(table);

      root.append(
        $createQuoteNode().append(
          $createParagraphNode().append($createTextNode('first')),
          $createParagraphNode().append($createTextNode('second')),
        ),
      );

      root.append(
        $createCodeNode('typescript').append(
          $createTextNode('const value = 1;'),
        ),
      );
      root.append($createHorizontalRuleNode());
    });

    const document = project(editor);

    // The projection is the reference producer, so its full output has to pass
    // the canonical validator, not just its own hand-written assertions.
    expect(() => validateCanonicalDocument(document)).not.toThrow();
    expect(validateCanonicalDocument(document)).toEqual(document);

    expect(document.blocks.map((block) => block.type)).toEqual([
      'heading',
      'paragraph',
      'bulleted-list',
      'table',
      'quote',
      'code',
      'horizontalrule',
    ]);

    const paragraph = document.blocks[1]!;
    expect(paragraph.content?.map((inline) => inline.type)).toEqual([
      'text',
      'text',
      'link',
      'image',
      'mention',
      'anchor',
      'linebreak',
      'tab',
    ]);
    expect(paragraph.content?.[0]).toMatchObject({
      type: 'text',
      text: 'All marks',
      marks: [
        'bold',
        'italic',
        'underline',
        'strikethrough',
        'code',
        'subscript',
        'superscript',
        'highlight',
      ],
    });
    expect(paragraph.content?.[2]).toMatchObject({
      type: 'link',
      href: 'https://example.test',
      title: 'Example',
      content: [{type: 'text', text: 'link'}],
    });
    expect(paragraph.content?.[3]).toMatchObject({
      type: 'image',
      assetId: 'asset-1',
      sha256: 'a'.repeat(64),
      assetStatus: 'present',
    });
    expect(paragraph.content?.[4]).toMatchObject({
      type: 'mention',
      id: 'user-1',
      label: 'Ada',
    });
    expect(paragraph.content?.[5]).toMatchObject({
      type: 'anchor',
      anchorType: 'claim',
      ref: 'ref-1',
      label: 'Claim A',
      display: 'inline',
    });

    const bulletList = document.blocks[2]!;
    expect(bulletList).toMatchObject({
      type: 'bulleted-list',
      attrs: {listType: 'bullet'},
    });
    const bulletItem = bulletList.children?.[0];
    expect(bulletItem?.type).toBe('list-item');
    const numberedList = bulletItem?.children?.[0];
    expect(numberedList).toMatchObject({
      type: 'numbered-list',
      attrs: {listType: 'number', start: 3},
    });
    const checkList = numberedList?.children?.[0]?.children?.[0];
    expect(checkList).toMatchObject({
      type: 'check-list',
      attrs: {listType: 'check'},
    });
    expect(checkList?.children?.map((item) => item.attrs.checked)).toEqual([
      true,
      false,
    ]);

    const table = document.blocks[3]!;
    expect(table.children?.map((row) => row.type)).toEqual([
      'table-row',
      'table-row',
    ]);
    expect(table.children?.[0]?.children?.[1]?.attrs).toMatchObject({
      colSpan: 1,
      rowSpan: 2,
      header: true,
    });
    expect(table.children?.[1]?.children?.[2]?.attrs).toMatchObject({
      colSpan: 2,
      header: false,
    });

    expect(document.blocks[4]).toMatchObject({
      type: 'quote',
      children: [
        {type: 'paragraph', content: [{type: 'text', text: 'first'}]},
        {type: 'paragraph', content: [{type: 'text', text: 'second'}]},
      ],
    });
    expect(document.blocks[5]).toMatchObject({
      type: 'code',
      attrs: {language: 'typescript'},
      content: [{type: 'text', text: 'const value = 1;'}],
    });
    expect(document.blocks[6]).toMatchObject({
      type: 'horizontalrule',
      attrs: {},
    });

    const allBlocks = collectBlocks(document.blocks);
    expect(canonicalBlockIds(document)).toEqual(
      allBlocks.map((block) => block.id),
    );
    expect([...walkCanonicalBlocks(document)]).toHaveLength(allBlocks.length);
    expect(new Set(allBlocks.map((block) => block.type))).toEqual(
      new Set([
        'heading',
        'paragraph',
        'bulleted-list',
        'list-item',
        'numbered-list',
        'check-list',
        'table',
        'table-row',
        'table-cell',
        'quote',
        'code',
        'horizontalrule',
      ]),
    );
  });

  it('rejects a root section instead of flattening it', () => {
    const editor = buildEditor(() => {
      $getRoot().append(
        $createSectionNode({
          sectionKey: 'legacy-section',
          label: 'Legacy',
        }).append(
          $createParagraphNode().append($createTextNode('inside')),
        ),
      );
    });

    let error: unknown;
    try {
      project(editor);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(CanonicalUnsupportedNodeError);
    expect(error).toMatchObject({nodeType: 'section'});
    expect(String((error as Error).message)).toContain('level 1 is flat');
  });

  it('fails a live read when an image has no hash', () => {
    const editor = buildEditor(() => {
      $getRoot().append(
        $createParagraphNode().append($createImageNode('missing-asset')),
      );
    });

    expect(() => project(editor, LIVE_CTX)).toThrow(
      CanonicalMissingAssetHashError,
    );
  });

  it('marks a missing asset explicitly for a historical read', () => {
    const editor = buildEditor(() => {
      $getRoot().append(
        $createParagraphNode().append(
          $createImageNode('missing-asset', 'gone', 10, 20),
        ),
      );
    });

    const document = project(editor, HISTORICAL_CTX);

    expect(document.blocks[0]?.content?.[0]).toMatchObject({
      type: 'image',
      assetId: 'missing-asset',
      sha256: null,
      assetStatus: 'missing',
    });
  });
});

describe('canonical byte helpers', () => {
  const document: CanonicalDocument = {
    schemaVersion: 1,
    blocks: [
      {
        id: 'blk_bytes',
        type: 'paragraph',
        attrs: {},
        content: [{type: 'text', text: 'café'}],
      },
    ],
  };

  it('counts UTF-8 bytes rather than UTF-16 code units', () => {
    const serialized = JSON.stringify(document);
    expect(canonicalByteLength(document)).toBe(
      Buffer.byteLength(serialized, 'utf8'),
    );
    expect(canonicalByteLength(document)).toBeGreaterThan(serialized.length);
  });

  it('exposes an 8 MiB default cap', () => {
    expect(MAX_CANONICAL_BYTES).toBe(8 * 1024 * 1024);
    expect(() => assertCanonicalWithinLimit(document)).not.toThrow();
  });

  it('rejects a document over the requested limit', () => {
    let error: unknown;
    try {
      assertCanonicalWithinLimit(document, 10);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(CanonicalTooLargeError);
    expect(error).toMatchObject({
      bytes: canonicalByteLength(document),
      maxBytes: 10,
    });
  });
});

describe('projectCanonicalDocument', () => {
  function buildLiveDoc(): Y.Doc {
    const document = new Y.Doc();
    const editor = createHeadlessEditor();
    const bound = bindHeadlessDocument(editor, document, 'live-doc');
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append(
          $createHeadingNode('h1').append($createTextNode('Live')),
          $createParagraphNode().append($createTextNode('Body')),
        );
      },
      {discrete: true},
    );
    bound.dispose();
    return document;
  }

  function fakeHocuspocus(document: Y.Doc): Hocuspocus {
    return {
      openDirectConnection: async () => ({
        document,
        transact: async (fn: () => void) => {
          fn();
        },
        disconnect: async () => {},
      }),
    } as unknown as Hocuspocus;
  }

  it('reads the live room under the document lock', async () => {
    const projected = await projectCanonicalDocument(
      fakeHocuspocus(buildLiveDoc()),
      'live-doc',
      LIVE_CTX,
    );

    expect(projected.blocks.map((block) => block.type)).toEqual([
      'heading',
      'paragraph',
    ]);
    expect(projected.blocks[1]?.content).toEqual([
      {type: 'text', text: 'Body'},
    ]);
    expect(withAgentDocumentLock).toHaveBeenCalledWith(
      'live-doc',
      expect.any(Function),
    );
    expect(lockMocks.readStoredState).toHaveBeenCalledWith(
      'live-doc',
      expect.anything(),
    );
  });
});
