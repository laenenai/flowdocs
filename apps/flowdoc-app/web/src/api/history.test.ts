import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import {
  describeHistoryError,
  getContentVersion,
  getTreeVersion,
  listContentHistory,
  listTreeHistory,
  restoreContentVersion,
  restoreTreeVersion,
} from './history';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const DOCUMENT_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';

const actor = { id: 'u1', name: 'Ada', color: '#2563eb' };

describe('content history API', () => {
  it('lists document versions with the requested limit', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        versions: [
          {
            id: 7,
            documentId: DOCUMENT_ID,
            actor,
            actors: [actor],
            summary: 'Edited the section',
            createdAt: '2026-12-09T09:00:00.000Z',
          },
        ],
      }),
    );

    await expect(listContentHistory(DOCUMENT_ID, 25)).resolves.toEqual([
      {
        id: 7,
        documentId: DOCUMENT_ID,
        actor,
        actors: [actor],
        summary: 'Edited the section',
        createdAt: '2026-12-09T09:00:00.000Z',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/documents/${DOCUMENT_ID}/history?limit=25`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('previews one version and restores it', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          version: {
            id: 3,
            documentId: DOCUMENT_ID,
            actor,
            actors: [actor],
            summary: 'Earlier text',
            createdAt: '2026-12-09T08:00:00.000Z',
            markdown: 'Earlier text',
          },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(getContentVersion(DOCUMENT_ID, 3)).resolves.toMatchObject({
      version: { id: 3, markdown: 'Earlier text' },
    });
    await expect(restoreContentVersion(DOCUMENT_ID, 3)).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/documents/${DOCUMENT_ID}/history/3/restore`,
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('tree history API', () => {
  it('lists tree versions with pagination parameters', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        versions: [
          {
            treeVersion: 4,
            source: 'mutation',
            actor,
            createdAt: '2026-12-09T09:00:00.000Z',
            summary: 'Renamed “Overview” to “Summary”',
            eventType: 'tree.node.renamed',
            nodeId: 'node-1',
          },
        ],
        nextBeforeVersion: 4,
      }),
    );

    await expect(
      listTreeHistory(DOCUMENT_ID, { limit: 10, beforeVersion: 9 }),
    ).resolves.toMatchObject({ nextBeforeVersion: 4 });
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/documents/${DOCUMENT_ID}/tree/history?limit=10&beforeVersion=9`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('loads a tree version and restores it under If-Match', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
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
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ treeVersion: 5, restoredFrom: 4, noop: false }),
      );

    await expect(getTreeVersion(DOCUMENT_ID, 4)).resolves.toMatchObject({
      treeVersion: 4,
      diff: { renamed: ['root'] },
    });
    await expect(
      restoreTreeVersion(DOCUMENT_ID, 4, 5),
    ).resolves.toEqual({ treeVersion: 5, restoredFrom: 4, noop: false });
    expect(fetchMock).toHaveBeenLastCalledWith(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ version: 4 }),
      }),
    );
    const restoreInit = fetchMock.mock.calls.at(-1)?.[1] as RequestInit;
    expect(new Headers(restoreInit.headers).get('If-Match')).toBe('"tree-5"');
  });
});

describe('describeHistoryError', () => {
  it('maps stale and permission failures to actionable messages', () => {
    expect(describeHistoryError(new ApiError(409, {}))).toMatch(/changed since/);
    expect(describeHistoryError(new ApiError(428, {}))).toMatch(/required/);
    expect(describeHistoryError(new ApiError(403, {}))).toMatch(/permission/);
    expect(describeHistoryError(new Error('boom'))).toBe('boom');
  });
});
