import {describe, expect, it} from 'vitest';

import {
  blocksFromYState,
  createYStateFromMarkdown,
  markdownFromYState,
} from './markdown.js';

const SAMPLE = [
  '# Hello',
  '',
  'This is **bold** and *italic*.',
  '',
  '- one',
  '- two',
  '',
  '| A | B |',
  '| --- | --- |',
  '| 1 | 2 |',
].join('\n');

describe('markdown conversion', () => {
  it('round-trips commonmark and GFM tables', () => {
    const state = createYStateFromMarkdown(SAMPLE);
    const markdown = markdownFromYState(state);

    expect(markdown).toContain('# Hello');
    expect(markdown).toContain('**bold**');
    expect(markdown).toContain('- one');
    expect(markdown).toContain('| A');
  });

  it('gives every top-level block a stable id', () => {
    const blocks = blocksFromYState(createYStateFromMarkdown(SAMPLE));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length);
    expect(blocks.map((block) => block.type)).toEqual(
      expect.arrayContaining(['heading', 'paragraph', 'list', 'table']),
    );
  });
});
