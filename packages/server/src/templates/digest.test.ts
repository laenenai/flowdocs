import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {$getBlockById, blockIdState} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$addMarkID, $removeMarkID} from '@lexical/mark';
import {$createHeadingNode, type HeadingTagType} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  $isTableCellNode,
  $isTableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $setSelection,
  $setState,
  type LexicalNode,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {getDevUser} from '../auth.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {$createHostAnchorNode} from '../host-anchor-node.js';
import {$createImageNode} from '../image-node.js';
import {blockDigest, manifestDigest} from './digest.js';
import {projectBlocks} from './projection.js';
import type {BlockProjection} from './types.js';

const BLOCK = {
  heading: 'block-heading',
  paragraph: 'block-paragraph',
  formatted: 'block-formatted',
  list: 'block-list',
  table: 'block-table',
  media: 'block-media',
} as const;

const BLOCK_ORDER = [
  BLOCK.heading,
  BLOCK.paragraph,
  BLOCK.formatted,
  BLOCK.list,
  BLOCK.table,
  BLOCK.media,
];

const ASSET_A = '11111111-1111-4111-8111-111111111111';
const ASSET_B = '22222222-2222-4222-8222-222222222222';
const ASSET_HASHES = new Map<string, string>([
  [ASSET_A, 'sha-asset-a'],
  [ASSET_B, 'sha-asset-b'],
]);

type DocOptions = {
  headingTag?: HeadingTagType;
  paragraphText?: string;
  formattedText?: string;
  formattedStyle?: 'bold' | 'italic';
  tableCell?: string;
  assetId?: string;
  anchorRef?: string;
  anchorLabel?: string;
};

let hocuspocus: Hocuspocus;

beforeEach(() => {
  hocuspocus = new Hocuspocus({quiet: true});
});

afterEach(async () => {
  for (const document of [...hocuspocus.documents.values()]) {
    await hocuspocus.unloadDocument(document);
  }
});

function appendBlock(node: LexicalNode, blockId: string): void {
  $setState(node, blockIdState, blockId);
  $getRoot().append(node);
}

function $fillCell(cell: LexicalNode | null, text: string): void {
  if (cell === null || !$isTableCellNode(cell)) {
    return;
  }
  cell.clear();
  cell.append($createParagraphNode().append($createTextNode(text)));
}

function buildDocument(options: DocOptions = {}): void {
  $getRoot().clear();

  appendBlock(
    $createHeadingNode(options.headingTag ?? 'h2').append(
      $createTextNode('Controlled policy'),
    ),
    BLOCK.heading,
  );

  appendBlock(
    $createParagraphNode().append(
      $createTextNode(options.paragraphText ?? 'Hello world'),
    ),
    BLOCK.paragraph,
  );

  const formattedText = $createTextNode(options.formattedText ?? 'Emphasis');
  if (options.formattedStyle !== undefined) {
    formattedText.setFormat(options.formattedStyle);
  }
  appendBlock(
    $createParagraphNode().append(formattedText),
    BLOCK.formatted,
  );

  const list = $createListNode('bullet');
  list.append($createListItemNode().append($createTextNode('one')));
  list.append($createListItemNode().append($createTextNode('two')));
  appendBlock(list, BLOCK.list);

  const table = $createTableNodeWithDimensions(2, 2, true);
  const [header, body] = table.getChildren();
  if ($isTableRowNode(header) && $isTableRowNode(body)) {
    $fillCell(header.getChildAtIndex(0), 'Owner');
    $fillCell(header.getChildAtIndex(1), 'Status');
    $fillCell(body.getChildAtIndex(0), options.tableCell ?? 'Ada');
    $fillCell(body.getChildAtIndex(1), 'Draft');
  }
  appendBlock(table, BLOCK.table);

  appendBlock(
    $createParagraphNode()
      .append($createImageNode(options.assetId ?? ASSET_A, 'Logo', null, null))
      .append(
        $createHostAnchorNode({
          anchorType: 'customer',
          ref: options.anchorRef ?? 'customer-42',
          label: options.anchorLabel ?? 'Acme Corp',
          display: 'inline',
        }),
      ),
    BLOCK.media,
  );
}

async function editLiveDocument(
  documentId: string,
  edit: () => void,
): Promise<unknown> {
  const connection = await hocuspocus.openDirectConnection(documentId, {
    user: getDevUser(),
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }

  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);

  try {
    await connection.transact(() => {
      editor.update(edit, {discrete: true});
    });
    return editor.read('latest', () => editor.getEditorState().toJSON());
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}

async function seedDocument(options: DocOptions = {}): Promise<string> {
  const documentId = `doc-${randomUUID()}`;
  await editLiveDocument(documentId, () => buildDocument(options));
  return documentId;
}

async function projectDocument(
  documentId: string,
  assetHashes = ASSET_HASHES,
): Promise<BlockProjection[]> {
  return projectBlocks(hocuspocus, documentId, assetHashes);
}

async function digestsFor(options: DocOptions = {}): Promise<string[]> {
  const documentId = await seedDocument(options);
  const projections = await projectDocument(documentId);
  return projections.map(blockDigest);
}

describe('projectBlocks', () => {
  it('projects live blocks in root order with normalized content', async () => {
    const documentId = await seedDocument();
    const blocks = await projectDocument(documentId);

    expect(blocks.map((block) => block.blockId)).toEqual(BLOCK_ORDER);
    expect(blocks).toEqual([
      {
        blockId: BLOCK.heading,
        type: 'heading',
        attrs: {level: 2},
        text: 'Controlled policy',
        format: [],
        table: null,
        assets: [],
        anchors: [],
      },
      {
        blockId: BLOCK.paragraph,
        type: 'paragraph',
        attrs: {},
        text: 'Hello world',
        format: [],
        table: null,
        assets: [],
        anchors: [],
      },
      {
        blockId: BLOCK.formatted,
        type: 'paragraph',
        attrs: {},
        text: 'Emphasis',
        format: [],
        table: null,
        assets: [],
        anchors: [],
      },
      {
        blockId: BLOCK.list,
        type: 'bulleted-list',
        attrs: {listType: 'bullet'},
        text: 'one\ntwo',
        format: [],
        table: null,
        assets: [],
        anchors: [],
      },
      {
        blockId: BLOCK.table,
        type: 'table',
        attrs: {},
        text: '',
        format: [],
        table: {
          columns: ['Owner', 'Status'],
          rows: [['Ada', 'Draft']],
        },
        assets: [],
        anchors: [],
      },
      {
        blockId: BLOCK.media,
        type: 'paragraph',
        attrs: {},
        text: '',
        format: [],
        table: null,
        assets: [{id: ASSET_A, sha256: 'sha-asset-a'}],
        anchors: [
          {
            anchorType: 'customer',
            ref: 'customer-42',
            label: 'Acme Corp',
            display: 'inline',
          },
        ],
      },
    ]);
  });

  it('reports text formats and ignores image alt annotations', async () => {
    const documentId = await seedDocument({
      formattedStyle: 'italic',
      paragraphText: 'Plain',
    });
    const blocks = await projectDocument(documentId);
    const formatted = blocks.find((block) => block.blockId === BLOCK.formatted);
    const media = blocks.find((block) => block.blockId === BLOCK.media);

    expect(formatted?.format).toEqual(['italic']);
    expect(media?.text).toBe('');
  });

  it('accepts a hash lookup function for assets', async () => {
    const documentId = await seedDocument();
    const blocks = await projectBlocks(hocuspocus, documentId, (assetId) =>
      assetId === ASSET_A ? 'sha-from-lookup' : null,
    );
    const media = blocks.find((block) => block.blockId === BLOCK.media);

    expect(media?.assets).toEqual([{id: ASSET_A, sha256: 'sha-from-lookup'}]);
  });

  it('projects a numbered list with its list type', async () => {
    const documentId = await seedDocument();
    await editLiveDocument(documentId, () => {
      const list = $getBlockById(BLOCK.list);
      if (list) {
        list.remove();
        const numbered = $createListNode('number');
        numbered.append($createListItemNode().append($createTextNode('one')));
        numbered.append($createListItemNode().append($createTextNode('two')));
        $setState(numbered, blockIdState, BLOCK.list);
        $getRoot().append(numbered);
      }
    });

    const blocks = await projectDocument(documentId);
    const list = blocks.find((block) => block.blockId === BLOCK.list);
    expect(list?.type).toBe('numbered-list');
    expect(list?.attrs).toEqual({listType: 'number'});
  });
});

describe('blockDigest', () => {
  it('does not change when a comment mark is added or removed', async () => {
    const documentId = await seedDocument();
    const before = (await projectDocument(documentId)).map(blockDigest);

    const marked = await editLiveDocument(documentId, () => {
      const paragraph = $getBlockById(BLOCK.paragraph);
      if (!paragraph || !$isElementNode(paragraph)) {
        throw new Error('paragraph block missing');
      }
      const selection = $createRangeSelection();
      selection.anchor.set(paragraph.getKey(), 0, 'element');
      selection.focus.set(
        paragraph.getKey(),
        paragraph.getChildrenSize(),
        'element',
      );
      $setSelection(selection);
      $addMarkID('comment-1', selection);
    });
    expect(JSON.stringify(marked)).toContain('markIds');

    const afterAdd = (await projectDocument(documentId)).map(blockDigest);
    expect(afterAdd).toEqual(before);

    const removed = await editLiveDocument(documentId, () => {
      $removeMarkID('comment-1');
    });
    expect(JSON.stringify(removed)).not.toContain('markIds');
    const afterRemove = (await projectDocument(documentId)).map(blockDigest);
    expect(afterRemove).toEqual(before);
  });

  const changes: Array<[string, DocOptions, DocOptions]> = [
    ['body text', {}, {paragraphText: 'Changed body'}],
    ['heading level', {}, {headingTag: 'h3'}],
    ['bold formatting', {}, {formattedStyle: 'bold'}],
    ['italic formatting', {}, {formattedStyle: 'italic'}],
    ['table cell text', {}, {tableCell: 'Grace'}],
    ['asset id', {}, {assetId: ASSET_B}],
    ['anchor ref', {}, {anchorRef: 'customer-43'}],
    ['anchor label', {}, {anchorLabel: 'Other customer'}],
  ];

  it.each(changes)(
    'changes when %s changes',
    async (_label, baseOptions, changedOptions) => {
      const base = await digestsFor(baseOptions);
      const changed = await digestsFor(changedOptions);
      expect(changed).not.toEqual(base);
    },
  );

  it('changes when the asset sha256 changes', async () => {
    const documentId = await seedDocument();
    const base = (await projectDocument(documentId)).map(blockDigest);
    const changed = (
      await projectDocument(
        documentId,
        new Map([[ASSET_A, 'sha-asset-changed']]),
      )
    ).map(blockDigest);

    expect(changed).not.toEqual(base);
    expect(changed.slice(0, 5)).toEqual(base.slice(0, 5));
  });

  it('produces the same digest for two identical documents', async () => {
    const first = await digestsFor();
    const second = await digestsFor();
    expect(second).toEqual(first);
  });

  it('does not depend on object key order', () => {
    const first: BlockProjection = {
      blockId: 'block-1',
      type: 'paragraph',
      attrs: {level: 1, listType: 'bullet'},
      text: 'Hello',
      format: ['bold', 'italic'],
      table: {columns: ['A'], rows: [['1']]},
      assets: [{id: ASSET_A, sha256: 'sha'}],
      anchors: [
        {
          anchorType: 'customer',
          ref: 'customer-42',
          label: 'Acme',
          display: 'inline',
        },
      ],
    };
    const second: BlockProjection = {
      anchors: [
        {
          display: 'inline',
          label: 'Acme',
          ref: 'customer-42',
          anchorType: 'customer',
        },
      ],
      assets: [{sha256: 'sha', id: ASSET_A}],
      table: {rows: [['1']], columns: ['A']},
      format: ['bold', 'italic'],
      text: 'Hello',
      attrs: {listType: 'bullet', level: 1},
      type: 'paragraph',
      blockId: 'block-1',
    };

    expect(blockDigest(second)).toBe(blockDigest(first));
  });

  it('normalizes line endings and Unicode before hashing', () => {
    const composed: BlockProjection = {
      blockId: 'block-1',
      type: 'paragraph',
      attrs: {},
      text: 'caf\u00e9\r\nnext',
      format: [],
      table: null,
      assets: [],
      anchors: [],
    };
    const decomposed: BlockProjection = {
      ...composed,
      text: 'cafe\u0301\nnext',
    };

    expect(blockDigest(decomposed)).toBe(blockDigest(composed));
  });
});

describe('manifestDigest', () => {
  const blocks = [
    {blockId: 'block-1', type: 'heading', required: true, digest: 'aaa'},
    {blockId: 'block-2', type: 'paragraph', required: false, digest: 'bbb'},
  ];

  it('is a stable SHA-256 of the template identity and ordered blocks', () => {
    const digest = manifestDigest('controlled-policy', '1.0.0', blocks);

    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(manifestDigest('controlled-policy', '1.0.0', blocks)).toBe(digest);
  });

  it('changes when a block is reordered, retyped, required, or redigested', () => {
    const digest = manifestDigest('controlled-policy', '1.0.0', blocks);

    expect(
      manifestDigest('controlled-policy', '1.0.0', [...blocks].reverse()),
    ).not.toBe(digest);
    expect(
      manifestDigest('controlled-policy', '1.0.0', [
        {...blocks[0]!, type: 'paragraph'},
        blocks[1]!,
      ]),
    ).not.toBe(digest);
    expect(
      manifestDigest('controlled-policy', '1.0.0', [
        {...blocks[0]!, required: false},
        blocks[1]!,
      ]),
    ).not.toBe(digest);
    expect(
      manifestDigest('controlled-policy', '1.0.0', [
        {...blocks[0]!, digest: 'ccc'},
        blocks[1]!,
      ]),
    ).not.toBe(digest);
  });

  it('changes with the template id or version', () => {
    const digest = manifestDigest('controlled-policy', '1.0.0', blocks);

    expect(manifestDigest('other-policy', '1.0.0', blocks)).not.toBe(digest);
    expect(manifestDigest('controlled-policy', '2.0.0', blocks)).not.toBe(
      digest,
    );
  });
});
