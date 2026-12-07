import {describe, expect, it} from 'vitest';

import type {RequirementBlock} from './api.js';
import {formatRequirementBlock} from './server.js';

function block(overrides: Partial<RequirementBlock> = {}): RequirementBlock {
  return {
    blockId: 'block-1',
    key: 'standard_clause',
    label: {en: 'Standard clause'},
    blockType: 'paragraph',
    required: true,
    present: true,
    status: 'approved',
    instructions: null,
    digest: 'a'.repeat(64),
    stale: false,
    tracked: true,
    submissionMet: true,
    latestSignoff: null,
    allowedActions: ['open'],
    sectionKey: 'finance',
    readonly: true,
    locked: true,
    canUnlock: false,
    lastLockEvent: null,
    changedSinceAcceptance: false,
    ...overrides,
  };
}

describe('formatRequirementBlock', () => {
  it('shows readonly and lock state for a flat (schema-1) row', () => {
    const line = formatRequirementBlock(
      block({sectionKey: null, changedSinceAcceptance: false}),
      true,
    );

    expect(line).toContain('readonly=true');
    expect(line).toContain('locked=true');
  });

  it('shows a post-acceptance unlock with its actor and reason', () => {
    const line = formatRequirementBlock(
      block({
        locked: false,
        changedSinceAcceptance: true,
        lastLockEvent: {
          action: 'unlock',
          actorName: 'Amina Finance',
          reason: 'Finance signed off',
          at: '2026-12-07T08:00:00.000Z',
        },
      }),
      true,
    );

    expect(line).toContain('changedSinceAcceptance=true');
    expect(line).toContain('lastLock=unlock');
    expect(line).toContain('"Amina Finance"');
    expect(line).toContain('"Finance signed off"');
  });
});
