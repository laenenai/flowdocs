import {describe, expect, it} from 'vitest';

import {
  SCHEMA_ASSIST_MAX_BYTES,
  externalValueChange,
  shouldOfferSchemaAssist,
} from './editor-utils.js';

describe('shouldOfferSchemaAssist', () => {
  it('offers assistance for empty and small sources', () => {
    expect(shouldOfferSchemaAssist('')).toBe(true);
    expect(shouldOfferSchemaAssist('schema: 1\n')).toBe(true);
  });

  it('uses UTF-8 bytes, not code units', () => {
    const atLimit = 'é'.repeat(SCHEMA_ASSIST_MAX_BYTES / 2);
    expect(atLimit.length).toBe(SCHEMA_ASSIST_MAX_BYTES / 2);
    expect(shouldOfferSchemaAssist(atLimit)).toBe(true);
    expect(shouldOfferSchemaAssist(`${atLimit}x`)).toBe(false);
  });

  it('turns assistance off above the cutoff', () => {
    expect(shouldOfferSchemaAssist('x'.repeat(SCHEMA_ASSIST_MAX_BYTES + 1))).toBe(false);
  });
});

describe('externalValueChange', () => {
  it('returns null when the document already matches', () => {
    expect(externalValueChange('same', 'same')).toBeNull();
  });

  it('replaces the whole document and anchors the cursor at the start', () => {
    expect(externalValueChange('old', 'new')).toEqual({
      changes: {from: 0, to: 3, insert: 'new'},
      selection: {anchor: 0},
    });
  });
});
