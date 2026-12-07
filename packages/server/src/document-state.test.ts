import {describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import {
  compareStates,
  hashState,
  mergeStates,
  stateVectorOf,
} from './document-state.js';

function docWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function nextStateOf(state: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.getText('t').insert(doc.getText('t').length, text);
  return Y.encodeStateAsUpdate(doc);
}

describe('document state helpers', () => {
  it('detects incoming dominance and equal states', () => {
    const base = docWith('a');
    const next = nextStateOf(base, 'b');
    expect(compareStates(base, next)).toBe('incoming-dominates');
    expect(compareStates(next, base)).toBe('stored-dominates');
    expect(compareStates(base, base)).toBe('equal');
  });

  it('merges concurrent states so both texts survive', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    a.getText('t').insert(0, 'A');
    b.getText('t').insert(0, 'B');
    const merged = mergeStates(
      Y.encodeStateAsUpdate(a),
      Y.encodeStateAsUpdate(b),
    );
    const doc = new Y.Doc();
    Y.applyUpdate(doc, merged);
    expect(doc.getText('t').toString()).toContain('A');
    expect(doc.getText('t').toString()).toContain('B');
  });

  it('reports concurrent updates as concurrent', () => {
    const a = new Y.Doc();
    const b = new Y.Doc();
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    a.getText('t').insert(0, 'A');
    b.getText('t').insert(0, 'B');
    expect(
      compareStates(
        Y.encodeStateAsUpdate(a),
        Y.encodeStateAsUpdate(b),
      ),
    ).toBe('concurrent');
  });

  it('encodes the state vector of an update', () => {
    const state = docWith('abc');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    expect(stateVectorOf(state)).toEqual(Y.encodeStateVector(doc));
  });

  it('hashes the same state deterministically', () => {
    const state = docWith('same');
    expect(hashState(state)).toBe(hashState(state));
    expect(hashState(state)).toMatch(/^[a-f0-9]{64}$/);
  });
});
