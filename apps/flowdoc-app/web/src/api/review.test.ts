import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import {
  acceptTree,
  acceptTreeSection,
  getTreeRequirements,
  reopenTree,
  reopenTreeSection,
  returnTree,
  returnTreeSection,
  setTreeBlockLock,
  submitTreeSection,
  type TreeRequirements,
  type TreeSectionRequirement,
} from './review';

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

const TREE_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const NODE_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const BLOCK_ID = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
const DIGEST = 'a'.repeat(64);

const section: TreeSectionRequirement = {
  nodeId: NODE_ID,
  label: { en: 'Overview' },
  sectionTypeKey: 'overview',
  review: 'required',
  state: 'submitted',
  digest: DIGEST,
  blocks: [],
  checks: [],
  latestSignoff: null,
  allowedActions: ['accept', 'return'],
  requiredMet: true,
  blockingChecksPass: true,
};

const requirements: TreeRequirements = {
  documentId: TREE_ID,
  treeVersion: 4,
  state: 'in_review',
  template: { id: 'flowdoc/default-tree', version: '1.0.0', label: 'Default tree' },
  sections: [section],
  summary: {
    requiredTotal: 1,
    requiredAccepted: 0,
    blockingFailures: 0,
    submissionMet: true,
    acceptanceMet: false,
  },
  allowedActions: ['accept', 'return'],
  latestEvent: null,
};

describe('tree review API', () => {
  it('reads the requirements projection', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(requirements));
    await expect(getTreeRequirements(TREE_ID)).resolves.toEqual(requirements);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/documents/${TREE_ID}/tree/requirements`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('submits a section with only the expected digest', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(section));
    await submitTreeSection(TREE_ID, NODE_ID, DIGEST);

    const init = fetchMock.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ expectedDigest: DIGEST });
  });

  it('accepts a section with an optional reason', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(section))
      .mockResolvedValueOnce(jsonResponse(section));

    await acceptTreeSection(TREE_ID, NODE_ID, DIGEST);
    await acceptTreeSection(TREE_ID, NODE_ID, DIGEST, 'Looks good');

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      expectedDigest: DIGEST,
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({
      expectedDigest: DIGEST,
      reason: 'Looks good',
    });
  });

  it('returns and reopens a section with a required reason', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(section))
      .mockResolvedValueOnce(jsonResponse(section));

    await returnTreeSection(TREE_ID, NODE_ID, DIGEST, 'Needs work');
    await reopenTreeSection(TREE_ID, NODE_ID, 'New round');

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      expectedDigest: DIGEST,
      reason: 'Needs work',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({
      reason: 'New round',
    });
  });

  it('sets a block lock with the exact body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(section));
    await setTreeBlockLock(TREE_ID, NODE_ID, BLOCK_ID, true);

    const init = fetchMock.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ locked: true });
    expect(fetchMock.mock.calls[0][0]).toBe(
      `/api/documents/${TREE_ID}/tree/sections/${NODE_ID}/blocks/${BLOCK_ID}/lock`,
    );
  });

  it('accepts, returns, and reopens the tree', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(requirements))
      .mockResolvedValueOnce(jsonResponse(requirements))
      .mockResolvedValueOnce(jsonResponse(requirements));

    await acceptTree(TREE_ID);
    await returnTree(TREE_ID, [NODE_ID], 'Return reason');
    await reopenTree(TREE_ID, 'Reopen reason');

    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({});
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toEqual({
      nodeIds: [NODE_ID],
      reason: 'Return reason',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[2][1].body))).toEqual({
      reason: 'Reopen reason',
    });
  });

  it('surfaces a rejected self-accept as an ApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'SelfApproval', code: 'SelfApproval' }, 403),
    );

    const error = await acceptTreeSection(TREE_ID, NODE_ID, DIGEST).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403 });
  });
});
