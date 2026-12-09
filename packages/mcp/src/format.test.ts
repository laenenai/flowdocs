import {describe, expect, it} from 'vitest';

import type {TreeRequirements} from './api.js';
import {formatTreeRequirements} from './server.js';

function requirements(
  overrides: Partial<TreeRequirements> = {},
): TreeRequirements {
  return {
    documentId: 'tree-1',
    treeVersion: 3,
    state: 'in_review',
    template: {id: 'flowdoc/default-tree', version: '1.0.0', label: 'Default'},
    sections: [
      {
        nodeId: 'node-1',
        label: {en: 'Overview'},
        sectionTypeKey: 'overview',
        review: 'required',
        state: 'submitted',
        digest: 'a'.repeat(64),
        blocks: [
          {
            blockId: 'block-1',
            blockKey: 'summary',
            label: {en: 'Summary'},
            blockType: 'paragraph',
            required: true,
            present: true,
            readonly: false,
            locked: false,
            canUnlock: false,
            digest: 'b'.repeat(64),
            checks: [
              {
                id: 'summary_filled',
                kind: 'block_filled',
                blockId: 'block-1',
                status: 'pass',
                message: 'The summary is filled in.',
                severity: 'blocking',
                checkVersion: 1,
                evaluatedAt: '2026-12-09T00:00:00.000Z',
              },
            ],
          },
        ],
        checks: [
          {
            id: 'summary_filled',
            kind: 'block_filled',
            blockId: 'block-1',
            status: 'pass',
            message: 'The summary is filled in.',
            severity: 'blocking',
            checkVersion: 1,
            evaluatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
        latestSignoff: null,
        allowedActions: ['accept', 'return'],
        requiredMet: true,
        blockingChecksPass: true,
      },
    ],
    summary: {
      requiredTotal: 1,
      requiredAccepted: 0,
      blockingFailures: 0,
      submissionMet: true,
      acceptanceMet: false,
    },
    allowedActions: ['accept', 'return'],
    latestEvent: null,
    ...overrides,
  };
}

describe('formatTreeRequirements', () => {
  it('lists each section state, block count, and check status', () => {
    const line = formatTreeRequirements(requirements());
    expect(line).toContain('state: in_review');
    expect(line).toContain('node-1 (overview) state=submitted');
    expect(line).toContain('blocks=1');
    expect(line).toContain('check summary_filled pass (blocking)');
  });

  it('makes a failing blocking check visible', () => {
    const failed = requirements();
    const section = failed.sections[0]!;
    const check = {
      ...section.checks[0]!,
      status: 'fail' as const,
      message: 'Add a summary before submitting.',
    };
    section.checks = [check];
    section.blockingChecksPass = false;
    section.requiredMet = false;
    failed.summary.blockingFailures = 1;

    const line = formatTreeRequirements(failed);
    expect(line).toContain('blocking failures=1');
    expect(line).toContain('failing blocking checks:');
    expect(line).toContain(
      'summary_filled fail block=block-1: Add a summary before submitting.',
    );
  });

  it('renders an authorized empty projection', () => {
    const line = formatTreeRequirements(
      requirements({
        state: 'draft',
        sections: [],
        allowedActions: [],
        summary: {
          requiredTotal: 0,
          requiredAccepted: 0,
          blockingFailures: 0,
          submissionMet: false,
          acceptanceMet: false,
        },
      }),
    );
    expect(line).toContain('state: draft');
    expect(line).toContain('sections: (none)');
    expect(line).toContain('allowed actions: (none)');
  });
});
