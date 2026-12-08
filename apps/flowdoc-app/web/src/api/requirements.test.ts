import { describe, expect, it } from 'vitest';
import { ApiError } from './client';
import {
  approvalProgress,
  blockStatusLabel,
  canUnlock,
  checkStatusLabel,
  describeRequirementsError,
  describeReviewError,
  hasAction,
  lockLabel,
  policyReasonLabel,
  primaryAction,
  reasonRequired,
  requirementBlockInstructions,
  requirementBlockLabel,
  requirementStatusHint,
  requirementStatusLabel,
  reviewTimestampLabel,
  sectionBlockGroups,
  sectionStatusLabel,
  submissionProgress,
  visibleDocumentActions,
} from './requirements';
import type { RequirementBlock, RequirementsProjection } from './types';

const PROJECTION: RequirementsProjection = {
  status: 'submitted',
  manifestDigest: 'a'.repeat(64),
  template: {
    id: 'legal-nda',
    version: '2026.1',
    label: { en: 'Mutual NDA' },
  },
  summary: {
    requiredTotal: 2,
    requiredMet: 2,
    requiredApproved: 1,
    blockingComments: 1,
    submissionMet: true,
  },
  blocks: [
    {
      blockId: 'block-1',
      key: 'parties',
      label: { en: 'Parties', ar: 'الأطراف' },
      blockType: 'paragraph',
      required: true,
      present: true,
      status: 'approved',
      instructions: { en: 'Name both parties.' },
      digest: 'b'.repeat(64),
      stale: false,
      tracked: true,
      submissionMet: true,
      latestSignoff: {
        blockId: 'block-1',
        decision: 'approved',
        reason: null,
        reviewerName: 'Rae',
        createdAt: '2026-12-06T10:00:00.000Z',
      },
      allowedActions: ['open', 'approve', 'request_changes'],
      sectionKey: 'finance',
      readonly: false,
      locked: false,
      canUnlock: false,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
    {
      blockId: 'block-2',
      key: 'governing-law',
      label: { en: 'Governing law' },
      blockType: 'paragraph',
      required: true,
      present: true,
      status: 'stale',
      instructions: null,
      digest: 'c'.repeat(64),
      stale: true,
      tracked: true,
      submissionMet: true,
      latestSignoff: null,
      allowedActions: ['open', 'approve', 'request_changes'],
      sectionKey: 'legal',
      readonly: false,
      locked: false,
      canUnlock: false,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
  ],
  checks: [
    {
      id: 'check-1',
      kind: 'block_filled',
      blockId: 'block-1',
      status: 'pass',
      message: 'Parties is filled.',
      severity: 'blocking',
    },
  ],
  comments: [
    {
      threadId: 'thread-1',
      blockId: 'block-1',
      blocking: true,
      resolved: false,
      quote: 'Name both parties.',
      canManageBlocking: true,
    },
  ],
  sections: [
    {
      key: 'finance',
      label: { en: 'Finance' },
      instructions: { en: 'Budget, assumptions, and financial risks.' },
      ordinal: 1,
      status: 'in_review',
      capabilities: { read: true, comment: true, write: true, review: false },
      canUnlock: true,
      requiredTotal: 1,
      requiredMet: 1,
    },
    {
      key: 'legal',
      label: { en: 'Legal' },
      instructions: null,
      ordinal: 2,
      status: 'draft',
      capabilities: { read: true, comment: true, write: false, review: false },
      canUnlock: false,
      requiredTotal: 1,
      requiredMet: 0,
    },
  ],
  workflow: { id: 'flowdoc/single-review', version: 1, state: 'submitted' },
  digestVersion: 2,
  reasons: [
    {
      code: 'AuthorSelfReview',
      message: 'Authors cannot review their own document.',
      target: 'document',
      remediation: 'Ask another reviewer.',
    },
  ],
  latestSignoff: {
    blockId: 'block-1',
    decision: 'approved',
    reason: null,
    reviewerName: 'Rae',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  latestStatusEvent: {
    event: 'accept',
    reason: 'Looks good.',
    actorName: 'Rae',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  allowedActions: ['accept', 'return', 'mark_blocking'],
  canManageBlockingComments: true,
};

const LOCKED_BLOCK: RequirementBlock = {
  ...PROJECTION.blocks[1]!,
  blockId: 'block-3',
  key: 'standard_clause',
  label: { en: 'Standard clause' },
  sectionKey: 'finance',
  readonly: true,
  locked: true,
  canUnlock: false,
  status: 'draft',
  stale: false,
  latestSignoff: null,
  allowedActions: ['open'],
};

const SECTIONED_PROJECTION: RequirementsProjection = {
  ...PROJECTION,
  blocks: [
    {
      ...PROJECTION.blocks[0]!,
      sectionKey: 'finance',
    },
    LOCKED_BLOCK,
    {
      ...PROJECTION.blocks[1]!,
      sectionKey: 'legal',
    },
  ],
};

describe('requirement presentation helpers', () => {
  it('labels every document status', () => {
    expect(requirementStatusLabel('draft')).toBe('Draft');
    expect(requirementStatusLabel('ready')).toBe('Ready to submit');
    expect(requirementStatusLabel('submitted')).toBe('Submitted for review');
    expect(requirementStatusLabel('accepted')).toBe('Accepted');
    expect(requirementStatusLabel('returned')).toBe('Returned for changes');
    expect(requirementStatusLabel('reopened')).toBe('Reopened');
    expect(requirementStatusHint('submitted')).toContain('reviewer');
  });

  it('says a stale block changed since it was approved', () => {
    expect(blockStatusLabel('approved')).toBe('Approved');
    expect(blockStatusLabel('changes_requested')).toBe('Changes requested');
    expect(blockStatusLabel('stale')).toBe('Changed since it was approved');
  });

  it('labels every check status', () => {
    expect(checkStatusLabel('pass')).toBe('Passed');
    expect(checkStatusLabel('fail')).toBe('Failed');
    expect(checkStatusLabel('skipped')).toBe('Not applicable');
    expect(checkStatusLabel('pending')).toBe('Pending');
    expect(checkStatusLabel('unknown')).toBe('Unknown');
  });

  it('computes submission and approval progress', () => {
    expect(
      submissionProgress({
        requiredMet: 2,
        requiredTotal: 4,
        submissionMet: false,
      }),
    ).toEqual({
      met: 2,
      total: 4,
      percent: 50,
      complete: false,
      label: '2 of 4 required blocks complete',
    });
    expect(
      submissionProgress({
        requiredMet: 0,
        requiredTotal: 0,
        submissionMet: true,
      }),
    ).toEqual({
      met: 0,
      total: 0,
      percent: 100,
      complete: true,
      label: 'No required blocks',
    });
    expect(approvalProgress({ requiredApproved: 1, requiredTotal: 4 })).toEqual({
      met: 1,
      total: 4,
      percent: 25,
      complete: false,
      label: '1 of 4 required blocks approved',
    });
  });

  it('exposes only the lifecycle actions the server offered', () => {
    expect(visibleDocumentActions(['mark_blocking', 'return', 'accept'])).toEqual(
      ['accept', 'return'],
    );
    expect(hasAction(PROJECTION.allowedActions, 'accept')).toBe(true);
    expect(hasAction(PROJECTION.allowedActions, 'submit')).toBe(false);
    expect(primaryAction(['mark_blocking', 'return', 'accept'])).toBe('accept');
    expect(primaryAction(['return'])).toBe('return');
    expect(primaryAction(['mark_blocking'])).toBeNull();
  });

  it('groups blocks under their sections and surfaces lock state', () => {
    const groups = sectionBlockGroups(SECTIONED_PROJECTION, 'en');

    expect(groups.map((group) => group.key)).toEqual(['finance', 'legal']);
    expect(groups[0]!.statusLabel).toBe('In review');
    expect(groups[0]!.instructions).toBe(
      'Budget, assumptions, and financial risks.',
    );
    expect(
      groups[0]!.blocks.find((block) => block.key === 'standard_clause'),
    ).toMatchObject({ locked: true, canUnlock: false });
    expect(groups[1]!.statusLabel).toBe('Draft');
  });

  it('keeps ungrouped blocks visible for flat or unknown sections', () => {
    const groups = sectionBlockGroups(
      { sections: [], blocks: PROJECTION.blocks },
      'en',
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: '', blocks: PROJECTION.blocks });
  });

  it('requires a reason for review denials but not for unlock', () => {
    expect(reasonRequired('return')).toBe(true);
    expect(reasonRequired('reopen')).toBe(true);
    expect(reasonRequired('request_changes')).toBe(true);
    expect(reasonRequired('unlock')).toBe(false);
  });

  it('labels section statuses', () => {
    expect(sectionStatusLabel('draft')).toBe('Draft');
    expect(sectionStatusLabel('in_review')).toBe('In review');
    expect(sectionStatusLabel('approved')).toBe('Approved');
    expect(sectionStatusLabel('changes_requested')).toBe('Changes requested');
  });

  it('labels lock state only for protected blocks', () => {
    expect(lockLabel({ readonly: true, locked: true })).toBe('Locked');
    expect(lockLabel({ readonly: true, locked: false })).toBe('Unlocked');
    expect(lockLabel({ readonly: false, locked: false })).toBeNull();
    expect(canUnlock({ readonly: true, canUnlock: true })).toBe(true);
    expect(canUnlock({ readonly: true, canUnlock: false })).toBe(false);
    expect(canUnlock({ readonly: false, canUnlock: true })).toBe(false);
  });

  it('labels ungrouped blocks outside sections instead of dropping them', () => {
    const groups = sectionBlockGroups(
      {
        sections: [
          {
            key: 'finance',
            label: { en: 'Finance' },
            instructions: null,
            ordinal: 0,
            status: 'draft',
            capabilities: {
              read: true,
              comment: true,
              write: false,
              review: false,
            },
            canUnlock: false,
            requiredTotal: 0,
            requiredMet: 0,
          },
        ],
        blocks: PROJECTION.blocks,
      },
      'en',
    );

    const outside = groups.find((group) => group.label === 'Outside sections');
    expect(outside).toBeDefined();
    expect(outside!.blocks).toEqual(
      expect.arrayContaining(
        PROJECTION.blocks.filter(
          (block) =>
            block.sectionKey !== 'finance' && block.sectionKey !== null,
        ),
      ),
    );
  });

  it('adds the remediation to a policy denial in place', () => {
    expect(
      policyReasonLabel({
        code: 'SectionReviewDenied',
        message: 'Only Finance reviewers can approve this block.',
        target: 'block',
        remediation: 'Ask a Finance reviewer or an owner.',
      }),
    ).toBe(
      'Only Finance reviewers can approve this block. — Ask a Finance reviewer or an owner.',
    );
    expect(
      policyReasonLabel({
        code: 'Denied',
        message: 'Action denied.',
        target: 'document',
      }),
    ).toBe('Action denied.');
  });

  it('formats reviewer timestamps for the panel', () => {
    expect(reviewTimestampLabel('2026-12-06T10:05:00.000Z')).toBe(
      '2026-12-06 10:05 UTC',
    );
    expect(reviewTimestampLabel('not-a-date')).toBe('');
  });

  it('localizes block labels and instructions with fallbacks', () => {
    expect(requirementBlockLabel(PROJECTION.blocks[0]!, 'ar')).toBe('الأطراف');
    expect(
      requirementBlockInstructions(PROJECTION.blocks[0]!, 'ar'),
    ).toBe('Name both parties.');
    expect(
      requirementBlockLabel({ label: { en: '  ' } }, 'en'),
    ).toBe('Untitled block');
    expect(
      requirementBlockInstructions({ instructions: null }, 'en'),
    ).toBeNull();
  });
});

describe('describeRequirementsError', () => {
  it('explains access, missing documents, and unreachable servers', () => {
    expect(describeRequirementsError(new ApiError(403, undefined))).toContain(
      'access',
    );
    expect(describeRequirementsError(new ApiError(404, undefined))).toContain(
      'no longer exists',
    );
    expect(describeRequirementsError(new ApiError(0, undefined))).toContain(
      'could not be reached',
    );
    expect(describeRequirementsError(new Error('boom'))).toBe('boom');
  });
});

describe('describeReviewError', () => {
  it('does not show stale guidance for a non-digest 409', () => {
    const message = describeReviewError(
      new ApiError(409, undefined, 'Submission requirements are not met'),
    );

    expect(message).toContain('Submission requirements are not met');
    expect(message).toContain('refresh the checklist');
    expect(message).not.toContain('This changed since it was approved');
  });

  it('explains a lock denial in section-edit terms', () => {
    const message = describeReviewError(
      new ApiError(403, undefined, 'Your role cannot unlock this block.'),
    );

    expect(message).toContain('Your role cannot unlock this block.');
    expect(message).toContain('edit permission on that section');
    expect(message).not.toContain('review permission');
  });

  it('keeps server messages readable across review statuses', () => {
    expect(
      describeReviewError(
        new ApiError(403, undefined, 'Insufficient permissions'),
      ),
    ).toContain('Insufficient permissions');
    expect(
      describeReviewError(
        new ApiError(409, undefined, 'Submission requirements are not met'),
      ),
    ).toContain('Submission requirements are not met');
    expect(
      describeReviewError(new ApiError(422, undefined, 'A reason is required')),
    ).toContain('A reason is required');
    expect(
      describeReviewError(new ApiError(404, undefined, 'Comment thread not found')),
    ).toContain('Comment thread not found');
    expect(describeReviewError(new Error('offline'))).toBe('offline');
    expect(describeReviewError('nope')).toBe('Something went wrong.');
  });
});
