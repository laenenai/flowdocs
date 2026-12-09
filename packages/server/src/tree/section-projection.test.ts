import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {createDocumentRecord, deleteDocumentRecord} from '../db.js';
import {createInitialState} from '../seed.js';
import type {TreeSectionType} from '../templates/tree-manifest.js';
import {buildSectionContent} from './section-content.js';
import {projectSectionBlocks} from './section-projection.js';

const sectionType: TreeSectionType = {
  label: {en: 'Overview'},
  content: {kind: 'document'},
  blocks: [
    {
      key: 'summary',
      type: 'paragraph',
      label: {en: 'Summary'},
      required: true,
      instructions: {en: 'Summarize.'},
    },
  ],
  checks: [],
  review: 'required',
};

function ids(...values: string[]): () => string {
  let index = 0;
  return () => values[index++]!;
}

describe.skipIf(!TEST_DATABASE_URL)('projectSectionBlocks', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('projects a seeded section keyed by tree_section_blocks.block_id', async () => {
    const built = buildSectionContent({
      sectionType,
      createBlockId: ids(randomUUID()),
    });
    const id = randomUUID();
    await createDocumentRecord(
      id,
      'default',
      `section-projection/${id}`,
      'Section',
      built.state,
    );
    try {
      const projected = await projectSectionBlocks({
        contentDocumentId: id,
        blocks: built.blocks,
      });
      expect(projected.size).toBe(1);
      expect(projected.has(built.blocks[0]!.blockId)).toBe(true);
      expect(projected.get(built.blocks[0]!.blockId)?.type).toBe('paragraph');
    } finally {
      await deleteDocumentRecord(id);
    }
  });

  it('projects an empty section to an empty map without touching a document', async () => {
    const built = buildSectionContent({
      sectionType: {...sectionType, blocks: []},
      createBlockId: ids(),
    });
    expect(built.blocks).toEqual([]);
    const projected = await projectSectionBlocks({
      contentDocumentId: randomUUID(),
      blocks: built.blocks,
    });
    expect(projected).toEqual(new Map());
  });

  it('creates a document state that has no blocks when the section is empty', async () => {
    const id = randomUUID();
    await createDocumentRecord(
      id,
      'default',
      `section-projection-empty/${id}`,
      'Empty section',
      createInitialState(),
    );
    try {
      const projected = await projectSectionBlocks({
        contentDocumentId: id,
        blocks: [],
      });
      expect(projected.size).toBe(0);
    } finally {
      await deleteDocumentRecord(id);
    }
  });
});
