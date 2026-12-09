// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import {
  describeHistoryError,
  getContentVersion,
  getTreeVersion,
  listContentHistory,
  listTreeHistory,
  restoreContentVersion,
  restoreTreeVersion,
} from '../api/history';
import { HistoryPanel } from './HistoryPanel';

vi.mock('../api/history', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/history')>();
  return {
    ...actual,
    describeHistoryError: vi.fn(actual.describeHistoryError),
    getContentVersion: vi.fn(),
    getTreeVersion: vi.fn(),
    listContentHistory: vi.fn(),
    listTreeHistory: vi.fn(),
    restoreContentVersion: vi.fn(),
    restoreTreeVersion: vi.fn(),
  };
});

const listContentHistoryMock = vi.mocked(listContentHistory);
const getContentVersionMock = vi.mocked(getContentVersion);
const restoreContentVersionMock = vi.mocked(restoreContentVersion);
const listTreeHistoryMock = vi.mocked(listTreeHistory);
const getTreeVersionMock = vi.mocked(getTreeVersion);
const restoreTreeVersionMock = vi.mocked(restoreTreeVersion);
const describeErrorMock = vi.mocked(describeHistoryError);

const DOCUMENT_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const CONTENT_ID = '9f0d5f2e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const actor = { id: 'u1', name: 'Ada', color: '#2563eb' };

const onContentRestored = vi.fn();
const onTreeRestored = vi.fn();
const onRefreshRequired = vi.fn();

function renderPanel(overrides: Partial<Parameters<typeof HistoryPanel>[0]> = {}) {
  return render(
    <HistoryPanel
      documentId={DOCUMENT_ID}
      treeVersion={5}
      contentDocumentId={CONTENT_ID}
      canRestoreContent
      isTreeOwner
      onContentRestored={onContentRestored}
      onTreeRestored={onTreeRestored}
      onRefreshRequired={onRefreshRequired}
      {...overrides}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  describeErrorMock.mockImplementation((error: unknown) => {
    if (error instanceof ApiError) return `status ${error.status}`;
    return error instanceof Error ? error.message : String(error);
  });
  listContentHistoryMock.mockResolvedValue([
    { id: 7, documentId: CONTENT_ID, actor, actors: [actor], summary: 'Edited', createdAt: '2026-12-09T09:00:00.000Z' },
  ]);
  getContentVersionMock.mockResolvedValue({
    version: {
      id: 7,
      documentId: CONTENT_ID,
      actor,
      actors: [actor],
      summary: 'Edited',
      createdAt: '2026-12-09T09:00:00.000Z',
      markdown: 'Earlier section text',
    },
  });
  restoreContentVersionMock.mockResolvedValue(undefined);
  listTreeHistoryMock.mockResolvedValue({
    versions: [
      {
        treeVersion: 4,
        source: 'mutation',
        actor,
        createdAt: '2026-12-09T09:00:00.000Z',
        summary: 'Renamed “Overview”',
        eventType: 'tree.node.renamed',
        nodeId: 'node-1',
      },
    ],
    nextBeforeVersion: null,
  });
  getTreeVersionMock.mockResolvedValue({
    treeVersion: 4,
    source: 'mutation',
    actor,
    createdAt: '2026-12-09T09:00:00.000Z',
    snapshot: {
      documentId: DOCUMENT_ID,
      treeVersion: 4,
      rootId: 'root',
      nodes: [{ id: 'root', label: 'Tree', parentId: null }],
    },
    diff: {
      added: [],
      removed: [],
      moved: [],
      renamed: ['root'],
      contentChanged: [],
      templateChanged: false,
      policyChanged: [],
      capabilitiesChanged: [],
    },
  });
  restoreTreeVersionMock.mockResolvedValue({ treeVersion: 6, restoredFrom: 4, noop: false });
});

afterEach(cleanup);

describe('HistoryPanel section history', () => {
  it('lists versions, previews markdown, and restores content', async () => {
    renderPanel();

    await waitFor(() => expect(listContentHistoryMock).toHaveBeenCalledWith(CONTENT_ID));
    fireEvent.click(await screen.findByRole('button', { name: /Version 7/ }));

    await waitFor(() =>
      expect(getContentVersionMock).toHaveBeenCalledWith(CONTENT_ID, 7),
    );
    expect(await screen.findByText('Earlier section text')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Restore version 7' }));
    await waitFor(() => expect(restoreContentVersionMock).toHaveBeenCalledWith(CONTENT_ID, 7));
    expect(onContentRestored).toHaveBeenCalled();
  });

  it('hides the content restore control without canonical edit', async () => {
    renderPanel({ canRestoreContent: false });
    fireEvent.click(await screen.findByRole('button', { name: /Version 7/ }));
    await screen.findByText('Earlier section text');
    expect(screen.queryByRole('button', { name: 'Restore version 7' })).toBeNull();
  });

  it('shows the section-history error state', async () => {
    listContentHistoryMock.mockRejectedValueOnce(new ApiError(403, {}));
    renderPanel();
    expect(await screen.findByText('status 403')).toBeTruthy();
  });
});

describe('HistoryPanel tree history', () => {
  it('lists tree versions, previews a diff, and restores under If-Match', async () => {
    renderPanel();

    await waitFor(() => expect(listTreeHistoryMock).toHaveBeenCalledWith(DOCUMENT_ID, {}));
    fireEvent.click(await screen.findByRole('button', { name: /Tree version 4/ }));

    await waitFor(() => expect(getTreeVersionMock).toHaveBeenCalledWith(DOCUMENT_ID, 4));
    expect(await screen.findByText(/1 renamed/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Restore tree version 4' }));
    await waitFor(() =>
      expect(restoreTreeVersionMock).toHaveBeenCalledWith(DOCUMENT_ID, 4, 5),
    );
    expect(onTreeRestored).toHaveBeenCalled();
  });

  it('refreshes and reports a stale tree restore', async () => {
    restoreTreeVersionMock.mockRejectedValueOnce(new ApiError(409, {}));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Tree version 4/ }));
    await screen.findByText(/1 renamed/);

    fireEvent.click(screen.getByRole('button', { name: 'Restore tree version 4' }));
    expect(await screen.findByText('status 409')).toBeTruthy();
    expect(onRefreshRequired).toHaveBeenCalled();
    expect(onTreeRestored).not.toHaveBeenCalled();
  });

  it('does not call the owner-only tree history API for a non-owner', async () => {
    renderPanel({ isTreeOwner: false });
    expect(
      await screen.findByText('Tree structure history is available to the tree owner.'),
    ).toBeTruthy();
    expect(listTreeHistoryMock).not.toHaveBeenCalled();
  });
});
