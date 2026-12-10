import {describe, expect, it, vi} from 'vitest';

const query = vi.hoisted(() => vi.fn());

vi.mock('../db-pool.js', () => ({pool: {query}}));

import {loadCanonicalAssetHashes} from './assets.js';

describe('loadCanonicalAssetHashes', () => {
  it('returns live hashes for the document only', async () => {
    query.mockResolvedValueOnce({
      rows: [
        {id: 'asset-1', sha256: 'a'.repeat(64)},
        {id: 'asset-2', sha256: 'b'.repeat(64)},
      ],
    });
    const hashes = await loadCanonicalAssetHashes('doc-1');
    expect(hashes).toEqual(
      new Map([
        ['asset-1', 'a'.repeat(64)],
        ['asset-2', 'b'.repeat(64)],
      ]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('deleted_at IS NULL'),
      ['doc-1'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('document_id = $1'),
      ['doc-1'],
    );
  });
});
