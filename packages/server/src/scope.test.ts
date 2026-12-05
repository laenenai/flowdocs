import {describe, expect, it} from 'vitest';

import {
  addressOf,
  KeyAlreadyExistsError,
  NoSuchBucketError,
  NoSuchKeyError,
} from './types.js';
import {
  decodeContinuationToken,
  encodeContinuationToken,
  escapeLike,
  inScope,
  scopeContains,
  slugify,
  validateBucketName,
  validateKey,
  validateListPrefix,
  validateTokenPrefix,
} from './scope.js';

const ADDRESS = {
  bucket: 'acme',
  id: '11111111-1111-4111-8111-111111111111',
  key: 'contracts/msa',
};

describe('address helpers and error codes', () => {
  it('builds the display address', () => {
    expect(addressOf('acme', 'contracts/msa')).toBe('acme/contracts/msa');
  });

  it('carries stable error codes', () => {
    expect(new KeyAlreadyExistsError()).toMatchObject({
      code: 'KeyAlreadyExists',
      status: 409,
    });
    expect(new NoSuchBucketError()).toMatchObject({
      code: 'NoSuchBucket',
      status: 404,
    });
    expect(new NoSuchKeyError()).toMatchObject({
      code: 'NoSuchKey',
      status: 404,
    });
  });
});

describe('bucket names', () => {
  it.each(['default', 'acme', 'my-bucket', 'a1b'])(
    'accepts %s',
    (name) => {
      expect(validateBucketName(name)).toBe(name);
    },
  );

  it.each([
    ['too short', 'ab'],
    ['too long', `a${'b'.repeat(63)}`],
    ['uppercase', 'Acme'],
    ['dot', 'acme.co'],
    ['leading dash', '-acme'],
    ['trailing dash', 'acme-'],
    ['underscore', 'ac_me'],
    ['empty', ''],
  ])('rejects %s', (_label, name) => {
    expect(() => validateBucketName(name)).toThrow(
      expect.objectContaining({code: 'InvalidBucketName', status: 400}),
    );
  });
});

describe('keys', () => {
  it('normalizes to NFC', () => {
    expect(validateKey('cafe\u0301/msa')).toBe('caf\u00e9/msa');
  });

  it.each([
    ['leading slash', '/contracts/msa'],
    ['trailing slash', 'contracts/'],
    ['empty segment', 'contracts//msa'],
    ['dot segment', 'contracts/./msa'],
    ['dotdot segment', 'contracts/../msa'],
    ['empty', ''],
    ['control character', 'contracts/\u0000msa'],
  ])('rejects %s', (_label, key) => {
    expect(() => validateKey(key)).toThrow(
      expect.objectContaining({code: 'InvalidKey', status: 400}),
    );
  });

  it('rejects keys above 1024 UTF-8 bytes but accepts 1024', () => {
    expect(validateKey('a'.repeat(1024))).toHaveLength(1024);
    expect(() => validateKey('a'.repeat(1025))).toThrow(
      expect.objectContaining({code: 'InvalidKey'}),
    );
  });
});

describe('token prefixes', () => {
  it('accepts the whole bucket and folder boundaries', () => {
    expect(validateTokenPrefix('')).toBe('');
    expect(validateTokenPrefix('contracts/')).toBe('contracts/');
    expect(validateTokenPrefix('contracts/2026/')).toBe('contracts/2026/');
  });

  it.each(['contracts', '/contracts/', 'contracts//', 'contracts/./'])(
    'rejects %s',
    (prefix) => {
      expect(() => validateTokenPrefix(prefix)).toThrow(
        expect.objectContaining({code: 'InvalidKey'}),
      );
    },
  );
});

describe('list prefixes', () => {
  it('accepts arbitrary prefixes inside a folder', () => {
    expect(validateListPrefix('')).toBe('');
    expect(validateListPrefix('contracts')).toBe('contracts');
    expect(validateListPrefix('contracts/202')).toBe('contracts/202');
    expect(validateListPrefix('contracts/2026/')).toBe('contracts/2026/');
  });

  it('rejects malformed filters', () => {
    expect(() => validateListPrefix('/contracts')).toThrow(
      expect.objectContaining({code: 'InvalidKey'}),
    );
    expect(() => validateListPrefix('contracts//2026')).toThrow(
      expect.objectContaining({code: 'InvalidKey'}),
    );
  });
});

describe('containment', () => {
  it('treats the empty prefix as the whole bucket', () => {
    expect(scopeContains({bucket: 'acme', prefix: ''}, ADDRESS)).toBe(true);
    expect(scopeContains({bucket: 'other', prefix: ''}, ADDRESS)).toBe(false);
  });

  it('enforces a folder boundary', () => {
    expect(
      scopeContains(
        {bucket: 'acme', prefix: 'contracts/'},
        {bucket: 'acme', key: 'contracts/msa'},
      ),
    ).toBe(true);
    expect(
      scopeContains(
        {bucket: 'acme', prefix: 'contracts/'},
        {bucket: 'acme', key: 'contracts-secret/msa'},
      ),
    ).toBe(false);
  });

  it('narrows a document token to its document id', () => {
    expect(
      inScope(
        {
          bucket: 'acme',
          documentId: ADDRESS.id,
          prefix: 'contracts/',
        },
        ADDRESS,
      ),
    ).toBe(true);
    expect(
      inScope(
        {
          bucket: 'acme',
          documentId: '22222222-2222-4222-8222-222222222222',
          prefix: 'contracts/',
        },
        ADDRESS,
      ),
    ).toBe(false);
  });
});

describe('LIKE escaping', () => {
  it('escapes backslash, percent, and underscore', () => {
    expect(escapeLike('a\\b%c_d')).toBe('a\\\\b\\%c\\_d');
  });
});

describe('slugify', () => {
  it('builds a readable key segment', () => {
    expect(slugify('Master Services Agreement!')).toBe(
      'master-services-agreement',
    );
  });

  it('strips accents and trims separators', () => {
    expect(slugify('  Café — 2026  ')).toBe('cafe-2026');
  });

  it('falls back for punctuation-only titles', () => {
    expect(slugify('***')).toBe('document');
  });
});

describe('continuation tokens', () => {
  const binding = {
    bucket: 'acme',
    delimiter: '/' as const,
    prefix: 'contracts/',
    sort: 'key' as const,
  };
  const payload = {...binding, after: 'contracts/2026/z', v: 1 as const};

  it('round-trips a key continuation', () => {
    expect(decodeContinuationToken(encodeContinuationToken(payload), binding))
      .toEqual(payload);
  });

  it('rejects a token bound to another bucket', () => {
    expect(() =>
      decodeContinuationToken(encodeContinuationToken(payload), {
        ...binding,
        bucket: 'other',
      }),
    ).toThrow(expect.objectContaining({code: 'InvalidContinuationToken'}));
  });

  it('rejects a token bound to another prefix or delimiter', () => {
    expect(() =>
      decodeContinuationToken(encodeContinuationToken(payload), {
        ...binding,
        prefix: 'contracts/2026/',
      }),
    ).toThrow(expect.objectContaining({code: 'InvalidContinuationToken'}));
    expect(() =>
      decodeContinuationToken(encodeContinuationToken(payload), {
        ...binding,
        delimiter: '',
      }),
    ).toThrow(expect.objectContaining({code: 'InvalidContinuationToken'}));
  });

  it('rejects malformed tokens', () => {
    expect(() => decodeContinuationToken('not-base64-json', binding)).toThrow(
      expect.objectContaining({code: 'InvalidContinuationToken'}),
    );
  });

  it('round-trips an updated-sort continuation', () => {
    const updated = {
      after: {id: ADDRESS.id, updatedAt: '2026-12-05T00:00:00.000Z'},
      bucket: 'acme',
      delimiter: '' as const,
      prefix: '',
      sort: 'updated' as const,
      v: 1 as const,
    };
    expect(
      decodeContinuationToken(encodeContinuationToken(updated), {
        bucket: 'acme',
        delimiter: '',
        prefix: '',
        sort: 'updated',
      }),
    ).toEqual(updated);
  });
});
