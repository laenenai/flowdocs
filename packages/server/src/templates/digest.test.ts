import {randomUUID} from 'node:crypto';

import {Hocuspocus} from '@hocuspocus/server';
import {$getBlockById, blockIdState} from '@lexical/extension';
import {$createLinkNode} from '@lexical/link';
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
  type TextFormatType,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {getDevUser} from '../auth.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {$createHostAnchorNode} from '../host-anchor-node.js';
import {$createImageNode} from '../image-node.js';
import {$createSectionNode} from '../section-node.js';
import {
  blockDigest,
  manifestDigest,
  manifestDigestForDocument,
} from './digest.js';
import {
  projectBlocks,
  projectDocument as projectLiveDocument,
} from './projection.js';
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
  formattedRuns?: Array<{text: string; format?: TextFormatType}>;
  linkHref?: string;
  linkTitle?: string;
  tableCell?: string;
  assetId?: string;
  anchorRef?: string;
  anchorLabel?: string;
  mediaOrder?: 'image-first' | 'anchor-first';
  listShape?: 'flat' | 'nested' | 'checked';
  listChecks?: boolean[];
  listIndent?: number;
  listType?: 'bullet' | 'number';
  listStart?: number;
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

  const formatted = $createParagraphNode();
  if (options.formattedRuns !== undefined) {
    for (const run of options.formattedRuns) {
      const node = $createTextNode(run.text);
      formatted.append(
        run.format === undefined ? node : node.setFormat(run.format),
      );
    }
  } else {
    const formattedText = $createTextNode(options.formattedText ?? 'Emphasis');
    if (options.formattedStyle !== undefined) {
      formattedText.setFormat(options.formattedStyle);
    }
    formatted.append(formattedText);
  }
  if (options.linkHref !== undefined) {
    const link = $createLinkNode(options.linkHref);
    if (options.linkTitle !== undefined) {
      link.setTitle(options.linkTitle);
    }
    link.append($createTextNode('Read more'));
    formatted.append(link);
  }
  appendBlock(formatted, BLOCK.formatted);

  const list =
    options.listShape === 'checked'
      ? $createListNode('check')
      : options.listType === 'number'
        ? $createListNode('number').setStart(options.listStart ?? 1)
        : $createListNode('bullet');
  if (options.listShape === 'nested') {
    const nested = $createListItemNode().append($createTextNode('one'));
    nested.append(
      $createListNode('bullet').append(
        $createListItemNode().append($createTextNode('one.a')),
      ),
    );
    list.append(nested);
    list.append($createListItemNode().append($createTextNode('two')));
  } else if (options.listShape === 'checked') {
    const checks = options.listChecks ?? [true, false];
    list.append(
      $createListItemNode()
        .setChecked(checks[0] ?? true)
        .append($createTextNode('one')),
    );
    list.append(
      $createListItemNode()
        .setChecked(checks[1] ?? false)
        .append($createTextNode('two')),
    );
  } else {
    const first = $createListItemNode().append($createTextNode('one'));
    list.append(first);
    if (options.listIndent !== undefined) {
      first.setIndent(options.listIndent);
    }
    list.append($createListItemNode().append($createTextNode('two')));
  }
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

  const media = $createParagraphNode();
  const image = $createImageNode(options.assetId ?? ASSET_A, 'Logo', null, null);
  const anchor = $createHostAnchorNode({
    anchorType: 'customer',
    ref: options.anchorRef ?? 'customer-42',
    label: options.anchorLabel ?? 'Acme Corp',
    display: 'inline',
  });
  if (options.mediaOrder === 'anchor-first') {
    media.append(anchor).append(image);
  } else {
    media.append(image).append(anchor);
  }
  appendBlock(media, BLOCK.media);
}

function buildSectionedDocument({
  emptyFinance = false,
}: {emptyFinance?: boolean} = {}): void {
  $getRoot().clear();
  const finance = $createSectionNode({
    sectionKey: 'finance',
    label: 'Finance',
  });
  const legal = $createSectionNode({sectionKey: 'legal', label: 'Legal'});
  $getRoot().append(finance, legal);

  if (!emptyFinance) {
    const budget = $createParagraphNode().append($createTextNode('Budget'));
    $setState(budget, blockIdState, 'block-budget');
    const assumptions = $createParagraphNode().append(
      $createTextNode('Assumptions'),
    );
    $setState(assumptions, blockIdState, 'block-assumptions');
    finance.append(budget, assumptions);
  }

  const jurisdiction = $createParagraphNode().append(
    $createTextNode('Jurisdiction'),
  );
  $setState(jurisdiction, blockIdState, 'block-jurisdiction');
  legal.append(jurisdiction);
}

async function seedSectionedDocument(
  options: {emptyFinance?: boolean} = {},
): Promise<string> {
  const documentId = `doc-${randomUUID()}`;
  await editLiveDocument(documentId, () => buildSectionedDocument(options));
  return documentId;
}

function projection(
  blockId: string,
  text: string,
  type = 'paragraph',
  attrs: Record<string, unknown> = {},
): BlockProjection {
  return {
    blockId,
    type,
    attrs,
    text,
    format: [],
    inline: [{type: 'text', text, format: []}],
    listItems: null,
    table: null,
    assets: [],
    anchors: [],
  };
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
  return projections.map((projection) => blockDigest(projection));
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
        inline: [
          {type: 'text', text: 'Controlled policy', format: []},
        ],
        listItems: null,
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
        inline: [{type: 'text', text: 'Hello world', format: []}],
        listItems: null,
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
        inline: [{type: 'text', text: 'Emphasis', format: []}],
        listItems: null,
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
        inline: [],
        listItems: [
          {
            depth: 0,
            indent: 0,
            checked: null,
            inline: [{type: 'text', text: 'one', format: []}],
          },
          {
            depth: 0,
            indent: 0,
            checked: null,
            inline: [{type: 'text', text: 'two', format: []}],
          },
        ],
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
        inline: [],
        listItems: null,
        table: {
          columns: ['Owner', 'Status'],
          rows: [['Ada', 'Draft']],
          columnInline: [
            [{type: 'text', text: 'Owner', format: []}],
            [{type: 'text', text: 'Status', format: []}],
          ],
          rowInline: [
            [
              [{type: 'text', text: 'Ada', format: []}],
              [{type: 'text', text: 'Draft', format: []}],
            ],
          ],
          columnCellAttrs: [
            {colSpan: 1, rowSpan: 1, header: true},
            {colSpan: 1, rowSpan: 1, header: true},
          ],
          rowCellAttrs: [
            [
              {colSpan: 1, rowSpan: 1, header: true},
              {colSpan: 1, rowSpan: 1, header: false},
            ],
          ],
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
        inline: [
          {type: 'image', assetId: ASSET_A},
          {
            type: 'anchor',
            anchorType: 'customer',
            ref: 'customer-42',
            label: 'Acme Corp',
            display: 'inline',
          },
        ],
        listItems: null,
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

describe('projectDocument', () => {
  it('returns sections: null and the flat live order for a flat document', async () => {
    const documentId = await seedDocument();
    const projected = await projectLiveDocument(
      hocuspocus,
      documentId,
      ASSET_HASHES,
    );

    expect(projected.sections).toBeNull();
    expect(projected.blocks.map((block) => block.blockId)).toEqual(BLOCK_ORDER);
  });

  it('projects live sections in order and flattens their blocks', async () => {
    const documentId = await seedSectionedDocument();
    const projected = await projectLiveDocument(
      hocuspocus,
      documentId,
      ASSET_HASHES,
    );

    expect(
      projected.sections?.map((section) => ({
        key: section.key,
        blockIds: section.blocks.map((block) => block.blockId),
      })),
    ).toEqual([
      {key: 'finance', blockIds: ['block-budget', 'block-assumptions']},
      {key: 'legal', blockIds: ['block-jurisdiction']},
    ]);
    expect(projected.blocks.map((block) => block.blockId)).toEqual([
      'block-budget',
      'block-assumptions',
      'block-jurisdiction',
    ]);
  });

  it('keeps an empty section in the projection', async () => {
    const documentId = await seedSectionedDocument({emptyFinance: true});
    const projected = await projectLiveDocument(
      hocuspocus,
      documentId,
      ASSET_HASHES,
    );

    expect(projected.sections).toEqual([
      {key: 'finance', blocks: []},
      {
        key: 'legal',
        blocks: [expect.objectContaining({blockId: 'block-jurisdiction'})],
      },
    ]);
  });
});

describe('blockDigest', () => {
  it('does not change when a comment mark is added or removed', async () => {
    const documentId = await seedDocument();
    const before = (await projectDocument(documentId)).map((projection) => blockDigest(projection));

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

    const afterAdd = (await projectDocument(documentId)).map((projection) => blockDigest(projection));
    expect(afterAdd).toEqual(before);

    const removed = await editLiveDocument(documentId, () => {
      $removeMarkID('comment-1');
    });
    expect(JSON.stringify(removed)).not.toContain('markIds');
    const afterRemove = (await projectDocument(documentId)).map((projection) => blockDigest(projection));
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
    [
      'link href',
      {linkHref: 'https://example.test/a'},
      {linkHref: 'https://example.test/b'},
    ],
    [
      'link title',
      {linkHref: 'https://example.test/a', linkTitle: 'A'},
      {linkHref: 'https://example.test/a', linkTitle: 'B'},
    ],
    ['image position', {}, {mediaOrder: 'anchor-first'}],
    ['list nesting depth', {}, {listShape: 'nested'}],
    [
      'list checked state',
      {listShape: 'checked', listChecks: [true, false]},
      {listShape: 'checked', listChecks: [false, false]},
    ],
  ];

  it.each(changes)(
    'changes when %s changes',
    async (_label, baseOptions, changedOptions) => {
      const base = await digestsFor(baseOptions);
      const changed = await digestsFor(changedOptions);
      expect(changed).not.toEqual(base);
    },
  );

  it('changes when bold moves between runs with identical text', async () => {
    const first = await digestsFor({
      formattedRuns: [
        {text: 'Alpha '},
        {text: 'Beta', format: 'bold'},
      ],
    });
    const second = await digestsFor({
      formattedRuns: [
        {text: 'Alpha', format: 'bold'},
        {text: ' Beta'},
      ],
    });

    expect(second).not.toEqual(first);
  });

  it('changes when an anchor moves within the inline run', async () => {
    const first = await digestsFor({mediaOrder: 'image-first'});
    const second = await digestsFor({mediaOrder: 'anchor-first'});

    expect(second).not.toEqual(first);
  });

  it('changes when list indentation changes without adding an item', async () => {
    const flat = await digestsFor({});
    const indented = await digestsFor({listIndent: 2});

    expect(indented).not.toEqual(flat);
  });

  it('changes when a numbered list start changes', async () => {
    const first = await digestsFor({listType: 'number', listStart: 1});
    const second = await digestsFor({listType: 'number', listStart: 2});

    expect(second).not.toEqual(first);
  });

  it('changes when the asset sha256 changes', async () => {
    const documentId = await seedDocument();
    const base = (await projectDocument(documentId)).map((projection) => blockDigest(projection));
    const changed = (
      await projectDocument(
        documentId,
        new Map([[ASSET_A, 'sha-asset-changed']]),
      )
    ).map((projection) => blockDigest(projection));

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
      inline: [{type: 'text', text: 'Hello', format: ['bold', 'italic']}],
      listItems: null,
      table: {
        columns: ['A'],
        rows: [['1']],
        columnInline: [[{type: 'text', text: 'A', format: []}]],
        rowInline: [[[{type: 'text', text: '1', format: []}]]],
        columnCellAttrs: [{colSpan: 1, rowSpan: 1, header: true}],
        rowCellAttrs: [[{colSpan: 1, rowSpan: 1, header: false}]],
      },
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
      table: {
        rows: [['1']],
        columns: ['A'],
        rowInline: [[[{type: 'text', text: '1', format: []}]]],
        columnInline: [[{type: 'text', text: 'A', format: []}]],
        columnCellAttrs: [{colSpan: 1, rowSpan: 1, header: true}],
        rowCellAttrs: [[{colSpan: 1, rowSpan: 1, header: false}]],
      },
      listItems: null,
      inline: [{type: 'text', text: 'Hello', format: ['bold', 'italic']}],
      format: ['bold', 'italic'],
      text: 'Hello',
      attrs: {listType: 'bullet', level: 1},
      type: 'paragraph',
      blockId: 'block-1',
    };

    expect(blockDigest(second)).toBe(blockDigest(first));
  });

  it('changes when a table cell span changes', () => {
    const base: BlockProjection = {
      blockId: 'block-1',
      type: 'table',
      attrs: {},
      text: '',
      format: [],
      inline: [],
      listItems: null,
      table: {
        columns: ['Owner'],
        rows: [['Ada']],
        columnInline: [[{type: 'text', text: 'Owner', format: []}]],
        rowInline: [[[{type: 'text', text: 'Ada', format: []}]]],
        columnCellAttrs: [{colSpan: 1, rowSpan: 1, header: true}],
        rowCellAttrs: [[{colSpan: 1, rowSpan: 1, header: false}]],
      },
      assets: [],
      anchors: [],
    };
    const merged: BlockProjection = {
      ...base,
      table: {
        ...base.table!,
        rowCellAttrs: [[{colSpan: 2, rowSpan: 1, header: false}]],
      },
    };

    expect(blockDigest(merged)).not.toBe(blockDigest(base));
  });

  it('normalizes line endings and Unicode before hashing', () => {
    const composed: BlockProjection = {
      blockId: 'block-1',
      type: 'paragraph',
      attrs: {},
      text: 'caf\u00e9\r\nnext',
      format: [],
      inline: [{type: 'text', text: 'caf\u00e9\r\nnext', format: []}],
      listItems: null,
      table: null,
      assets: [],
      anchors: [],
    };
    const decomposed: BlockProjection = {
      ...composed,
      text: 'cafe\u0301\nnext',
      inline: [{type: 'text', text: 'cafe\u0301\nnext', format: []}],
    };

    expect(blockDigest(decomposed)).toBe(blockDigest(composed));
  });

  it('binds the digest to the live section when one is supplied', () => {
    const block = projection('block-1', 'Budget');
    expect(blockDigest(block, null)).toBe(blockDigest(block));
    expect(blockDigest(block, 'finance')).toBe(
      blockDigest(block, 'finance'),
    );
    expect(blockDigest(block, 'finance')).not.toBe(
      blockDigest(block, 'legal'),
    );
  });
});

describe('manifestDigestForDocument', () => {
  const blockA = projection('block-1', 'Policy', 'heading', {level: 1});
  const blockB = projection('block-2', 'Body');
  const requiredByBlockId = new Map<string, boolean>([
    ['block-1', true],
    ['block-2', false],
  ]);
  const base = {
    templateId: 'controlled-policy',
    templateVersion: '1.0.0',
    requiredByBlockId,
  };

  it('keeps the schema-1 digest byte-identical', () => {
    const digest = manifestDigestForDocument({
      ...base,
      digestVersion: 1,
      sections: null,
      blocks: [blockA, blockB],
    });

    // Pinned golden: the v1 preimage must never change or old approvals break.
    expect(digest).toBe(
      '3f63311b4f825a7134e08b3da40befdc3622ec7d4992de57ccebfa1f94eafe48',
    );
    expect(digest).toBe(
      manifestDigest('controlled-policy', '1.0.0', [
        {
          blockId: 'block-1',
          type: 'heading',
          required: true,
          digest: blockDigest(blockA),
        },
        {
          blockId: 'block-2',
          type: 'paragraph',
          required: false,
          digest: blockDigest(blockB),
        },
      ]),
    );
  });

  it('changes the v2 digest when a block moves between sections', () => {
    const finance = {key: 'finance', blocks: [blockA, blockB]};
    const legal = {key: 'legal', blocks: [] as BlockProjection[]};
    const before = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections: [finance, legal],
      blocks: [blockA, blockB],
    });
    const after = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections: [
        {...finance, blocks: [blockA]},
        {...legal, blocks: [blockB]},
      ],
      blocks: [blockA, blockB],
    });

    // The flattened block order is identical; only membership changed.
    expect(after).not.toBe(before);
  });

  it('binds section order, keys, and empty sections in the v2 digest', () => {
    const finance = {key: 'finance', blocks: [blockA]};
    const legal = {key: 'legal', blocks: [blockB]};
    const digest = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections: [finance, legal],
      blocks: [blockA, blockB],
    });

    expect(
      manifestDigestForDocument({
        ...base,
        digestVersion: 2,
        sections: [legal, finance],
        blocks: [blockA, blockB],
      }),
    ).not.toBe(digest);
    expect(
      manifestDigestForDocument({
        ...base,
        digestVersion: 2,
        sections: [{...finance, key: 'legal'}, {...legal, key: 'finance'}],
        blocks: [blockA, blockB],
      }),
    ).not.toBe(digest);
    expect(
      manifestDigestForDocument({
        ...base,
        digestVersion: 2,
        sections: [...[finance, legal], {key: 'empty', blocks: []}],
        blocks: [blockA, blockB],
      }),
    ).not.toBe(digest);
  });

  it('binds a root-level block outside sections in the v2 digest', () => {
    const sections = [{key: 'finance', blocks: [blockA]}];
    const withoutRoot = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections,
      blocks: [blockA],
    });
    const withRoot = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections,
      blocks: [blockA, blockB],
    });

    // blockB is live but absent from every section: it must still bind.
    expect(withRoot).not.toBe(withoutRoot);
  });

  it('keeps the schema-1 and schema-2 digests distinct for the same blocks', () => {
    const v1 = manifestDigestForDocument({
      ...base,
      digestVersion: 1,
      sections: null,
      blocks: [blockA, blockB],
    });
    const v2 = manifestDigestForDocument({
      ...base,
      digestVersion: 2,
      sections: [{key: 'finance', blocks: [blockA, blockB]}],
      blocks: [blockA, blockB],
    });

    expect(v2).not.toBe(v1);
  });

  it('is stable for the same v2 structure', () => {
    const input = {
      ...base,
      digestVersion: 2,
      sections: [{key: 'finance', blocks: [blockA, blockB]}],
      blocks: [blockA, blockB],
    };

    expect(manifestDigestForDocument(input)).toBe(
      manifestDigestForDocument({...input}),
    );
  });

  it('rejects a v2 digest when the live tree has no section structure', () => {
    expect(() =>
      manifestDigestForDocument({
        ...base,
        digestVersion: 2,
        sections: null,
        blocks: [blockA],
      }),
    ).toThrow(/section structure/i);
  });

  it('rejects an unknown digest version', () => {
    expect(() =>
      manifestDigestForDocument({
        ...base,
        digestVersion: 3,
        sections: null,
        blocks: [blockA],
      }),
    ).toThrow(/digest version/i);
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
