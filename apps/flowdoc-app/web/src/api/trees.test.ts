import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from './client';
import {
  addTreeNode,
  createTree,
  getTree,
  listTreeTemplates,
  listTrees,
  moveTreeNode,
  removeTreeNode,
  renameTreeNode,
  updateSectionTitle,
  type TreeNode,
  type TreeSnapshot,
} from './trees';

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
const CONTENT_ID = '9f0d5f2e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';

const node: TreeNode = {
  id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  kind: 'section',
  parentId: TREE_ID,
  position: 0,
  label: 'Overview',
  contentDocumentId: CONTENT_ID,
  sectionTypeKey: 'overview',
  placementKey: 'overview',
  capabilities: { read: true, comment: true, edit: true, review: true, manage_tree: true },
  authoring: {
    presence: 'required',
    removal: 'subtree',
    addChildren: { mode: 'none', sectionTypeKeys: [] },
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: { reorder: true, reparent: true },
    addOptions: [],
    actions: {
      addChild: false,
      rename: true,
      reorder: true,
      reparent: true,
      remove: true,
      removeReason: null,
    },
  },
};

const snapshot: TreeSnapshot = {
  documentId: TREE_ID,
  treeVersion: 7,
  rootId: TREE_ID,
  nodes: [{ ...node, id: TREE_ID, parentId: null, label: 'Tree', contentDocumentId: null }],
};

describe('tree API', () => {
  it('lists tree templates from GET /api/templates', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        templates: [
          {
            id: 'flowdoc/default-tree',
            version: '1.0.0',
            scope: 'deployment',
            label: { en: 'Default tree' },
            requiredCount: 1,
            optionalCount: 1,
            kind: 'tree',
          },
        ],
      }),
    );

    await expect(listTreeTemplates()).resolves.toEqual([
      {
        id: 'flowdoc/default-tree',
        version: '1.0.0',
        scope: 'deployment',
        label: { en: 'Default tree' },
        requiredCount: 1,
        optionalCount: 1,
        kind: 'tree',
      },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/templates',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('lists existing trees from GET /api/documents', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        documents: [
          {
            id: TREE_ID,
            bucket: 'demo-bucket',
            key: 'trees/plan',
            address: 'demo-bucket/trees/plan',
            title: 'Launch plan',
            createdAt: '2026-12-09T09:00:00Z',
            updatedAt: '2026-12-09T10:00:00Z',
          },
        ],
      }),
    );

    await expect(listTrees()).resolves.toEqual([
      {
        id: TREE_ID,
        bucket: 'demo-bucket',
        key: 'trees/plan',
        title: 'Launch plan',
        updatedAt: '2026-12-09T10:00:00Z',
      },
    ]);
  });

  it('creates a blank tree with the explicit default pin', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          document: {
            id: TREE_ID,
            kind: 'tree',
            bucket: 'demo-bucket',
            key: 'trees/untitled',
            address: 'demo-bucket/trees/untitled',
            title: 'Untitled',
            createdAt: '2026-12-09T09:00:00Z',
            updatedAt: '2026-12-09T09:00:00Z',
          },
          treeVersion: 1,
          rootId: TREE_ID,
          template: { id: 'flowdoc/blank-tree', version: '1.0.0' },
          placementMap: {},
        },
        201,
      ),
    );

    await expect(createTree({ title: 'Untitled' })).resolves.toMatchObject({
      id: TREE_ID,
      title: 'Untitled',
    });

    const init = fetchMock.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Untitled',
      kind: 'tree',
      templateId: 'flowdoc/blank-tree',
      templateVersion: '1.0.0',
    });
  });

  it('creates a tree from a selected template pin', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          document: {
            id: TREE_ID,
            bucket: 'demo-bucket',
            key: 'trees/plan',
            title: 'Plan',
            updatedAt: '2026-12-09T09:00:00Z',
          },
          treeVersion: 1,
          rootId: TREE_ID,
          template: { id: 'flowdoc/default-tree', version: '1.0.0' },
          placementMap: {},
        },
        201,
      ),
    );

    await createTree({
      title: 'Plan',
      templateId: 'flowdoc/default-tree',
      templateVersion: '1.0.0',
    });

    const init = fetchMock.mock.calls[0][1];
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Plan',
      kind: 'tree',
      templateId: 'flowdoc/default-tree',
      templateVersion: '1.0.0',
    });
  });

  it('gets the tree snapshot', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(snapshot));

    await expect(getTree(TREE_ID)).resolves.toEqual(snapshot);
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/documents/${TREE_ID}/tree`,
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('adds a node with If-Match and the exact body', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ treeVersion: 8, node, nodes: [node] }, 201),
    );

    await expect(
      addTreeNode(
        TREE_ID,
        {
          parentId: TREE_ID,
          sectionTypeKey: 'overview',
          placementKey: 'overview',
          position: 0,
          label: 'Overview',
        },
        7,
      ),
    ).resolves.toMatchObject({ treeVersion: 8, node });

    const init = fetchMock.mock.calls[0][1];
    expect(init.method).toBe('POST');
    expect(init.headers.get('If-Match')).toBe('"tree-7"');
    expect(JSON.parse(String(init.body))).toEqual({
      parentId: TREE_ID,
      sectionTypeKey: 'overview',
      placementKey: 'overview',
      position: 0,
      label: 'Overview',
    });
  });

  it('renames, moves, and removes nodes with If-Match', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ treeVersion: 8, node }))
      .mockResolvedValueOnce(jsonResponse({ treeVersion: 9 }))
      .mockResolvedValueOnce(jsonResponse({ treeVersion: 10, removedNodeIds: [node.id] }));

    await renameTreeNode(TREE_ID, node.id, 'Renamed', 7);
    await moveTreeNode(TREE_ID, node.id, TREE_ID, 2, 8);
    await removeTreeNode(TREE_ID, node.id, 9);

    const [rename, move, remove] = fetchMock.mock.calls.map(([, init]) => init);
    expect(rename.method).toBe('PATCH');
    expect(rename.headers.get('If-Match')).toBe('"tree-7"');
    expect(JSON.parse(String(rename.body))).toEqual({ label: 'Renamed' });
    expect(move.method).toBe('POST');
    expect(move.headers.get('If-Match')).toBe('"tree-8"');
    expect(JSON.parse(String(move.body))).toEqual({
      nodeId: node.id,
      parentId: TREE_ID,
      position: 2,
    });
    expect(remove.method).toBe('DELETE');
    expect(remove.headers.get('If-Match')).toBe('"tree-9"');
    expect(remove.body).toBeUndefined();
  });

  it('updates the section title against the content document id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ treeVersion: 8, node }));

    await expect(updateSectionTitle(CONTENT_ID, 'Overview', 7)).resolves.toEqual({
      treeVersion: 8,
      node,
    });

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe(`/api/documents/${CONTENT_ID}/section-title`);
    expect(init.method).toBe('PATCH');
    expect(init.headers.get('If-Match')).toBe('"tree-7"');
    expect(JSON.parse(String(init.body))).toEqual({ label: 'Overview' });
  });

  it('surfaces a stale tree version as an ApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'TreeVersionConflict', currentVersion: 9 }, 409),
    );

    const error = await addTreeNode(
      TREE_ID,
      { parentId: TREE_ID, sectionTypeKey: 'overview', placementKey: null, position: 0 },
      7,
    ).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409 });
  });

  it('surfaces a missing If-Match precondition as a 428 ApiError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'TreeVersionRequired' }, 428),
    );

    const error = await renameTreeNode(TREE_ID, node.id, 'Next', 7).then(
      () => null,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 428 });
  });
});
