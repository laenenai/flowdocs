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

  it('uses the documented aggregate resource defaults', () => {
    const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
    expect(limits.importConcurrency).toBe(1);
    expect(limits.exportConcurrency).toBe(2);
    expect(limits.maxTotalNodes).toBe(500_000);
    expect(limits.maxWarnings).toBe(1_000);
    expect(limits.maxTotalPixels).toBe(80_000_000);
    expect(limits.maxDecryptedBytes).toBe(536_870_912);
    expect(limits.maxRequestDurationMs).toBe(120_000);
  });

  it('reads aggregate resource env overrides', () => {
    const limits = readFlowdocLimits({
      FLOWDOC_IMPORT_CONCURRENCY: '3',
      FLOWDOC_EXPORT_CONCURRENCY: '4',
      FLOWDOC_MAX_TOTAL_NODES: '750000',
      FLOWDOC_MAX_WARNINGS: '2500',
      FLOWDOC_MAX_TOTAL_PIXELS: '90000000',
      FLOWDOC_MAX_DECRYPTED_BYTES: '600000000',
      FLOWDOC_MAX_REQUEST_MS: '30000',
    } as NodeJS.ProcessEnv);

    expect(limits.importConcurrency).toBe(3);
    expect(limits.exportConcurrency).toBe(4);
    expect(limits.maxTotalNodes).toBe(750_000);
    expect(limits.maxWarnings).toBe(2_500);
    expect(limits.maxTotalPixels).toBe(90_000_000);
    expect(limits.maxDecryptedBytes).toBe(600_000_000);
    expect(limits.maxRequestDurationMs).toBe(30_000);
  });

  it.each([
    ['FLOWDOC_IMPORT_CONCURRENCY', '5'],
    ['FLOWDOC_EXPORT_CONCURRENCY', '9'],
    ['FLOWDOC_MAX_TOTAL_NODES', '2000001'],
    ['FLOWDOC_MAX_WARNINGS', '10001'],
    ['FLOWDOC_MAX_TOTAL_PIXELS', '200000001'],
    ['FLOWDOC_MAX_DECRYPTED_BYTES', '1073741825'],
    ['FLOWDOC_MAX_REQUEST_MS', '600001'],
  ])('rejects %s above its hard cap', (name, value) => {
    expect(() =>
      readFlowdocLimits({[name]: value} as NodeJS.ProcessEnv),
    ).toThrow(new RegExp(name));
  });
});
