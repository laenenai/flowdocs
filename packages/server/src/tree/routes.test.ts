import express, {type NextFunction, type Request} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({
  requireDocumentAccess: vi.fn(),
}));

vi.mock('./tree-db.js', () => ({
  loadFilteredTree: vi.fn(),
}));

vi.mock('./move.js', () => ({
  moveNode: vi.fn(),
}));

import {requireDocumentAccess} from '../auth.js';
import {HttpError} from '../types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import {mountTreeRoutes} from './routes.js';
import {loadFilteredTree} from './tree-db.js';
import type {TreeSnapshot} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ROOT_ID = 'node-root';
const CHILD_ID = 'node-child';

const SNAPSHOT: TreeSnapshot = {
  documentId: DOCUMENT_ID,
  treeVersion: 3,
  rootId: ROOT_ID,
  nodes: [
    {
      id: ROOT_ID,
      parentId: null,
      position: 0,
      kind: 'section',
      label: 'Agreement',
      contentDocumentId: 'content-root',
    },
    {
      id: CHILD_ID,
      parentId: ROOT_ID,
      position: 0,
      kind: 'section',
      label: 'Appendix',
      contentDocumentId: 'content-child',
    },
  ],
};

const bus = new MemoryTreeEventBus();
let server: ReturnType<express.Express['listen']>;
let baseUrl = '';

function errorHandler(
  error: unknown,
  _req: Request,
  res: import('express').Response,
  _next: NextFunction,
): void {
  if (error instanceof HttpError) {
    res.status(error.status).json({
      error: error.message,
      ...(error.code === undefined ? {} : {code: error.code}),
    });
    return;
  }
  res.status(500).json({error: 'internal'});
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  mountTreeRoutes(app, {bus});
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind the test server');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  vi.mocked(requireDocumentAccess).mockReset();
  vi.mocked(loadFilteredTree).mockReset();
  vi.mocked(moveNode).mockReset();
  vi.mocked(requireDocumentAccess).mockResolvedValue({
    role: 'owner',
    actor: {id: 'actor-1', name: 'Owner'},
  } as never);
});

async function request(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

describe('tree routes', () => {
  it('returns the filtered snapshot and a projection-specific ETag', async () => {
    vi.mocked(loadFilteredTree).mockResolvedValue(SNAPSHOT);

    const response = await request(`/api/documents/${DOCUMENT_ID}/tree`);

    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toMatch(/^"tree-3-[0-9a-f]{16}"$/);
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.get('vary')).toContain('Authorization');
    expect(await response.json()).toEqual(SNAPSHOT);
    expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'read',
    );
  });

  it('returns 304 for the current projection ETag', async () => {
    vi.mocked(loadFilteredTree).mockResolvedValue(SNAPSHOT);
    const first = await request(`/api/documents/${DOCUMENT_ID}/tree`);
    const etag = first.headers.get('etag');
    expect(etag).not.toBeNull();

    const response = await request(`/api/documents/${DOCUMENT_ID}/tree`, {
      headers: {'If-None-Match': etag!},
    });

    expect(response.status).toBe(304);
    expect(await response.text()).toBe('');
  });

  it('gives different projections a different validator at the same version', async () => {
    const viewerSnapshot: TreeSnapshot = {
      ...SNAPSHOT,
      nodes: SNAPSHOT.nodes.filter((node) => node.id === ROOT_ID),
    };
    vi.mocked(loadFilteredTree)
      .mockResolvedValueOnce(SNAPSHOT)
      .mockResolvedValueOnce(viewerSnapshot);

    const owner = await request(`/api/documents/${DOCUMENT_ID}/tree`);
    const viewer = await request(`/api/documents/${DOCUMENT_ID}/tree`);

    expect(owner.status).toBe(200);
    expect(viewer.status).toBe(200);
    expect(owner.headers.get('etag')).not.toBe(viewer.headers.get('etag'));
  });

  it('returns 404 when the document has no tree', async () => {
    vi.mocked(loadFilteredTree).mockResolvedValue(null);

    const response = await request(`/api/documents/${DOCUMENT_ID}/tree`);

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({code: 'TreeNotFound'});
  });

  it('moves a section with If-Match and returns the new version', async () => {
    vi.mocked(moveNode).mockResolvedValue({
      treeVersion: 4,
      node: {
        id: CHILD_ID,
        parentId: ROOT_ID,
        position: 1,
        kind: 'section',
        label: 'Appendix',
        contentDocumentId: 'content-child',
      },
      eventSeq: 9,
      event: {
        type: 'tree.node.moved',
        treeVersion: 4,
        nodeId: CHILD_ID,
        parentId: ROOT_ID,
        position: 1,
        at: '2026-12-08T00:00:00.000Z',
      },
    });

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/move`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"tree-3"',
        },
        body: JSON.stringify({
          nodeId: CHILD_ID,
          parentId: ROOT_ID,
          position: 1,
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      treeVersion: 4,
      node: {
        id: CHILD_ID,
        parentId: ROOT_ID,
        position: 1,
        kind: 'section',
        label: 'Appendix',
        contentDocumentId: 'content-child',
      },
    });
    expect(vi.mocked(moveNode)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      nodeId: CHILD_ID,
      parentId: ROOT_ID,
      position: 1,
      baseVersion: 3,
      actor: {id: 'actor-1', name: 'Owner'},
      claims: {role: 'owner'},
      bus,
    });
  });

  it('requires If-Match before mutating the tree', async () => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/move`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          nodeId: CHILD_ID,
          parentId: ROOT_ID,
          position: 1,
        }),
      },
    );

    expect(response.status).toBe(428);
    expect(await response.json()).toMatchObject({
      code: 'TreeVersionRequired',
    });
    expect(vi.mocked(moveNode)).not.toHaveBeenCalled();
  });

  it('rejects a non-integer position before calling the service', async () => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/move`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"tree-3"',
        },
        body: JSON.stringify({
          nodeId: CHILD_ID,
          parentId: ROOT_ID,
          position: 1.5,
        }),
      },
    );

    expect(response.status).toBe(422);
    expect(vi.mocked(moveNode)).not.toHaveBeenCalled();
  });
});
