import {describe, expect, it} from 'vitest';

import {blocksFromYState} from '../markdown.js';
import {readStateAsJSON} from '../seed.js';
import {buildTemplateState} from './instantiate.js';
import type {TemplateManifest} from './types.js';

function manifest(
  overrides: Partial<TemplateManifest> = {},
): TemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 2,
        label: {en: 'Purpose', ar: 'الغرض'},
        required: true,
        instructions: {en: 'State why this policy exists.'},
        initialText: {en: 'Purpose', ar: 'الغرض'},
      },
      {
        key: 'scope',
        type: 'paragraph',
        label: {en: 'Scope'},
        required: true,
        initialText: {en: 'Say what is in scope.'},
      },
      {
        key: 'steps',
        type: 'numbered-list',
        label: {en: 'Steps'},
        required: false,
        initialItems: ['Draft', 'Review'],
      },
      {
        key: 'notes',
        type: 'bulleted-list',
        label: {en: 'Notes'},
        required: false,
        initialItems: ['Keep it short'],
      },
      {
        key: 'risks',
        type: 'table',
        label: {en: 'Risks'},
        required: true,
        table: {columns: ['Risk', 'Mitigation', 'Owner']},
      },
    ],
    checks: [],
    ...overrides,
  };
}

type SerializedNode = {
  type: string;
  tag?: string;
  listType?: string;
  children?: SerializedNode[];
  text?: string;
};

function children(state: Uint8Array): SerializedNode[] {
  const json = readStateAsJSON(state);
  return (json.root.children ?? []) as unknown as SerializedNode[];
}

function textOf(node: SerializedNode): string {
  if (node.text !== undefined) {
    return node.text;
  }
  return (node.children ?? []).map(textOf).join('');
}

describe('buildTemplateState', () => {
  it('seeds manifest blocks in order with their node types', () => {
    const {state} = buildTemplateState(manifest());
    const nodes = children(state);

    expect(nodes.map((node) => node.type)).toEqual([
      'heading',
      'paragraph',
      'list',
      'list',
      'table',
    ]);
    expect(nodes[0]?.tag).toBe('h2');
    expect(nodes[2]?.listType).toBe('number');
    expect(nodes[3]?.listType).toBe('bullet');
  });

  it('seeds headings, paragraphs, list items, and table header cells', () => {
    const {state} = buildTemplateState(manifest());
    const nodes = children(state);

    expect(textOf(nodes[0]!)).toBe('Purpose');
    expect(textOf(nodes[1]!)).toBe('Say what is in scope.');

    const numbered = nodes[2]!.children ?? [];
    expect(numbered.map(textOf)).toEqual(['Draft', 'Review']);

    const bulleted = nodes[3]!.children ?? [];
    expect(bulleted.map(textOf)).toEqual(['Keep it short']);

    const table = nodes[4]!;
    const rows = table.children ?? [];
    expect(rows).toHaveLength(1);
    expect((rows[0]?.children ?? []).map(textOf)).toEqual([
      'Risk',
      'Mitigation',
      'Owner',
    ]);
  });

  it('returns one block instance per manifest block, with unique ids', () => {
    const value = manifest();
    const {state, blocks} = buildTemplateState(value);

    expect(blocks).toHaveLength(value.blocks.length);
    expect(blocks.map((block) => block.positionKey)).toEqual(
      value.blocks.map((block) => block.key),
    );
    expect(blocks.map((block) => block.blockType)).toEqual(
      value.blocks.map((block) => block.type),
    );
    expect(blocks.map((block) => block.ordinal)).toEqual([0, 1, 2, 3, 4]);
    expect(blocks.map((block) => block.required)).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(blocks[0]?.label).toEqual(value.blocks[0]?.label);
    expect(blocks[0]?.instructions).toEqual(value.blocks[0]?.instructions);
    expect(blocks[1]?.instructions).toBeNull();

    const ids = blocks.map((block) => block.blockId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{4,64}$/);
    }

    // The ids in the registry are the ids the seeded Yjs state exposes.
    expect(blocksFromYState(state).map((block) => block.id)).toEqual(ids);

    // Every instantiation gets fresh ids, even from the same manifest.
    const second = buildTemplateState(value);
    expect(
      new Set([...ids, ...second.blocks.map((block) => block.blockId)]).size,
    ).toBe(ids.length + second.blocks.length);
  });

  it('uses the requested locale for content', () => {
    const {state} = buildTemplateState(manifest(), 'ar');
    const nodes = children(state);
    expect(textOf(nodes[0]!)).toBe('الغرض');
  });

  it('falls back to defaultLocale, then en, for missing locale text', () => {
    const arabicDefault = manifest({defaultLocale: 'ar'});
    const nodes = children(buildTemplateState(arabicDefault).state);
    expect(textOf(nodes[0]!)).toBe('الغرض');
    expect(textOf(nodes[1]!)).toBe('Say what is in scope.');

    const englishOnly = manifest({
      defaultLocale: 'ar',
      blocks: [
        {
          key: 'purpose',
          type: 'heading',
          level: 1,
          label: {en: 'Purpose'},
          required: true,
          initialText: {en: 'Purpose'},
        },
      ],
    });
    const fallback = children(buildTemplateState(englishOnly).state);
    expect(textOf(fallback[0]!)).toBe('Purpose');
  });

  it('falls back to the localized label when a heading has no initialText', () => {
    const value = manifest({
      blocks: [
        {
          key: 'purpose',
          type: 'heading',
          level: 3,
          label: {en: 'Purpose', ar: 'الغرض'},
          required: true,
        },
      ],
    });
    const nodes = children(buildTemplateState(value, 'ar').state);
    expect(nodes[0]?.tag).toBe('h3');
    expect(textOf(nodes[0]!)).toBe('الغرض');
  });
});
