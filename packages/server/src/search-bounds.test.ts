import {describe, expect, it} from 'vitest';

import {boundedDocumentSearch, boundedSearchQuery} from './search.js';

type Block = {id: string; text: string};

function block(id: string, text: string): Block {
  return {id, text};
}

describe('server search budgets', () => {
  it('accepts exactly 512 normalized UTF-8 query bytes and rejects one more', () => {
    const exact = 'a'.repeat(512);
    expect(boundedSearchQuery(exact)).toBe(exact);
    expect(() => boundedSearchQuery('a'.repeat(513))).toThrow(
      expect.objectContaining({status: 413, code: 'SearchQueryTooLarge'}),
    );
  });

  it('normalizes the query before measuring the 512-byte budget', () => {
    // U+FB01 (ﬁ) normalizes to "fi" (two ASCII bytes) under NFKC.
    const exact = '\uFB01'.repeat(256);
    expect(boundedSearchQuery(exact)).toBe(exact);
    expect(() => boundedSearchQuery(`${exact}\uFB01`)).toThrow(
      expect.objectContaining({code: 'SearchQueryTooLarge'}),
    );
  });

  it('rejects an empty query before any scan', () => {
    expect(() => boundedSearchQuery('   ')).toThrow(
      expect.objectContaining({status: 400, code: 'SearchQueryInvalid'}),
    );
  });

  it('accepts a scan of exactly 2 MiB and rejects one byte more', async () => {
    const needle = 'needle';
    const exactBlocks = [
      block('match', needle),
      block('filler', 'x'.repeat(2 * 1024 * 1024 - needle.length)),
    ];
    await expect(boundedDocumentSearch(exactBlocks, needle)).resolves.toEqual([
      exactBlocks[0],
    ]);

    const overBlocks = [
      block('match', needle),
      block('filler', 'x'.repeat(2 * 1024 * 1024 - needle.length + 1)),
    ];
    await expect(boundedDocumentSearch(overBlocks, needle)).rejects.toMatchObject({
      status: 413,
      code: 'SearchScanTooLarge',
    });
  });

  it('keeps the 100-match response cap', async () => {
    const blocks = Array.from({length: 150}, (_value, index) =>
      block(`block-${index}`, 'needle'),
    );
    const matches = await boundedDocumentSearch(blocks, 'needle');
    expect(matches).toHaveLength(100);
    expect(matches[0]).toEqual(blocks[0]);
  });

  it('truncates a multi-match result at the 1 MiB result budget', async () => {
    const text = `needle${'x'.repeat(19_990)}`;
    const blocks = Array.from({length: 100}, (_value, index) =>
      block(`block-${index}`, text),
    );
    const matches = await boundedDocumentSearch(blocks, 'needle');
    expect(matches.length).toBeGreaterThan(0);
    expect(matches.length).toBeLessThan(blocks.length);
    expect(JSON.stringify({matches}).length).toBeLessThanOrEqual(1024 * 1024);
  });

  it('rejects when a single matching block alone exceeds the 1 MiB result budget', async () => {
    const blocks = [block('huge', `needle${'x'.repeat(1024 * 1024)}`)];
    await expect(boundedDocumentSearch(blocks, 'needle')).rejects.toMatchObject({
      status: 413,
      code: 'SearchResultTooLarge',
    });
  });

  it('aborts a slow repeated-character scan at the two-second deadline', async () => {
    // Model a scan whose per-step cost exceeds the work budget without making
    // the test itself slow; the deadline check is the production guard.
    let clock = 0;
    const now = () => {
      const value = clock;
      clock += 1_000;
      return value;
    };
    const blocks = Array.from({length: 8}, (_value, index) =>
      block(`block-${index}`, 'a'.repeat(64 * 1024)),
    );
    await expect(
      boundedDocumentSearch(blocks, 'needle', {now, budgetMs: 2_000}),
    ).rejects.toMatchObject({status: 503, code: 'SearchTimeout'});
  });

  it('stops scanning when the request is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      boundedDocumentSearch([block('match', 'needle')], 'needle', {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({status: 499, code: 'SearchCancelled'});
  });

  it('leaves ordinary case-insensitive search unchanged', async () => {
    const blocks = [
      block('first', 'Alpha NEEDLE in text'),
      block('second', 'alpha needle in text'),
      block('third', 'unrelated'),
    ];
    const matches = await boundedDocumentSearch(blocks, 'NeEdLe');
    expect(matches).toEqual([blocks[0], blocks[1]]);
  });
});
