// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TreeReviewPanel } from './TreeReviewPanel';
import {
  acceptTree,
  reopenTree,
  returnTree,
  returnTreeSection,
  setTreeBlockLock,
  submitTreeSection,
  acceptTreeSection,
  type TreeRequirements,
  type TreeReviewAction,
  type TreeSectionRequirement,
} from '../api/review';

vi.mock('../api/review', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/review')>();
  return {
    ...actual,
    submitTreeSection: vi.fn(),
    acceptTreeSection: vi.fn(),
    returnTreeSection: vi.fn(),
    reopenTreeSection: vi.fn(),
    setTreeBlockLock: vi.fn(),
    acceptTree: vi.fn(),
    returnTree: vi.fn(),
    reopenTree: vi.fn(),
  };
});

const submitTreeSectionMock = vi.mocked(submitTreeSection);
const acceptTreeSectionMock = vi.mocked(acceptTreeSection);
const returnTreeSectionMock = vi.mocked(returnTreeSection);
const setTreeBlockLockMock = vi.mocked(setTreeBlockLock);
const acceptTreeMock = vi.mocked(acceptTree);
const returnTreeMock = vi.mocked(returnTree);
const reopenTreeMock = vi.mocked(reopenTree);

const TREE_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const NODE_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const BLOCK_ID = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
const DIGEST = 'a'.repeat(64);

function section(overrides: Partial<TreeSectionRequirement> = {}): TreeSectionRequirement {
  return {
    nodeId: NODE_ID,
    label: { en: 'Overview' },
    sectionTypeKey: 'overview',
    review: 'required',
    state: 'submitted',
    digest: DIGEST,
    blocks: [
      {
        blockId: BLOCK_ID,
        blockKey: 'summary',
        label: { en: 'Summary' },
        blockType: 'paragraph',
        required: true,
        present: true,
        readonly: false,
        locked: false,
        canUnlock: false,
        digest: DIGEST,
        checks: [],
      },
    ],
    checks: [
      {
        id: 'summary-filled',
        kind: 'block_filled',
        blockId: BLOCK_ID,
        status: 'pass',
        message: 'The summary is filled in.',
        severity: 'blocking',
        checkVersion: 1,
        evaluatedAt: '2026-12-09T00:00:00Z',
      },
    ],
    latestSignoff: null,
    allowedActions: ['accept', 'return'],
    requiredMet: true,
    blockingChecksPass: true,
    ...overrides,
  };
}

function projection(
  sections: TreeSectionRequirement[],
  allowedActions: TreeReviewAction[] = ['accept', 'return'],
): TreeRequirements {
  return {
    documentId: TREE_ID,
    treeVersion: 4,
    state: 'in_review',
    template: { id: 'flowdoc/default-tree', version: '1.0.0', label: { en: 'Default tree' } },
    sections,
    summary: {
      requiredTotal: sections.filter((entry) => entry.review === 'required').length,
      requiredAccepted: sections.filter((entry) => entry.review === 'required' && entry.state === 'accepted').length,
      blockingFailures: sections.flatMap((entry) => entry.checks).filter((check) => check.severity === 'blocking' && check.status !== 'pass').length,
      submissionMet: true,
      acceptanceMet: false,
    },
    allowedActions,
    latestEvent: null,
  };
}

function renderPanel(overrides: Partial<Parameters<typeof TreeReviewPanel>[0]> = {}) {
  const onRefresh = vi.fn().mockResolvedValue(undefined);
  render(
    <TreeReviewPanel
      documentId={TREE_ID}
      projection={projection([section()])}
      loading={false}
      error={null}
      onRefresh={onRefresh}
      {...overrides}
    />,
  );
  return { onRefresh };
}

beforeEach(() => {
  submitTreeSectionMock.mockReset();
  acceptTreeSectionMock.mockReset();
  returnTreeSectionMock.mockReset();
  setTreeBlockLockMock.mockReset();
  acceptTreeMock.mockReset();
  returnTreeMock.mockReset();
  reopenTreeMock.mockReset();
  submitTreeSectionMock.mockResolvedValue(section());
  acceptTreeSectionMock.mockResolvedValue(section());
  returnTreeSectionMock.mockResolvedValue(section());
  setTreeBlockLockMock.mockResolvedValue(section());
  acceptTreeMock.mockResolvedValue(projection([section()]));
  returnTreeMock.mockResolvedValue(projection([section()]));
  reopenTreeMock.mockResolvedValue(projection([section()]));
});

afterEach(cleanup);

describe('TreeReviewPanel', () => {
  it('renders section state, checks, blocks, and the review actions', () => {
    renderPanel();

    expect(screen.getByText(/in_review/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByText(/The summary is filled in/)).toBeTruthy();
    expect(screen.getAllByText(/summary/i).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Accept Overview' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Return Overview' })).toBeTruthy();
  });

  it('shows Submit to the author and no Accept', () => {
    renderPanel({ projection: projection([section({ state: 'draft', allowedActions: ['submit'] })]) });

    expect(screen.getByRole('button', { name: 'Submit Overview' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Accept Overview' })).toBeNull();
  });

  it('shows Accept to a reviewer and no Submit', () => {
    renderPanel({ projection: projection([section({ allowedActions: ['accept'] })]) });

    expect(screen.getByRole('button', { name: 'Accept Overview' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Submit Overview' })).toBeNull();
  });

  it('shows the reason on a returned section', () => {
    renderPanel({
      projection: projection([
        section({
          state: 'returned',
          allowedActions: ['submit'],
          latestSignoff: {
            seq: 3,
            nodeId: NODE_ID,
            decision: 'return',
            digest: DIGEST,
            workflowId: 'flowdoc/single-review',
            workflowVersion: 1,
            actorId: 'u2',
            actorName: 'Ada',
            reason: 'Please add the vendor name.',
            createdAt: '2026-12-09T00:00:00Z',
          },
        }),
      ]),
    });

    expect(screen.getByText(/Please add the vendor name/)).toBeTruthy();
  });

  it('disables Submit when a blocking check fails and explains why', () => {
    renderPanel({
      projection: projection([
        section({
          state: 'draft',
          allowedActions: ['submit'],
          blockingChecksPass: false,
          checks: [
            {
              id: 'summary-filled',
              kind: 'block_filled',
              blockId: BLOCK_ID,
              status: 'fail',
              message: 'Fill in the summary.',
              severity: 'blocking',
              checkVersion: 1,
              evaluatedAt: '2026-12-09T00:00:00Z',
            },
          ],
        }),
      ]),
    });

    expect(
      (screen.getByRole('button', { name: 'Submit Overview' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(screen.getByText(/blocking check/i)).toBeTruthy();
  });

  it('submits at the current digest and refreshes', async () => {
    const { onRefresh } = renderPanel({
      projection: projection([section({ state: 'draft', allowedActions: ['submit'] })]),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Submit Overview' }));

    await waitFor(() =>
      expect(submitTreeSectionMock).toHaveBeenCalledWith(TREE_ID, NODE_ID, DIGEST),
    );
    expect(onRefresh).toHaveBeenCalled();
  });

  it('returns a section with the entered reason', async () => {
    renderPanel();

    fireEvent.change(screen.getByLabelText('Reason for Overview'), {
      target: { value: 'Needs more detail' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Return Overview' }));

    await waitFor(() =>
      expect(returnTreeSectionMock).toHaveBeenCalledWith(
        TREE_ID,
        NODE_ID,
        DIGEST,
        'Needs more detail',
      ),
    );
  });

  it('accepts a section with an optional reason', async () => {
    renderPanel();

    fireEvent.change(screen.getByLabelText('Reason for Overview'), {
      target: { value: 'Looks good' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Accept Overview' }));

    await waitFor(() =>
      expect(acceptTreeSectionMock).toHaveBeenCalledWith(
        TREE_ID,
        NODE_ID,
        DIGEST,
        'Looks good',
      ),
    );
  });

  function lockableSection(
    locked: boolean,
    allowedActions: TreeReviewAction[],
    canUnlock = true,
  ): TreeSectionRequirement {
    return section({
      allowedActions,
      blocks: [
        {
          blockId: BLOCK_ID,
          blockKey: 'summary',
          label: { en: 'Summary' },
          blockType: 'paragraph',
          required: true,
          present: true,
          readonly: true,
          locked,
          canUnlock,
          digest: DIGEST,
          checks: [],
        },
      ],
    });
  }

  it('unlocks a protected block when the server projects unlock', async () => {
    renderPanel({ projection: projection([lockableSection(true, ['unlock'])]) });

    fireEvent.click(screen.getByRole('button', { name: 'Unlock Summary' }));

    await waitFor(() =>
      expect(setTreeBlockLockMock).toHaveBeenCalledWith(TREE_ID, NODE_ID, BLOCK_ID, false),
    );
  });

  it('locks an unlocked protected block when the server projects lock', async () => {
    renderPanel({ projection: projection([lockableSection(false, ['lock'])]) });

    fireEvent.click(screen.getByRole('button', { name: 'Lock Summary' }));

    await waitFor(() =>
      expect(setTreeBlockLockMock).toHaveBeenCalledWith(TREE_ID, NODE_ID, BLOCK_ID, true),
    );
  });

  it('hides Unlock when the server does not project unlock', () => {
    renderPanel({ projection: projection([lockableSection(true, ['return'])]) });
    expect(screen.queryByRole('button', { name: 'Unlock Summary' })).toBeNull();
  });

  it('hides Unlock when the lock state no longer agrees with the action', () => {
    renderPanel({ projection: projection([lockableSection(true, ['unlock'], false)]) });
    expect(screen.queryByRole('button', { name: 'Unlock Summary' })).toBeNull();
  });

  it('hides Lock when the server does not project lock', () => {
    renderPanel({ projection: projection([lockableSection(false, ['return'])]) });
    expect(screen.queryByRole('button', { name: 'Lock Summary' })).toBeNull();
  });

  it('accepts the tree when the server allows the tree action', async () => {
    renderPanel({ projection: projection([section()], ['accept']) });

    fireEvent.click(screen.getByRole('button', { name: 'Accept tree' }));

    await waitFor(() => expect(acceptTreeMock).toHaveBeenCalledWith(TREE_ID));
  });

  it('returns the tree with only the selected required sections', async () => {
    const secondNodeId = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
    renderPanel({
      projection: projection(
        [
          section(),
          section({
            nodeId: secondNodeId,
            label: { en: 'Details' },
            sectionTypeKey: 'details',
            review: 'required',
          }),
        ],
        ['return'],
      ),
    });

    fireEvent.change(screen.getByLabelText('Reason for the tree'), {
      target: { value: 'Needs rework' },
    });
    fireEvent.click(screen.getByLabelText('Include Details in the tree return'));
    fireEvent.click(screen.getByRole('button', { name: 'Return tree' }));

    await waitFor(() =>
      expect(returnTreeMock).toHaveBeenCalledWith(TREE_ID, [NODE_ID], 'Needs rework'),
    );
  });

  it('keeps tree Return disabled until a reason and a required section are selected', () => {
    renderPanel({ projection: projection([section()], ['return']) });
    const button = screen.getByRole('button', { name: 'Return tree' }) as HTMLButtonElement;

    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Reason for the tree'), {
      target: { value: 'Needs rework' },
    });
    expect(button.disabled).toBe(false);
    fireEvent.click(screen.getByLabelText('Include Overview in the tree return'));
    expect(button.disabled).toBe(true);
  });
});
