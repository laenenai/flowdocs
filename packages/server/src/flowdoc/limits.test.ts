import {describe, expect, it} from 'vitest';

import {readFlowdocLimits} from './limits.js';

describe('readFlowdocLimits', () => {
  it('uses the documented defaults', () => {
    const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
    expect(limits.maxBytes).toBe(104_857_600);
    expect(limits.maxEntries).toBe(600);
    expect(limits.maxTotalUncompressedBytes).toBe(262_144_000);
    expect(limits.maxAssets).toBe(200);
    expect(limits.maxHistoryVersions).toBe(200);
    expect(limits.maxCompressionRatio).toBe(200);
  });

  it('reads overrides and rejects values above the hard cap', () => {
    expect(
      readFlowdocLimits({FLOWDOC_MAX_BYTES: '2048'} as NodeJS.ProcessEnv)
        .maxBytes,
    ).toBe(2048);
    expect(() =>
      readFlowdocLimits({FLOWDOC_MAX_BYTES: '999999999'} as NodeJS.ProcessEnv),
    ).toThrow(/FLOWDOC_MAX_BYTES/);
  });
});
