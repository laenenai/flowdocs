// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  acceptDocument,
  reopenDocument,
  returnDocument,
  submitDocument,
} from '../api/client';
import type {
  RequirementBlock,
  RequirementSection,
  RequirementsProjection,
  ReviewStatusEvent,
} from '../api/types';
import { RequirementsPanel } from './RequirementsPanel';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    acceptDocument: vi.fn(),
    reopenDocument: vi.fn(),
    returnDocument: vi.fn(),
    submitDocument: vi.fn(),
  };
});

const acceptDocumentMock = vi.mocked(acceptDocument);
const reopenDocumentMock = vi.mocked(reopenDocument);
const returnDocumentMock = vi.mocked(returnDocument);
const submitDocumentMock = vi.mocked(submitDocument);
const onRefreshMock = vi.fn(async () => undefined);

const STATUS_EVENT: ReviewStatusEvent = {
  id: 'event-1',
  documentId: 'd1',
  event: 'submit',
  actorId: 'user-1',
  actorName: 'Ada',
  reason: null,
  manifestDigest: 'digest-1',
  createdAt: '2026-12-08T10:00:00.000Z',
};

const TEMPLATE = {
  id: 'legal-nda',
  version: '2026.1',
  label: 'Mutual NDA',
};

const EMPTY_PROJECTION: RequirementsProjection = {
  status: 'draft',
  manifestDigest: '',
  template: null,
  summary: {
    requiredTotal: 0,
    requiredMet: 0,
    requiredApproved: 0,
    blockingComments: 0,
    submissionMet: false,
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
};

function projection(
  overrides: Partial<RequirementsProjection> = {},
): RequirementsProjection {
  return { ...EMPTY_PROJECTION, ...overrides };
}

function block(overrides: Partial<RequirementBlock> = {}): RequirementBlock {
  return {
    blockId: 'block-1',
    key: null,
    label: 'Parties',
    blockType: 'paragraph',
    required: true,
    present: true,
    status: 'draft',
    instructions: null,
    digest: 'b'.repeat(64),
    stale: false,
    tracked: true,
    submissionMet: false,
    latestSignoff: null,
    allowedActions: ['open'],
    sectionKey: null,
    readonly: false,
    locked: false,
    canUnlock: false,
    lastLockEvent: null,
    changedSinceAcceptance: false,
    ...overrides,
  };
}

function section(
  overrides: Partial<RequirementSection> = {},
): RequirementSection {
  return {
    key: 'finance',
    label: 'Finance',
    instructions: null,
    ordinal: 1,
    status: 'draft',
    capabilities: { read: true, comment: true, write: true, review: true },
    canUnlock: false,
    requiredTotal: 1,
    requiredMet: 0,
    ...overrides,
  };
}

const POPULATED_PROJECTION = projection({
  status: 'submitted',
  manifestDigest: 'digest-1',
  template: TEMPLATE,
  summary: {
    requiredTotal: 5,
    requiredMet: 2,
    requiredApproved: 1,
    blockingComments: 1,
    submissionMet: false,
  },
  sections: [
    section({ key: 'finance', label: 'Finance', ordinal: 1, status: 'in_review' }),
    section({ key: 'legal', label: 'Legal', ordinal: 2, status: 'draft' }),
  ],
  blocks: [
    block({
      blockId: 'block-1',
      key: 'parties',
      label: 'Parties',
      sectionKey: 'finance',
      status: 'approved',
      instructions: 'Name both parties.',
    }),
    block({
      blockId: 'block-2',
      key: 'governing-law',
      label: 'Governing law',
      sectionKey: 'legal',
      status: 'changes_requested',
      readonly: true,
      locked: true,
    }),
    block({
      blockId: 'block-3',
      key: 'signature',
      label: 'Signature',
      sectionKey: 'legal',
      required: false,
      status: 'draft',
      readonly: true,
      locked: false,
    }),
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
    {
      id: 'check-2',
      kind: 'block_filled',
      blockId: 'block-2',
      status: 'fail',
      message: 'Governing law is empty.',
      severity: 'blocking',
    },
  ],
});

function renderPanel(
  overrides: Partial<{
    documentId: string;
    projection: RequirementsProjection | null;
    loading: boolean;
    error: string | null;
    onRefresh: () => Promise<void>;
  }> = {},
) {
  const props = {
    documentId: 'd1',
    projection: null as RequirementsProjection | null,
    loading: false,
    error: null as string | null,
    onRefresh: onRefreshMock,
    ...overrides,
  };
  return render(<RequirementsPanel {...props} />);
}

beforeEach(() => {
  onRefreshMock.mockReset().mockResolvedValue(undefined);
  submitDocumentMock.mockReset().mockResolvedValue(STATUS_EVENT);
  acceptDocumentMock.mockReset().mockResolvedValue(STATUS_EVENT);
  returnDocumentMock.mockReset().mockResolvedValue(STATUS_EVENT);
  reopenDocumentMock.mockReset().mockResolvedValue(STATUS_EVENT);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RequirementsPanel', () => {
  it('shows the no-template state without action buttons for an empty projection', () => {
    renderPanel({
      projection: { ...EMPTY_PROJECTION, sections: [], blocks: [], checks: [] },
    });

    expect(screen.getByText('No template requirements')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Submit for review' }),
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Accept document' }),
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Return for changes' }),
    ).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Reopen document' }),
    ).toBeNull();
  });

  it('renders the template, progress, section groups, blocks, and checks', () => {
    renderPanel({ projection: POPULATED_PROJECTION });

    expect(screen.getByText('Mutual NDA')).toBeTruthy();
    expect(screen.getByText('Submitted for review')).toBeTruthy();
    expect(screen.getByText('2 of 5 required blocks complete')).toBeTruthy();
    expect(screen.getByText('1 of 5 required blocks approved')).toBeTruthy();
    expect(screen.getByText('1 blocking comment')).toBeTruthy();
    expect(screen.getByText('Finance')).toBeTruthy();
    expect(screen.getByText('Legal')).toBeTruthy();
    expect(screen.getByText('Parties')).toBeTruthy();
    expect(screen.getByText('Approved')).toBeTruthy();
    expect(screen.getByText('Name both parties.')).toBeTruthy();
    expect(screen.getByText('Governing law')).toBeTruthy();
    expect(screen.getByText('Changes requested')).toBeTruthy();
    expect(screen.getByText('Signature')).toBeTruthy();
    expect(screen.getByText('Not reviewed')).toBeTruthy();
    expect(screen.getByText('Locked')).toBeTruthy();
    expect(screen.getByText('Unlocked')).toBeTruthy();
    expect(screen.getAllByText('Required')).toHaveLength(2);
    expect(screen.getByText('Optional')).toBeTruthy();
    expect(screen.getByText('Passed')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Parties is filled.')).toBeTruthy();
    expect(screen.getByText('Governing law is empty.')).toBeTruthy();
  });

  it('submits the document for review and then refreshes', async () => {
    renderPanel({
      projection: projection({
        manifestDigest: 'digest-1',
        template: TEMPLATE,
        allowedActions: ['submit'],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }));

    await waitFor(() => expect(onRefreshMock).toHaveBeenCalledTimes(1));
    expect(submitDocumentMock).toHaveBeenCalledTimes(1);
    expect(submitDocumentMock).toHaveBeenCalledWith('d1', 'digest-1');
    expect(submitDocumentMock.mock.invocationCallOrder[0]).toBeLessThan(
      onRefreshMock.mock.invocationCallOrder[0],
    );
    expect(await screen.findByText('Submit for review saved.')).toBeTruthy();
  });

  it('requires a reason before returning a document for changes', async () => {
    renderPanel({
      projection: projection({
        manifestDigest: 'digest-1',
        template: TEMPLATE,
        allowedActions: ['return'],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Return for changes' }));

    const reason = screen.getByLabelText('Reason');
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Explain why this document is being returned.',
    );
    expect(returnDocumentMock).not.toHaveBeenCalled();
    expect(onRefreshMock).not.toHaveBeenCalled();

    fireEvent.change(reason, { target: { value: 'Missing figures' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(onRefreshMock).toHaveBeenCalledTimes(1));
    expect(returnDocumentMock).toHaveBeenCalledTimes(1);
    expect(returnDocumentMock).toHaveBeenCalledWith(
      'd1',
      'digest-1',
      'Missing figures',
    );
    expect(await screen.findByText('Return for changes saved.')).toBeTruthy();
  });

  it('reopens a document with a reason and no manifest digest', async () => {
    renderPanel({
      projection: projection({
        manifestDigest: 'digest-1',
        template: TEMPLATE,
        status: 'accepted',
        allowedActions: ['reopen'],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Reopen document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Explain why this document is being reopened.',
    );
    expect(reopenDocumentMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Needs a fresh review' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(onRefreshMock).toHaveBeenCalledTimes(1));
    expect(reopenDocumentMock).toHaveBeenCalledTimes(1);
    expect(reopenDocumentMock).toHaveBeenCalledWith('d1', 'Needs a fresh review');
  });

  it('accepts the document at the current manifest digest', async () => {
    renderPanel({
      projection: projection({
        manifestDigest: 'digest-1',
        template: TEMPLATE,
        status: 'submitted',
        allowedActions: ['accept'],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Accept document' }));

    await waitFor(() => expect(onRefreshMock).toHaveBeenCalledTimes(1));
    expect(acceptDocumentMock).toHaveBeenCalledTimes(1);
    expect(acceptDocumentMock).toHaveBeenCalledWith('d1', 'digest-1', undefined);
  });

  it('keeps the panel and describes the error when an action is rejected', async () => {
    submitDocumentMock.mockRejectedValue(
      Object.assign(new Error('The document is not ready for that action'), {
        status: 409,
      }),
    );
    renderPanel({
      projection: projection({
        manifestDigest: 'digest-1',
        template: TEMPLATE,
        blocks: [block({ blockId: 'block-1', label: 'Parties' })],
        allowedActions: ['submit'],
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Submit for review' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'The document is not ready for that action — refresh the checklist and try again.',
    );
    expect(screen.getByText('Parties')).toBeTruthy();
    expect(onRefreshMock).not.toHaveBeenCalled();
  });

  it('renders the load error with a retry that refreshes', async () => {
    renderPanel({ projection: null, error: 'The server could not be reached.' });

    expect(screen.getByText('The server could not be reached.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(onRefreshMock).toHaveBeenCalledTimes(1));
  });

  it('shows the loading state while the first projection is fetched', () => {
    renderPanel({ projection: null, loading: true });

    expect(screen.getByText('Loading the checklist…')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('shows the latest sign-off and status event with their timestamps', () => {
    renderPanel({
      projection: projection({
        template: TEMPLATE,
        latestStatusEvent: {
          event: 'submit',
          reason: 'Ready for your review',
          actorName: 'Ada',
          createdAt: '2026-12-06T10:00:00.000Z',
        },
        latestSignoff: {
          blockId: 'block-1',
          decision: 'approved',
          reason: null,
          reviewerName: 'Rae',
          createdAt: '2026-12-06T11:30:00.000Z',
        },
      }),
    });

    expect(screen.getByText('Submit for review')).toBeTruthy();
    expect(screen.getByText('Ada')).toBeTruthy();
    expect(screen.getByText(/Ready for your review/)).toBeTruthy();
    expect(screen.getByText('2026-12-06 10:00 UTC')).toBeTruthy();
    expect(screen.getByText('Approved')).toBeTruthy();
    expect(screen.getByText('Rae')).toBeTruthy();
    expect(screen.getByText('2026-12-06 11:30 UTC')).toBeTruthy();
  });
});
