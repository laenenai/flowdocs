import {describe, expect, it} from 'vitest';

import {parseListQuery} from './buckets-db.js';

const scope = {prefix: 'contracts/'};

describe('parseListQuery', () => {
  it('defaults to the token prefix, maxKeys 100, and key order', () => {
    expect(parseListQuery({}, scope)).toEqual({
      maxKeys: 100,
      prefix: 'contracts/',
      sort: 'key',
    });
  });

  it('accepts a narrower prefix and a delimiter', () => {
    expect(
      parseListQuery(
        {delimiter: '/', 'max-keys': '25', prefix: 'contracts/2026'},
        scope,
      ),
    ).toEqual({
      delimiter: '/',
      maxKeys: 25,
      prefix: 'contracts/2026',
      sort: 'key',
    });
  });

  it('treats the whole bucket as the default for an empty scope prefix', () => {
    expect(parseListQuery({}, {prefix: ''}).prefix).toBe('');
  });

  it('rejects a broader or sibling prefix with 403 AccessDenied', () => {
    expect(() =>
      parseListQuery({prefix: 'contracts-secret/'}, scope),
    ).toThrow(expect.objectContaining({code: 'AccessDenied', status: 403}));
    expect(() => parseListQuery({prefix: 'other/'}, scope)).toThrow(
      expect.objectContaining({code: 'AccessDenied', status: 403}),
    );
  });

  it.each(['0', '1001', 'abc', '1.5'])(
    'rejects max-keys=%s',
    (maxKeys) => {
      expect(() =>
        parseListQuery({'max-keys': maxKeys}, scope),
      ).toThrow(expect.objectContaining({status: 400}));
    },
  );

  it('rejects an unsupported delimiter', () => {
    expect(() =>
      parseListQuery({delimiter: '-'}, scope),
    ).toThrow(expect.objectContaining({status: 400}));
  });

  it('accepts updated ordering and ignores the delimiter there', () => {
    expect(
      parseListQuery({delimiter: '/', sort: 'updated'}, scope),
    ).toEqual({
      maxKeys: 100,
      prefix: 'contracts/',
      sort: 'updated',
    });
  });

  it('rejects an unknown sort', () => {
    expect(() => parseListQuery({sort: 'title'}, scope)).toThrow(
      expect.objectContaining({status: 400}),
    );
  });

  it('passes a continuation token through as a string', () => {
    expect(
      parseListQuery({'continuation-token': 'abc'}, scope).continuationToken,
    ).toBe('abc');
  });
});
