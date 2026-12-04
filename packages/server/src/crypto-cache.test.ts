import {describe, expect, it} from 'vitest';

import {createDekCache} from './crypto-cache.js';
import {decryptWithKey, encryptWithKey} from './crypto.js';

function wrapped(value = 'wrapped-1') {
  return {keyVersion: 1, provider: 'local', wrapped: value};
}

function key(value: number): Buffer {
  return Buffer.alloc(32, value);
}

function isZero(buffer: Buffer): boolean {
  return buffer.every((byte) => byte === 0);
}

function roundTrip(dek: Buffer, label: string): void {
  const context = Buffer.from(`cache-regression:${label}`, 'utf8');
  const plaintext = Buffer.from(`plaintext:${label}`, 'utf8');
  const blob = encryptWithKey(dek, plaintext, context);
  expect(decryptWithKey(dek, blob, context)).toEqual(plaintext);
}

describe('DEK cache', () => {
  it('hands out a caller-owned copy without retaining it', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const dek = key(1);

    cache.set('doc', wrapped(), dek);
    const retrieved = cache.get('doc', wrapped());

    expect(retrieved).not.toBe(dek);
    expect(retrieved?.equals(key(1))).toBe(true);
    expect(cache.inspectForTests('doc')).not.toBe(retrieved);
    expect(cache.size).toBe(1);
  });

  it('zeroes only its private copy on expiry', () => {
    let now = 1000;
    const cache = createDekCache({
      maxEntries: 2,
      now: () => now,
      sweepIntervalMs: 0,
      ttlMs: 100,
    });
    const dek = key(2);
    cache.set('doc', wrapped(), dek);
    const held = cache.get('doc', wrapped());
    const internal = cache.inspectForTests('doc');

    now = 1100;
    expect(cache.get('doc', wrapped())).toBeNull();
    expect(internal !== null && isZero(internal)).toBe(true);
    expect(held?.equals(key(2))).toBe(true);
    roundTrip(held as Buffer, 'expiry');
  });

  it('zeroes only its private copy on clear', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const dek = key(3);
    cache.set('doc', wrapped(), dek);
    const held = cache.get('doc', wrapped());
    const internal = cache.inspectForTests('doc');

    cache.clear();
    expect(internal !== null && isZero(internal)).toBe(true);
    expect(held?.equals(key(3))).toBe(true);
    roundTrip(held as Buffer, 'clear');
    expect(cache.size).toBe(0);
  });

  it('zeroes a single cleared entry without touching caller buffers', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const dek = key(4);
    cache.set('doc', wrapped(), dek);
    const held = cache.get('doc', wrapped());
    const internal = cache.inspectForTests('doc');

    cache.clear('doc');
    expect(internal !== null && isZero(internal)).toBe(true);
    expect(held?.equals(key(4))).toBe(true);
  });

  it('zeroes only the evicted private copy', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const first = key(5);
    const second = key(6);
    const third = key(7);
    cache.set('first', wrapped('w1'), first);
    const heldFirst = cache.get('first', wrapped('w1'));
    const internalFirst = cache.inspectForTests('first');

    cache.set('second', wrapped('w2'), second);
    const internalSecond = cache.inspectForTests('second');
    cache.set('third', wrapped('w3'), third);

    expect(cache.size).toBe(2);
    expect(internalFirst !== null && isZero(internalFirst)).toBe(true);
    expect(heldFirst?.equals(key(5))).toBe(true);
    roundTrip(heldFirst as Buffer, 'eviction');
    expect(internalSecond !== null && !isZero(internalSecond)).toBe(true);
    expect(cache.get('second', wrapped('w2'))?.equals(key(6))).toBe(true);
    expect(cache.get('third', wrapped('w3'))?.equals(key(7))).toBe(true);
  });

  it('invalidates and zeroes only its private copy on wrap mismatch', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const dek = key(8);
    cache.set('doc', wrapped('old'), dek);
    const held = cache.get('doc', wrapped('old'));
    const internal = cache.inspectForTests('doc');

    expect(cache.get('doc', wrapped('new'))).toBeNull();
    expect(internal !== null && isZero(internal)).toBe(true);
    expect(held?.equals(key(8))).toBe(true);
    roundTrip(held as Buffer, 'mismatch');
    expect(cache.size).toBe(0);
  });

  it('sweeps expired entries and zeroes only private copies', () => {
    let now = 1000;
    const cache = createDekCache({
      maxEntries: 2,
      now: () => now,
      sweepIntervalMs: 10,
      ttlMs: 100,
    });
    const dek = key(9);
    cache.set('doc', wrapped(), dek);
    const held = cache.get('doc', wrapped());
    const internal = cache.inspectForTests('doc');

    now = 1200;
    cache.sweep();
    expect(internal !== null && isZero(internal)).toBe(true);
    expect(held?.equals(key(9))).toBe(true);
    roundTrip(held as Buffer, 'sweep');
    expect(cache.size).toBe(0);
    cache.stop();
  });

  it('keeps two concurrent holders usable after one clears the cache', () => {
    const cache = createDekCache({
      maxEntries: 2,
      sweepIntervalMs: 0,
      ttlMs: 1000,
    });
    const dek = key(10);
    cache.set('doc', wrapped(), dek);
    const holderA = cache.get('doc', wrapped());
    const holderB = cache.get('doc', wrapped());

    cache.clear('doc');

    expect(holderA?.equals(key(10))).toBe(true);
    expect(holderB?.equals(key(10))).toBe(true);
    roundTrip(holderA as Buffer, 'holder-a');
    roundTrip(holderB as Buffer, 'holder-b');
  });
});
