import { describe, expect, it } from 'vitest';
import type {
  RequirementBlock,
  RequirementSection,
  RequirementsProjection,
} from '../api/types';
import { blockPolicies, sectionPolicies } from './policies';

function section(
  overrides: Partial<RequirementSection> = {},
): RequirementSection {
  return {
    key: 'finance',
    label: { en: 'Finance' },
    instructions: { en: 'Budget, assumptions, and financial risks.' },
    ordinal: 0,
    status: 'in_review',
    capabilities: { read: true, comment: true, write: true, review: false },
    canUnlock: true,
    requiredTotal: 3,
    requiredMet: 2,
    ...overrides,
  };
}

function block(overrides: Partial<RequirementBlock> = {}): RequirementBlock {
  return {
    blockId: 'block-1',
    key: 'parties',
    label: { en: 'Parties' },
    blockType: 'paragraph',
    required: true,
    present: true,
    status: 'draft',
    instructions: { en: 'Name both parties.' },
    digest: 'a'.repeat(64),
    stale: false,
    tracked: true,
    submissionMet: false,
    latestSignoff: null,
    allowedActions: ['open'],
    sectionKey: 'finance',
    readonly: false,
    locked: false,
    canUnlock: false,
    lastLockEvent: null,
    changedSinceAcceptance: false,
    ...overrides,
  };
}

function projection(
  overrides: Partial<RequirementsProjection> = {},
): RequirementsProjection {
  return {
    status: 'draft',
    manifestDigest: 'b'.repeat(64),
    template: null,
    summary: {
      requiredTotal: 0,
      requiredMet: 0,
      requiredApproved: 0,
      blockingComments: 0,
      submissionMet: true,
    },
    blocks: [],
    checks: [],
    comments: [],
    sections: [],
    workflow: null,
    digestVersion: 1,
    reasons: [],
    latestSignoff: null,
    latestStatusEvent: null,
    allowedActions: [],
    canManageBlockingComments: false,
    ...overrides,
  };
}

describe('sectionPolicies', () => {
  it('returns undefined for a missing or empty projection', () => {
    expect(sectionPolicies(null)).toBeUndefined();
    expect(
      sectionPolicies(projection({ sections: [], blocks: [] })),
    ).toBeUndefined();
  });

  it('maps each section to the editor policy its key addresses', () => {
    const policies = sectionPolicies(
      projection({
        sections: [
          section({
            key: 'finance',
            label: { en: 'Finance', ar: 'المالية' },
            instructions: { en: 'Budget, assumptions, and financial risks.' },
            capabilities: {
              read: true,
              comment: true,
              write: true,
              review: false,
            },
            canUnlock: true,
            requiredTotal: 3,
            requiredMet: 2,
          }),
        ],
      }),
    );

    expect(policies).toEqual({
      finance: {
        capabilities: {
          read: true,
          comment: true,
          write: true,
          review: false,
        },
        canUnlock: true,
        instructions: 'Budget, assumptions, and financial risks.',
        key: 'finance',
        label: 'Finance',
        requiredMet: 2,
        requiredTotal: 3,
      },
    });
  });

  it('falls back to the section key and null instructions when text is missing', () => {
    const policies = sectionPolicies(
      projection({
        sections: [
          section({ key: 'legal', label: { en: '  ' }, instructions: null }),
        ],
      }),
    );

    expect(policies?.legal).toMatchObject({
      key: 'legal',
      label: 'legal',
      instructions: null,
    });
  });
});

describe('blockPolicies', () => {
  it('returns undefined for a missing or empty projection', () => {
    expect(blockPolicies(null)).toBeUndefined();
    expect(
      blockPolicies(projection({ sections: [], blocks: [] })),
    ).toBeUndefined();
  });

  it('maps each block to the editor policy its block id addresses', () => {
    const policies = blockPolicies(
      projection({
        blocks: [
          block({
            blockId: 'block-1',
            label: { en: 'Parties', ar: 'الأطراف' },
            instructions: { en: 'Name both parties.' },
            locked: true,
          }),
        ],
      }),
    );

    expect(policies).toEqual({
      'block-1': {
        blockId: 'block-1',
        instructions: 'Name both parties.',
        label: 'Parties',
        locked: true,
      },
    });
  });

  it('keeps a block whose label is blank under its block id', () => {
    const policies = blockPolicies(
      projection({
        blocks: [
          block({
            blockId: 'block-blank',
            label: { en: '   ' },
            instructions: { en: '   ' },
          }),
        ],
      }),
    );

    expect(policies).toEqual({
      'block-blank': {
        blockId: 'block-blank',
        instructions: null,
        label: 'Untitled block',
        locked: false,
      },
    });
  });
});
