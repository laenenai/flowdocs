import {describe, expect, it} from 'vitest';

import {
  collectKeyListing,
  collectUpdatedListing,
  type ListableDocument,
} from './bucket-listing.js';

const BUCKET = 'acme';

function doc(key: string, updatedAt = '2026-12-05T00:00:00.000Z'): ListableDocument {
  return {
    bucket: BUCKET,
    createdAt: '2026-12-01T00:00:00.000Z',
    id: `id-${key}`,
    key,
    title: key,
    updatedAt,
  };
}

function keyFetcher(rows: ListableDocument[]) {
  return async (after: string | undefined, limit: number) => {
    const start = after === undefined
      ? 0
      : rows.findIndex((row) => row.key > after);
    if (start === -1) {
      return [];
    }
    return rows.slice(start, start + limit);
  };
}

const includeAll = () => true;

describe('collectKeyListing', () => {
  it('returns lexicographic documents with one common prefix per folder', async () => {
    const rows = [
      doc('contracts/2025/a'),
      doc('contracts/2025/b'),
      doc('contracts/2026/c'),
      doc('contracts/msa'),
    ];

    const page = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 100,
      prefix: 'contracts/',
    });

    expect(page.documents.map((entry) => entry.key)).toEqual([
      'contracts/msa',
    ]);
    expect(page.commonPrefixes).toEqual([
      'contracts/2025/',
      'contracts/2026/',
    ]);
    expect(page.isTruncated).toBe(false);
  });

  it('counts a common prefix as one key toward maxKeys', async () => {
    const rows = [
      doc('contracts/2025/a'),
      doc('contracts/2025/b'),
      doc('contracts/msa'),
      doc('contracts/msb'),
    ];

    const page = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 2,
      prefix: 'contracts/',
    });

    expect(page.commonPrefixes).toEqual(['contracts/2025/']);
    expect(page.documents.map((entry) => entry.key)).toEqual([
      'contracts/msa',
    ]);
    expect(page.isTruncated).toBe(true);
    expect(page.lastScannedKey).toBe('contracts/msa');
  });

  it('does not re-emit or split a common prefix across pages', async () => {
    const rows = [
      doc('contracts/2025/a'),
      doc('contracts/2025/b'),
      doc('contracts/2026/c'),
      doc('contracts/msa'),
    ];

    const first = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 1,
      prefix: 'contracts/',
    });
    expect(first.commonPrefixes).toEqual(['contracts/2025/']);
    expect(first.lastScannedKey).toBe('contracts/2025/b');

    const second = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 1,
      prefix: 'contracts/',
      startAfter: first.lastScannedKey,
    });
    expect(second.commonPrefixes).toEqual(['contracts/2026/']);

    const third = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 1,
      prefix: 'contracts/',
      startAfter: second.lastScannedKey,
    });
    expect(third.documents.map((entry) => entry.key)).toEqual([
      'contracts/msa',
    ]);
    expect(third.commonPrefixes).toEqual([]);
  });

  it('does not duplicate a document that exactly fills a page', async () => {
    const rows = [doc('a'), doc('b'), doc('c')];
    const first = await collectKeyListing({
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 2,
      prefix: '',
    });
    expect(first.documents.map((entry) => entry.key)).toEqual(['a', 'b']);
    expect(first.isTruncated).toBe(true);
    expect(first.lastScannedKey).toBe('b');

    const second = await collectKeyListing({
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 2,
      prefix: '',
      startAfter: first.lastScannedKey,
    });
    expect(second.documents.map((entry) => entry.key)).toEqual(['c']);
    expect(second.isTruncated).toBe(false);
  });

  it('reports no truncation when the last item fills the page exactly', async () => {
    const page = await collectKeyListing({
      fetchRows: keyFetcher([doc('a'), doc('b')]),
      include: includeAll,
      maxKeys: 2,
      prefix: '',
    });
    expect(page.isTruncated).toBe(false);
  });

  it('hides reserved tree content without counting it or exposing common prefixes', async () => {
    const rows = [
      doc('.flowdoc-tree/tree-private/node-a'),
      doc('.flowdoc-tree/tree-private/nested/node-b'),
      doc('public'),
    ];
    const page = await collectKeyListing({
      delimiter: '/',
      fetchRows: keyFetcher(rows),
      include: includeAll,
      maxKeys: 10,
      prefix: '',
    });
    expect(page.documents.map((entry) => entry.key)).toEqual(['public']);
    expect(page.commonPrefixes).toEqual([]);
    expect(page.isTruncated).toBe(false);
  });

  it('skips out-of-scope rows without counting them', async () => {
    const rows = [
      doc('private/a'),
      doc('public/a'),
      doc('public/b'),
    ];
    const page = await collectKeyListing({
      fetchRows: keyFetcher(rows),
      include: (row) => row.key.startsWith('public/'),
      maxKeys: 10,
      prefix: '',
    });
    expect(page.documents.map((entry) => entry.key)).toEqual([
      'public/a',
      'public/b',
    ]);
    expect(page.isTruncated).toBe(false);
  });
});

describe('collectUpdatedListing', () => {
  it('hides reserved tree content from recent-document listings', async () => {
    const page = await collectUpdatedListing({
      fetchRows: updatedForTest([
        doc('.flowdoc-tree/tree-private/node-a', '2026-12-05T03:00:00.000Z'),
        doc('public/a', '2026-12-05T02:00:00.000Z'),
      ]),
      include: includeAll,
      maxKeys: 10,
      prefix: '',
    });
    expect(page.documents.map((entry) => entry.key)).toEqual(['public/a']);
    expect(page.lastUpdated).toEqual({id: 'id-public/a', updatedAt: '2026-12-05T02:00:00.000Z'});
  });

  function updatedForTest(rows: ListableDocument[]) {
    return async (after: {updatedAt: string; id: string} | undefined, limit: number) => {
      const start = after === undefined ? 0 : rows.findIndex(
        (row) => row.updatedAt < after.updatedAt ||
          (row.updatedAt === after.updatedAt && row.id < after.id),
      );
      return start === -1 ? [] : rows.slice(start, start + limit);
    };
  }
  const updatedFetcher = (rows: ListableDocument[]) =>
    async (
      after: {updatedAt: string; id: string} | undefined,
      limit: number,
    ) => {
      const start = after === undefined
        ? 0
        : rows.findIndex(
            (row) =>
              row.updatedAt < after.updatedAt ||
              (row.updatedAt === after.updatedAt && row.id < after.id),
          );
      if (start === -1) {
        return [];
      }
      return rows.slice(start, start + limit);
    };

  it('paginates on the updated tuple and omits common prefixes', async () => {
    const rows = [
      doc('b', '2026-12-05T03:00:00.000Z'),
      doc('a', '2026-12-05T02:00:00.000Z'),
      doc('c', '2026-12-05T01:00:00.000Z'),
    ];

    const first = await collectUpdatedListing({
      delimiter: '/',
      fetchRows: updatedFetcher(rows),
      include: includeAll,
      maxKeys: 2,
      prefix: '',
    });
    expect(first.documents.map((entry) => entry.key)).toEqual(['b', 'a']);
    expect(first.commonPrefixes).toEqual([]);
    expect(first.isTruncated).toBe(true);
    expect(first.lastUpdated).toEqual({
      id: 'id-a',
      updatedAt: '2026-12-05T02:00:00.000Z',
    });

    const second = await collectUpdatedListing({
      delimiter: '/',
      fetchRows: updatedFetcher(rows),
      include: includeAll,
      maxKeys: 2,
      prefix: '',
      startAfter: first.lastUpdated,
    });
    expect(second.documents.map((entry) => entry.key)).toEqual(['c']);
    expect(second.isTruncated).toBe(false);
  });
});
