import {describe, expect, it, vi} from 'vitest';

import {
  COLLABORATION_LIMITS,
  preflightCollaborationMutation,
  runWithCollaborationPreflight,
  type CollaborationMutationTarget,
} from './collaboration-limits.js';

function target(overrides: Partial<CollaborationMutationTarget> = {}): CollaborationMutationTarget {
  return {id: 'section-a', replacement: '', expectedUpdate: new Uint8Array(), ...overrides};
}

describe('client collaboration preflight', () => {
  it('computes normalized aggregate UTF-8 and actual expected update sizes across active targets', () => {
    const result = preflightCollaborationMutation([
      target({replacement: 'e\u0301'.repeat(32_000), expectedUpdate: new Uint8Array(128)}),
      target({id: 'section-b', replacement: 'x'.repeat(1_536), expectedUpdate: new Uint8Array(256)}),
      target({id: 'hidden', hidden: true, replacement: 'x'.repeat(100_000)}),
      target({id: 'disposed', disposed: true, expectedUpdate: new Uint8Array(300_000)}),
    ]);
    expect(result).toEqual({
      ok: true,
      aggregateBytes: 65_536,
      updates: [
        {id: 'section-a', bytes: 128},
        {id: 'section-b', bytes: 256},
      ],
    });
  });

  it('aborts aggregate over 64 KiB before staging, polling, or emission', () => {
    const work = vi.fn();
    const result = runWithCollaborationPreflight([
      target({replacement: 'a'.repeat(40_000)}),
      target({id: 'section-b', replacement: 'b'.repeat(25_537)}),
    ], work);
    expect(result).toMatchObject({ok: false, code: 'ReplacePayloadTooLarge'});
    expect(work).not.toHaveBeenCalled();
  });

  it('aborts an expected update over 256 KiB without touching later targets', () => {
    const work = vi.fn();
    const result = runWithCollaborationPreflight([
      target({expectedUpdate: new Uint8Array(10)}),
      target({id: 'oversize', expectedUpdate: new Uint8Array(262_145)}),
      target({id: 'later'}),
    ], work);
    expect(result).toMatchObject({ok: false, code: 'YjsUpdateTooLarge'});
    expect(work).not.toHaveBeenCalled();
  });

  it('allows exact boundaries and never treats a caller estimate as authority', () => {
    const work = vi.fn((_activeTargets: readonly CollaborationMutationTarget[]) => 'staged-polled-emitted');
    const result = runWithCollaborationPreflight([
      target({
        replacement: '😀'.repeat(16_384),
        expectedUpdate: new Uint8Array(COLLABORATION_LIMITS.yjsUpdateBytes),
        estimatedBytes: 1,
      }),
    ], work);
    expect(result).toMatchObject({ok: true, aggregateBytes: 65_536});
    expect(work).toHaveBeenCalledOnce();
    expect(work.mock.calls[0]![0].map((entry: CollaborationMutationTarget) => entry.id)).toEqual(['section-a']);
  });
});
