import { describe, expect, it } from 'vitest';
import { resolveDebug } from './debug';

type TestStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function memoryStorage(initial?: string): {
  storage: TestStorage;
  values: Map<string, string>;
} {
  const values = new Map<string, string>();
  if (initial !== undefined) {
    values.set('flowdoc:debug', initial);
  }
  return {
    values,
    storage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
  };
}

describe('resolveDebug', () => {
  it('enables debug for ?debug=1 and persists it', () => {
    const { storage, values } = memoryStorage();

    expect(resolveDebug('?debug=1', storage)).toBe(true);
    expect(values.get('flowdoc:debug')).toBe('1');
  });

  it('clears a stored flag for ?debug=0', () => {
    const { storage, values } = memoryStorage('1');

    expect(resolveDebug('?debug=0', storage)).toBe(false);
    expect(values.has('flowdoc:debug')).toBe(false);
  });

  it('enables debug from the stored flag without a query override', () => {
    const { storage } = memoryStorage('1');

    expect(resolveDebug('', storage)).toBe(true);
  });

  it('defaults to false without a query or stored flag', () => {
    const { storage } = memoryStorage();

    expect(resolveDebug('', storage)).toBe(false);
  });
});
