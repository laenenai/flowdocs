import type {SerializedEditorState} from 'lexical';
import {describe, expect, it} from 'vitest';

import {createHeadlessEditor} from '../editor.js';
import {
  KNOWN_NODE_TYPES,
  remapDocumentState,
  stripCommentMarks,
  validateDocumentState,
} from './document.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {
  makeDocument,
  makeParagraph,
  makeText,
  type TestDocumentNode,
} from './document.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const assetId = '33333333-3333-4333-8333-333333333333';
const remappedAssetId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function asRecord(value: unknown): Record<string, any> {
  return value as Record<string, any>;
}

function firstParagraph(document: SerializedEditorState): Record<string, any> {
  return asRecord(document.root.children[0]);
}

it('accepts an inline mention and rejects unknown fields', () => {
  const doc = makeDocument({
    node: {type: 'mention', version: 1, id: 'u-17', label: 'Finance Reviewer'},
  });
  const result = validate(doc, 'export');
  expect(firstParagraph(result.document).children[1]).toMatchObject({
    type: 'mention',
    id: 'u-17',
    label: 'Finance Reviewer',
  });

  const dirty = makeDocument({
    node: {
      type: 'mention',
      version: 1,
      id: 'u-17',
      label: 'Finance Reviewer',
      email: 'leak@example.com',
    },
  });
  expect(() => validate(dirty)).toThrow(/unknown field/i);
});

it('accepts an auto-link and keeps its URL', () => {
  const doc = makeDocument({
    node: {
      type: 'autolink',
      version: 1,
      url: 'https://example.com/docs',
      isUnlinked: false,
      rel: null,
      target: null,
      title: null,
      children: [makeText('https://example.com/docs')],
      direction: null,
      format: '',
      indent: 0,
    },
  });
  const result = validate(doc, 'export');
  expect(firstParagraph(result.document).children[1]).toMatchObject({
    type: 'autolink',
    url: 'https://example.com/docs',
  });
});

it('falls back to the label for an invalid mention on import but fails on export', () => {
  const doc = makeDocument({
    node: {type: 'mention', version: 1, id: '', label: 'Safe label'},
  });
  const result = validate(doc);
  expect(result.warnings).toContain('invalid mention replaced with its label');
  expect(firstParagraph(result.document).children[1]).toMatchObject({
    type: 'text',
    text: 'Safe label',
  });
  expect(() => validate(doc, 'export')).toThrow(/mention/i);
});

function firstText(document: SerializedEditorState): Record<string, any> {
  return firstParagraph(document).children[0];
}

function validate(
  document: unknown,
  mode: 'export' | 'import' = 'import',
  overrides: Partial<Parameters<typeof validateDocumentState>[1]> = {},
) {
  return validateDocumentState(document, {mode, limits, ...overrides});
}

it('keeps the known-node registry in sync with the server headless editor', () => {
  const editor = createHeadlessEditor();
  expect(new Set([...editor._nodes.keys()])).toEqual(
    new Set(Object.keys(KNOWN_NODE_TYPES)),
  );
});

it('accepts section containers and rejects nested sections', () => {
  const makeSection = (): TestDocumentNode => ({
    type: 'section',
    version: 1,
    sectionKey: 'finance',
    label: 'Finance',
    instructions: 'Budget',
    children: [makeParagraph()],
    direction: null,
    format: '',
    indent: 0,
  });
  const state = {
    root: {
      type: 'root',
      version: 1,
      children: [makeSection()],
      direction: null,
      format: '',
      indent: 0,
    },
  } as unknown as SerializedEditorState;

  const result = validate(state);
  expect(asRecord(result.document.root.children[0]).type).toBe('section');

  const nested = structuredClone(state);
  const section = asRecord(nested.root.children[0]);
  section.children.push(makeSection());
  expect(() => validate(nested)).toThrow(/cannot contain section/);
});

it('preserves block ids and unknown $ state without mutating the input', () => {
  const input = makeDocument({
    blockId: 'b1',
    state: {future: 'x'},
    link: 'HTTP://Example.COM',
  });
  const result = validate(input, 'export', {
    assetIds: new Set([assetId]),
    threadIds: new Set(['c-1']),
  });
  expect(firstParagraph(result.document).$).toEqual({blockId: 'b1', future: 'x'});
  expect(firstParagraph(result.document).children[1].url).toBe('http://example.com/');
  expect(firstParagraph(input).children[1].url).toBe('HTTP://Example.COM');
  expect(result.document).not.toBe(input);
});

it('warns that preserved unknown $ state stays inert on import', () => {
  const result = validate(makeDocument({state: {future: 'x'}}));
  expect(firstParagraph(result.document).$).toEqual({future: 'x'});
  expect(result.warnings).toContain(
    "unknown node state 'future' preserved at root.children[0]",
  );
});

it('strips markIds for content and leaves block ids', () => {
  const {document, stripped} = stripCommentMarks(
    makeDocument({blockId: 'b1', markIds: ['c-1']}),
  );
  expect(stripped).toBe(1);
  expect(firstParagraph(document).$).toEqual({blockId: 'b1'});
  expect(firstText(document).$).toBeUndefined();
});

it('strips marks during document validation after collecting their ids', () => {
  const result = validate(makeDocument({markIds: ['c-1']}), 'export', {
    stripMarks: true,
  });
  expect(firstText(result.document).$).toBeUndefined();
  expect(result.threadIds).toEqual(new Set(['c-1']));
});

it('rejects unknown node types and versions with a clear message', () => {
  expect(() =>
    validate({
      root: {type: 'root', children: [{type: 'sealed-block', version: 1}]},
    }),
  ).toThrow(/sealed-block/);
  expect(() =>
    validate(
      makeDocument({
        node: {
          type: 'lce-image',
          version: 2,
          assetId,
          alt: '',
          width: null,
          height: null,
        },
      }),
    ),
  ).toThrow(/lce-image@2/);
  expect(() => validate(makeDocument({node: {type: 'text', version: 0, text: 'x'}}))).toThrow(
    /text@0/,
  );
});

it('rejects duplicate and malformed block ids with InvalidBlockId', () => {
  for (const document of [
    makeDocument({blockId: 'b1', duplicateBlockId: 'b1'}),
    makeDocument({blockId: 'not valid!'}),
  ]) {
    expect(() => validate(document)).toThrow(FlowdocError);
    try {
      validate(document);
    } catch (error) {
      expect(asRecord(error).code).toBe('InvalidBlockId');
    }
  }
});

it.each([
  'javascript:alert(1)',
  ' JaVaScRiPt:alert(1)',
  'java\nscript:alert(1)',
  'javascript&#58;alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
  '//evil.example/path',
  '/\\evil.example/path',
  '..\\..\\evil',
  'relative/path',
  'https://example.com/\u0000',
])('rejects unsafe or non-canonical link %j', (link) => {
  expect(() => validate(makeDocument({link}))).toThrow(/link/i);
});

it.each(['#section', '/absolute/path', '?query=yes', './relative', '../relative', 'mailto:a@example.com', 'tel:+12025550100'])(
  'accepts allowed link %s',
  (link) => {
    expect(() => validate(makeDocument({link}))).not.toThrow();
  },
);

it('rejects prototype keys recursively, including inside unknown node state', () => {
  expect(() =>
    validate(
      JSON.parse('{"root":{"__proto__":{"x":1},"type":"root","children":[]}}'),
    ),
  ).toThrow(/document/i);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const document = JSON.parse(
      `{"root":{"type":"root","children":[{"type":"paragraph","children":[],"$":{"future":{"${key}":{}}}}]}}`,
    );
    expect(() => validate(document)).toThrow(/document/i);
  }
});

it('falls back to an inline label for an invalid host anchor on import but fails on export', () => {
  const doc = makeDocument({
    node: {
      type: 'host-anchor',
      version: 1,
      anchorType: 'c',
      ref: 'x'.repeat(5000),
      label: 'Safe',
      display: 'inline',
    },
  });
  const result = validate(doc);
  expect(result.warnings).toContain('host anchor ref truncated');
  expect(firstParagraph(result.document).children[1]).toMatchObject({
    type: 'text',
    text: 'Safe',
  });
  expect(() => validate(doc, 'export')).toThrow(/anchor/i);
});

it('falls back to a labelled paragraph for an invalid block host anchor', () => {
  const result = validate({
    root: {
      type: 'root',
      version: 1,
      children: [
        {
          type: 'host-anchor',
          version: 1,
          anchorType: '',
          ref: 'secret-ref',
          label: 'Plain label',
          display: 'block',
        },
      ],
    },
  });
  const fallback = firstParagraph(result.document);
  expect(fallback.type).toBe('paragraph');
  expect(fallback.children[0].text).toBe('Plain label');
  expect(JSON.stringify(result.document)).not.toContain('secret-ref');
});

it('remaps asset and thread ids without mutating the input and warns about orphan marks', () => {
  const doc = makeDocument({blockId: 'b1', markIds: ['c-1', 'c-unknown'], assetId});
  const result = remapDocumentState(
    doc,
    {
      assetIds: new Map([[assetId, remappedAssetId]]),
      threadIds: new Map([['c-1', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']]),
    },
    {allowMissingAssets: false},
  );
  expect(firstParagraph(result.document).$).toEqual({blockId: 'b1'});
  expect(firstText(result.document).$).toEqual({
    markIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'c-unknown'],
  });
  expect(firstParagraph(result.document).children[1].assetId).toBe(remappedAssetId);
  expect(firstParagraph(doc).children[1].assetId).toBe(assetId);
  expect(result.warnings).toContain('orphan comment mark c-unknown');
});

it('rejects unmapped image assets unless history mode allows them', () => {
  const doc = makeDocument({assetId});
  const maps = {assetIds: new Map<string, string>(), threadIds: new Map<string, string>()};
  expect(() => remapDocumentState(doc, maps, {allowMissingAssets: false})).toThrow(
    /asset/i,
  );
  expect(() => remapDocumentState(doc, maps, {allowMissingAssets: true})).not.toThrow();
  expect(() => validate(doc, 'import', {assetIds: new Set()})).toThrow(/asset/i);
  expect(() => validate(doc, 'import')).not.toThrow();
});

it('strips invalid mark ids on import and rejects them on export', () => {
  const document = makeDocument({markIds: ['valid-id', 'bad id']});
  const imported = validate(document);
  expect(firstText(imported.document).$.markIds).toEqual(['valid-id']);
  expect(imported.warnings).toContain('invalid comment mark bad id stripped');
  expect(() => validate(document, 'export')).toThrow(/mark/i);
});

describe('CSS allowlist', () => {
  it.each([
    'color: url(javascript:alert(1))',
    'background-color: expression(alert(1))',
    'color: var(--attacker)',
    'font-size: calc(100% - 1px)',
    'font-family: @import',
    'font-family: bad\\family',
    'color: red\u0001',
    `color: ${'a'.repeat(2049)}`,
    'color: red;'.repeat(205),
  ])('rejects unsafe style on export: %s', (style) => {
    expect(() => validate(makeDocument({style}), 'export')).toThrow(/document|style/i);
  });

  it('drops invalid declarations on import while retaining valid style and textStyle declarations', () => {
    const result = validate(
      makeDocument({
        style:
          'color: red; position: fixed; background-color: url(javascript:alert(1));font-size:12px',
        textStyle: 'text-align: center; behavior: url(#xss)',
      }),
    );
    expect(firstText(result.document).style).toBe('color: red; font-size:12px');
    expect(firstParagraph(result.document).textStyle).toBe('text-align: center');
    expect(result.warnings.filter((warning) => /style/i.test(warning))).toHaveLength(3);
  });

  it('sets style to an empty string when every declaration is invalid', () => {
    const result = validate(makeDocument({style: 'position: fixed; color: url(x)'}));
    expect(firstText(result.document).style).toBe('');
  });

  it('round-trips every allowed CSS property unchanged', () => {
    const style =
      'color: #aabbcc; background-color: rgb(1, 2, 3); font-size: 16px; ' +
      'font-family: "Open Sans", sans-serif; font-weight: 700; font-style: italic; ' +
      'text-decoration: underline line-through; text-align: left; line-height: 1.5; ' +
      'letter-spacing: -0.2px; text-indent: 1em; white-space: pre-wrap; ' +
      'vertical-align: middle; padding-left: 2%;';
    for (const mode of ['import', 'export'] as const) {
      const result = validate(makeDocument({style, textStyle: style}), mode);
      expect(firstText(result.document).style).toBe(style);
      expect(firstParagraph(result.document).textStyle).toBe(style);
    }
  });

  it('enforces the CSS policy on element textStyle during export', () => {
    expect(() => validate(makeDocument({textStyle: 'color: url(x)'}), 'export')).toThrow(
      /document|style/i,
    );
  });

  it('checks length and control characters before the whitespace fast path', () => {
    const spaces = ' '.repeat(2_049);
    expect(() => validate(makeDocument({style: spaces}), 'export')).toThrow(
      /style|2048/i,
    );
    const importedSpaces = validate(makeDocument({style: spaces}));
    expect(firstText(importedSpaces.document).style).toBe('');
    expect(
      importedSpaces.warnings.some((warning) => /style/i.test(warning)),
    ).toBe(true);

    const newlines = '\n\n\n';
    expect(() => validate(makeDocument({textStyle: newlines}), 'export')).toThrow(
      /style/i,
    );
    const importedNewlines = validate(makeDocument({textStyle: newlines}));
    expect(firstParagraph(importedNewlines.document).textStyle).toBe('');
    expect(
      importedNewlines.warnings.some((warning) => /style/i.test(warning)),
    ).toBe(true);
  });
});

describe('strict node schemas', () => {
  it('rejects children that are invalid for the parent node type', () => {
    const rootWithText = {
      root: {type: 'root', version: 1, children: [makeText()]},
    };
    expect(() => validate(rootWithText)).toThrow(/root.*text|text.*root/i);

    const paragraphWithListItem = makeDocument({
      node: {
        type: 'listitem',
        version: 1,
        children: [],
        value: 1,
      },
    });
    expect(() => validate(paragraphWithListItem)).toThrow(/paragraph.*listitem|listitem.*paragraph/i);

    const tableWithParagraph = {
      root: {
        type: 'root',
        version: 1,
        children: [
          {
            type: 'table',
            version: 1,
            children: [makeParagraph()],
          },
        ],
      },
    };
    expect(() => validate(tableWithParagraph)).toThrow(/table.*paragraph|paragraph.*table/i);
  });

  it.each([
    ['format', -1],
    ['format', 1.5],
    ['detail', 4],
    ['mode', 'unsafe'],
    ['style', 1],
  ])('rejects invalid text scalar %s=%j', (field, value) => {
    const document = makeDocument();
    firstText(document)[field] = value;
    expect(() => validate(document)).toThrow(/document|text/i);
  });

  it.each([
    ['format', 'unsafe'],
    ['indent', -1],
    ['direction', 'sideways'],
    ['children', {}],
    ['textStyle', 1],
  ])('rejects invalid element scalar %s=%j', (field, value) => {
    const document = makeDocument();
    firstParagraph(document)[field] = value;
    expect(() => validate(document)).toThrow(/document|paragraph/i);
  });

  it('rejects unknown non-state fields rather than passing them to a renderer', () => {
    const document = makeDocument();
    firstText(document).onerror = 'alert(1)';
    expect(() => validate(document)).toThrow(/onerror/i);
  });

  it('enforces text, alt text, and image dimension limits', () => {
    expect(() => validate(makeDocument({text: 'x'.repeat(1_000_001)}))).toThrow(/text/i);

    const image = (alt: string, width: unknown, height: unknown): TestDocumentNode => ({
      type: 'lce-image',
      version: 1,
      assetId,
      alt,
      width,
      height,
    });
    expect(() => validate(makeDocument({node: image('x'.repeat(1025), 1, 1)}))).toThrow(/alt/i);
    expect(() => validate(makeDocument({node: image('', -1, 1)}))).toThrow(/width/i);
    const missingWidth = image('', 1, 1);
    delete missingWidth.width;
    expect(() => validate(makeDocument({node: missingWidth}))).toThrow(/width/i);
    expect(() =>
      validate(makeDocument({node: image('', Number.MAX_SAFE_INTEGER, 2)})),
    ).toThrow(/pixel|dimension/i);
  });

  it('enforces node and depth limits before walking the document', () => {
    expect(() =>
      validate(makeDocument(), 'import', {
        limits: {...limits, maxDocumentNodes: 2},
      }),
    ).toThrow(/nodes/i);

    const deep = makeDocument();
    firstParagraph(deep).children = [
      {
        type: 'link',
        version: 1,
        url: '#deep',
        children: [makeText('deep')],
      },
    ];
    expect(() =>
      validate(deep, 'import', {limits: {...limits, maxDocumentDepth: 3}}),
    ).toThrow(/depth/i);
  });

  it('counts primitive children against the node budget', () => {
    const primitives = makeDocument();
    firstParagraph(primitives).children = ['a', 'b', 'c', 'd'];
    try {
      validate(primitives, 'import', {
        limits: {...limits, maxDocumentNodes: 3},
      });
      expect.unreachable('primitive children must consume the node budget');
    } catch (error) {
      expect(error).toBeInstanceOf(FlowdocError);
      expect((error as FlowdocError).code).toBe('PayloadTooLarge');
    }

    const oversized = makeDocument();
    firstParagraph(oversized).children = new Array(
      limits.maxDocumentNodes + 1,
    ).fill('x');
    expect(() =>
      validate(oversized, 'import'),
    ).toThrow(/too many nodes/i);
  });

  it('accepts every registered public node in a valid structure', () => {
    const inline = () => [makeText('content')];
    const cell = () => ({
      type: 'tablecell',
      version: 1,
      children: [makeParagraph(inline())],
      headerState: 0,
    });
    const root: TestDocumentNode = {
      type: 'root',
      version: 1,
      children: [
        {type: 'heading', version: 1, tag: 'h2', children: inline()},
        {type: 'quote', version: 1, children: inline()},
        {
          type: 'quote',
          version: 1,
          shadowRoot: true,
          children: [makeParagraph(inline())],
        },
        {
          type: 'code',
          version: 1,
          language: 'javascript',
          children: [
            ...inline(),
            {...makeText('\t'), type: 'tab'},
          ],
        },
        {type: 'horizontalrule', version: 1},
        {
          type: 'list',
          version: 1,
          listType: 'bullet',
          start: 1,
          tag: 'ul',
          children: [
            {type: 'listitem', version: 1, value: 1, children: inline()},
          ],
        },
        {
          type: 'table',
          version: 1,
          children: [
            {type: 'tablerow', version: 1, children: [cell()]},
          ],
        },
      ],
    };
    expect(() => validate({root})).not.toThrow();
  });
});
