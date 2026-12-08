import {describe, expect, it} from 'vitest';

import {blocksFromYState} from '../markdown.js';
import {readStateAsJSON} from '../seed.js';
import {buildTemplateState} from './instantiate.js';
import type {
  Schema1DocumentTemplateManifest,
  Schema2DocumentTemplateManifest,
} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';

function manifest(
  overrides: Partial<Schema1DocumentTemplateManifest> = {},
): Schema1DocumentTemplateManifest {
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

function schema2Fixture(): Schema2DocumentTemplateManifest {
  return {
    schema: 2,
    id: 'controlled-policy',
    version: '2.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
    workflow: {id: 'flowdoc/single-review', version: 1},
    sections: [
      {
        key: 'finance',
        label: {en: 'Finance'},
        instructions: {en: 'Budget, assumptions, and financial risks.'},
      },
      {
        key: 'legal',
        label: {en: 'Legal'},
        instructions: {en: 'Jurisdiction, obligations, and approvals.'},
      },
    ],
    blocks: [
      {
        key: 'budget',
        section: 'finance',
        type: 'table',
        required: true,
        readonly: true,
        label: {en: 'Budget'},
        table: {columns: ['Cost centre', 'Amount']},
      },
      {
        key: 'assumptions',
        section: 'finance',
        type: 'paragraph',
        required: false,
        label: {en: 'Assumptions'},
        initialText: {en: 'Modeling notes'},
      },
      {
        key: 'jurisdiction',
        section: 'legal',
        type: 'paragraph',
        required: true,
        label: {en: 'Jurisdiction'},
        initialText: {en: 'Governing law'},
      },
    ],
    checks: [],
  };
}

type SerializedNode = {
  type: string;
  tag?: string;
  listType?: string;
  sectionKey?: string;
  label?: string;
  instructions?: string | null;
  children?: SerializedNode[];
  text?: string;
  $?: {blockId?: string};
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
  it('excludes schema-3 trees at both the type and runtime boundaries', () => {
    const tree = {schema: 3, kind: 'tree'} as TreeTemplateManifest;
    if (false) {
      // @ts-expect-error Schema-3 trees must use the tree compiler, not block seeding.
      buildTemplateState(tree);
    }
    expect(() => buildTemplateState(tree as never)).toThrow(/document template/i);
  });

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

  it('seeds schema-2 table body rows after the header', () => {
    const fixture = schema2Fixture();
    const budget = fixture.blocks[0]!;
    budget.table = {
      columns: ['Cost centre', 'Amount'],
      initialRows: [
        ['Platform', '120000'],
        ['Security', '80000'],
      ],
    };

    const {state} = buildTemplateState(fixture);
    const finance = children(state)[0]!;
    const table = (finance.children ?? [])[0]!;
    expect(table.type).toBe('table');
    expect(
      (table.children ?? []).map((row) =>
        (row.children ?? []).map(textOf),
      ),
    ).toEqual([
      ['Cost centre', 'Amount'],
      ['Platform', '120000'],
      ['Security', '80000'],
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

  it('keeps schema-1 documents flat with no sections', () => {
    const value = manifest();
    const {state, sections, blocks} = buildTemplateState(value);

    expect(sections).toEqual([]);
    expect(blocks.map((block) => block.ordinal)).toEqual([0, 1, 2, 3, 4]);
    expect(blocks.every((block) => block.sectionKey === null)).toBe(true);
    expect(blocks.every((block) => block.readonly === false)).toBe(true);
    expect(children(state).every((node) => node.type !== 'section')).toBe(true);
  });

  it('seeds schema-2 blocks inside their sections and returns section instances', () => {
    const {state, sections, blocks} = buildTemplateState(schema2Fixture());

    expect(sections.map((section) => section.key)).toEqual(['finance', 'legal']);
    expect(sections.map((section) => section.ordinal)).toEqual([0, 1]);
    expect(sections[0]).toMatchObject({
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget, assumptions, and financial risks.'},
    });
    expect(blocks.find((block) => block.positionKey === 'budget')?.sectionKey).toBe(
      'finance',
    );
    expect(
      blocks.find((block) => block.positionKey === 'jurisdiction')?.sectionKey,
    ).toBe('legal');
    expect(blocks.find((block) => block.positionKey === 'budget')?.readonly).toBe(
      true,
    );
    expect(
      blocks.find((block) => block.positionKey === 'assumptions')?.readonly,
    ).toBe(false);

    const rootNodes = children(state);
    expect(rootNodes.map((node) => node.type)).toEqual(['section', 'section']);
    expect(rootNodes.map((node) => node.sectionKey)).toEqual([
      'finance',
      'legal',
    ]);
    expect(rootNodes[0]?.label).toBe('Finance');
    expect(rootNodes[0]?.instructions).toBe(
      'Budget, assumptions, and financial risks.',
    );
    expect(rootNodes[0]?.children?.map((node) => node.type)).toEqual([
      'table',
      'paragraph',
    ]);
    expect(rootNodes[1]?.children?.map((node) => node.type)).toEqual([
      'paragraph',
    ]);

    // Blocks are seeded in manifest order within their own section.
    expect(blocks.map((block) => block.positionKey)).toEqual([
      'budget',
      'assumptions',
      'jurisdiction',
    ]);
    expect(blocks.map((block) => block.ordinal)).toEqual([0, 1, 0]);

    // The section wrapper is structural, not a block: only its children carry
    // block ids in the seeded state.
    const seededIds = rootNodes.flatMap((node) =>
      (node.children ?? []).map((child) => child.$?.blockId),
    );
    expect(seededIds).toEqual(blocks.map((block) => block.blockId));
    expect(new Set(seededIds).size).toBe(seededIds.length);
    expect(rootNodes.every((node) => node.$?.blockId === undefined)).toBe(true);
  });

  it('returns schema-2 rows in manifest order when sections interleave', () => {
    const value: Schema2DocumentTemplateManifest = {
      ...schema2Fixture(),
      blocks: [
        {
          key: 'finance-a',
          section: 'finance',
          type: 'paragraph',
          required: true,
          label: {en: 'Finance A'},
          initialText: {en: 'A'},
        },
        {
          key: 'legal-b',
          section: 'legal',
          type: 'paragraph',
          required: true,
          label: {en: 'Legal B'},
          initialText: {en: 'B'},
        },
        {
          key: 'finance-c',
          section: 'finance',
          type: 'paragraph',
          required: false,
          label: {en: 'Finance C'},
          initialText: {en: 'C'},
        },
      ],
    };

    const {state, blocks} = buildTemplateState(value);

    expect(blocks.map((block) => block.positionKey)).toEqual([
      'finance-a',
      'legal-b',
      'finance-c',
    ]);
    expect(blocks.map((block) => block.ordinal)).toEqual([0, 0, 1]);
    expect(blocks.map((block) => block.sectionKey)).toEqual([
      'finance',
      'legal',
      'finance',
    ]);

    // The document itself still groups children by section and preserves the
    // manifest order within each section.
    const rootNodes = children(state);
    expect(rootNodes[0]?.children?.map(textOf)).toEqual(['A', 'C']);
    expect(rootNodes[1]?.children?.map(textOf)).toEqual(['B']);
  });
});
