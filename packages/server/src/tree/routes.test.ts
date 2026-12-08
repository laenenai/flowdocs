import express, {type NextFunction, type Request} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({
  requireDocumentAccess: vi.fn(),
}));

vi.mock('../db.js', () => ({
  getDocumentLocation: vi.fn(),
}));

vi.mock('./tree-db.js', () => ({
  loadFilteredTree: vi.fn(),
}));

vi.mock('./move.js', () => ({
  moveNode: vi.fn(),
}));

vi.mock('./history.js', () => ({
  listTreeHistory: vi.fn(),
  loadTreeVersionDetail: vi.fn(),
}));

vi.mock('./restore.js', () => ({
  restoreTreeVersion: vi.fn(),
}));

vi.mock('./upgrade.js', () => ({
  previewTreeTemplate: vi.fn(),
  applyTreeTemplate: vi.fn(),
}));

vi.mock('./migration-grants.js', () => ({
  previewMigrationGrantChange: vi.fn(),
  approveMigrationGrantChange: vi.fn(),
}));

import {requireDocumentAccess} from '../auth.js';
import {getDocumentLocation} from '../db.js';
import {HttpError} from '../types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {
  listTreeHistory,
  loadTreeVersionDetail,
  type TreeHistoryPage,
  type TreeVersionDetail,
} from './history.js';
import {moveNode} from './move.js';
import {restoreTreeVersion} from './restore.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';
import {
  approveMigrationGrantChange,
  previewMigrationGrantChange,
} from './migration-grants.js';
import {mountTreeRoutes} from './routes.js';
import {loadFilteredTree} from './tree-db.js';
import type {ScopedTreeSnapshot, TreeSnapshot} from './types.js';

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
  vi.mocked(listTreeHistory).mockReset();
  vi.mocked(loadTreeVersionDetail).mockReset();
  vi.mocked(restoreTreeVersion).mockReset();
  vi.mocked(previewTreeTemplate).mockReset();
  vi.mocked(applyTreeTemplate).mockReset();
  vi.mocked(previewMigrationGrantChange).mockReset();
  vi.mocked(approveMigrationGrantChange).mockReset();
  vi.mocked(getDocumentLocation).mockReset();
  vi.mocked(getDocumentLocation).mockResolvedValue({
    id: DOCUMENT_ID, bucket: 'default', key: 'agreement',
  });
  vi.mocked(requireDocumentAccess).mockResolvedValue({
    role: 'owner', wildcard: true,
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

  it('uses independent grants and returns a version-free scoped projection', async () => {
    const access = {
      role: 'owner',
      actor: {id: 'content-owner', name: 'Content Owner'},
      bucket: 'default',
      prefix: '.flowdoc-tree/',
      treeGrants: [{
        treeId: DOCUMENT_ID,
        bucket: 'default',
        prefix: '',
        role: 'viewer',
        nodeId: CHILD_ID,
        documentId: 'content-child',
      }],
    };
    const scoped = {
      scope: 'section',
      documentId: DOCUMENT_ID,
      rootId: null,
      nodes: [{
        id: CHILD_ID,
        kind: 'section',
        label: 'Appendix',
        contentDocumentId: 'content-child',
        content: {kind: 'document', template: null},
        placementKey: 'appendix',
        sectionTypeKey: 'document',
        capabilities: {
          read: true,
          comment: false,
          edit: false,
          review: false,
          manage_tree: false,
        },
      }],
    } satisfies ScopedTreeSnapshot;
    vi.mocked(requireDocumentAccess).mockResolvedValue(access as never);
    vi.mocked(loadFilteredTree).mockResolvedValue(scoped);

    const response = await request(`/api/documents/${DOCUMENT_ID}/tree`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      scope: 'section', target: {treeId: DOCUMENT_ID, nodeId: CHILD_ID, documentId: 'content-child'},
      rootId: null, nodes: scoped.nodes,
    });
    expect(response.headers.get('etag')).toMatch(/^"tree-recipient-[0-9a-f]{16}"$/);
    expect(response.headers.get('etag')).not.toContain('tree-3-');
    expect(vi.mocked(loadFilteredTree)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      claims: {role: 'owner'},
      accessClaims: access,
    });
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
      from: {parentId: ROOT_ID, position: 0},
      to: {parentId: ROOT_ID, position: 1},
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
      from: {parentId: ROOT_ID, position: 0},
      to: {parentId: ROOT_ID, position: 1},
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
      claims: {role: 'owner', scope: 'tree-wide', binding: {}},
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

describe('tree template upgrade routes', () => {
  it('previews an exact version for the reserved tree owner', async () => {
    vi.mocked(previewTreeTemplate).mockResolvedValue({target: {id: 'acme/tree', version: '1.1.0', manifestHash: 'sha256:target'}} as never);
    const response = await request(`/api/documents/${DOCUMENT_ID}/tree/template/preview`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({templateVersion: '1.1.0'}),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({target: {id: 'acme/tree', version: '1.1.0', manifestHash: 'sha256:target'}});
    expect(vi.mocked(previewTreeTemplate)).toHaveBeenCalledWith(expect.objectContaining({
      documentId: DOCUMENT_ID, templateVersion: '1.1.0',
      claims: expect.objectContaining({role: 'owner', scope: 'tree-wide'}),
    }));
  });

  it('requires If-Match and applies the reviewed plan hash', async () => {
    const path = `/api/documents/${DOCUMENT_ID}/tree/template/apply`;
    const body = JSON.stringify({templateVersion: '1.1.0', planHash: 'sha256:plan'});
    const missing = await request(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body});
    expect(missing.status).toBe(428);
    expect(vi.mocked(applyTreeTemplate)).not.toHaveBeenCalled();
    vi.mocked(applyTreeTemplate).mockResolvedValue({treeVersion: 4, template: {id: 'acme/tree', version: '1.1.0', manifestHash: 'sha256:target'}});
    const response = await request(path, {
      method: 'POST', headers: {'Content-Type': 'application/json', 'If-Match': '"tree-3"'}, body,
    });
    expect(response.status).toBe(200);
    expect(vi.mocked(applyTreeTemplate)).toHaveBeenCalledWith(expect.objectContaining({
      documentId: DOCUMENT_ID, baseVersion: 3, templateVersion: '1.1.0', planHash: 'sha256:plan',
    }));
  });
});

describe('closed upgrade and migration request bodies', () => {
  const target = {id: 'acme/tree', version: '1.1.0'};
  const diffHash = 'a'.repeat(64);

  it('rejects unknown fields on template preview', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}/tree/template/preview`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({templateVersion: '1.1.0', authority: 'owner'}),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    expect(vi.mocked(previewTreeTemplate)).not.toHaveBeenCalled();
  });

  it('rejects unknown fields on template apply', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}/tree/template/apply`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'If-Match': '"tree-3"'},
      body: JSON.stringify({templateVersion: '1.1.0', planHash: 'sha256:plan', policy: {}}),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    expect(vi.mocked(applyTreeTemplate)).not.toHaveBeenCalled();
  });

  it.each([
    ['preview', {target, extra: true}, undefined],
    ['preview', {target: {...target, extra: true}}, undefined],
    ['approve', {target, diffHash, approve: true, extra: true}, '"tree-3"'],
    ['approve', {target: {...target, extra: true}, diffHash, approve: true}, '"tree-3"'],
  ] as const)('rejects unknown fields on migration grants %s body %#', async (action, body, ifMatch) => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/migration/grants/${action}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(ifMatch === undefined ? {} : {'If-Match': ifMatch}),
        },
        body: JSON.stringify(body),
      },
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    expect(vi.mocked(previewMigrationGrantChange)).not.toHaveBeenCalled();
    expect(vi.mocked(approveMigrationGrantChange)).not.toHaveBeenCalled();
  });
});

describe('tree history routes', () => {
  it('lists history for the owner and forwards paging parameters', async () => {
    const page: TreeHistoryPage = {
      versions: [
        {
          treeVersion: 3,
          source: 'mutation',
          actor: {id: 'actor-1', name: 'Owner'},
          createdAt: '2026-12-08T00:00:00.000Z',
          summary: 'Moved “Appendix”',
          eventType: 'tree.node.moved',
          nodeId: CHILD_ID,
        },
      ],
      nextBeforeVersion: 2,
    };
    vi.mocked(listTreeHistory).mockResolvedValue(page);

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/history?limit=25&beforeVersion=30`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(page);
    expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'owner',
    );
    expect(vi.mocked(listTreeHistory)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      limit: 25,
      beforeVersion: 30,
    });
  });

  it('defaults the history limit to 50 without a beforeVersion', async () => {
    vi.mocked(listTreeHistory).mockResolvedValue({
      versions: [],
      nextBeforeVersion: null,
    });

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/history`,
    );

    expect(response.status).toBe(200);
    expect(vi.mocked(listTreeHistory)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      limit: 50,
      beforeVersion: undefined,
    });
  });

  it.each([
    'limit=abc',
    'limit=1.5',
    'limit=0',
    'limit=101',
    'limit=-3',
    'beforeVersion=abc',
    'beforeVersion=1.5',
    'beforeVersion=0',
  ])('rejects invalid history paging: %s', async (query) => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/history?${query}`,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    expect(vi.mocked(listTreeHistory)).not.toHaveBeenCalled();
  });

  it('surfaces an authorization rejection as 403', async () => {
    vi.mocked(requireDocumentAccess).mockRejectedValueOnce(
      new HttpError(403, 'Insufficient permissions'),
    );

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/history`,
    );

    expect(response.status).toBe(403);
    expect(vi.mocked(listTreeHistory)).not.toHaveBeenCalled();
  });

  it('returns one recorded version for the owner', async () => {
    const detail: TreeVersionDetail = {
      treeVersion: 12,
      source: 'mutation',
      actor: {id: 'actor-1', name: 'Owner'},
      createdAt: '2026-12-08T00:00:00.000Z',
      snapshot: {
        schema: 1,
        rootId: ROOT_ID,
        nodes: [
          {
            id: ROOT_ID,
            parentId: null,
            position: 0,
            kind: 'section',
            label: 'Agreement',
            contentDocumentId: 'content-root',
            acl: {},
          },
        ],
      },
      diff: {
        added: [], removed: [], moved: [], renamed: [], contentChanged: [],
        templateChanged: false, policyChanged: [], capabilitiesChanged: [],
      },
    };
    vi.mocked(loadTreeVersionDetail).mockResolvedValue(detail);

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/versions/12`,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(detail);
    expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'owner',
    );
    expect(vi.mocked(loadTreeVersionDetail)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      version: 12,
    });
  });

  it('returns 404 TreeVersionNotFound when the version is not recorded', async () => {
    vi.mocked(loadTreeVersionDetail).mockResolvedValue(null);

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/versions/12`,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      code: 'TreeVersionNotFound',
    });
    expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'owner',
    );
  });

  it.each(['abc', '1.5', '0', '-3'])(
    'rejects an invalid version path before loading: %s',
    async (version) => {
      const response = await request(
        `/api/documents/${DOCUMENT_ID}/tree/versions/${version}`,
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
      expect(vi.mocked(loadTreeVersionDetail)).not.toHaveBeenCalled();
    },
  );
});

describe('tree restore route', () => {
  it('restores a version with If-Match and forwards the parsed base version', async () => {
    vi.mocked(restoreTreeVersion).mockResolvedValue({
      treeVersion: 44,
      restoredFrom: 7,
      noop: false,
    });

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"tree-43"',
        },
        body: JSON.stringify({version: 7}),
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      treeVersion: 44,
      restoredFrom: 7,
      noop: false,
    });
    expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'owner',
    );
    expect(vi.mocked(restoreTreeVersion)).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      version: 7,
      baseVersion: 43,
      actor: {id: 'actor-1', name: 'Owner'},
      claims: {role: 'owner', scope: 'tree-wide', binding: {}},
      bus,
    });
  });

  it('requires an If-Match tree version before restoring', async () => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({version: 7}),
      },
    );

    expect(response.status).toBe(428);
    expect(await response.json()).toMatchObject({
      code: 'TreeVersionRequired',
    });
    expect(vi.mocked(restoreTreeVersion)).not.toHaveBeenCalled();
  });

  it('rejects a malformed If-Match with 428', async () => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"v43"',
        },
        body: JSON.stringify({version: 7}),
      },
    );

    expect(response.status).toBe(428);
    expect(await response.json()).toMatchObject({
      code: 'TreeVersionRequired',
    });
    expect(vi.mocked(restoreTreeVersion)).not.toHaveBeenCalled();
  });

  it.each([['7'], [1.5], [0], [-1], ['abc']])(
    'rejects an invalid restore target version: %s',
    async (version) => {
      const response = await request(
        `/api/documents/${DOCUMENT_ID}/tree/restore`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': '"tree-43"',
          },
          body: JSON.stringify({version}),
        },
      );

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
      expect(vi.mocked(restoreTreeVersion)).not.toHaveBeenCalled();
    },
  );

  it('rejects a missing restore target version with 422', async () => {
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"tree-43"',
        },
        body: JSON.stringify({}),
      },
    );

    expect(response.status).toBe(422);
    expect(vi.mocked(restoreTreeVersion)).not.toHaveBeenCalled();
  });

  it('surfaces an authorization rejection as 403', async () => {
    vi.mocked(requireDocumentAccess).mockRejectedValueOnce(
      new HttpError(403, 'Insufficient permissions'),
    );

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/tree/restore`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': '"tree-43"',
        },
        body: JSON.stringify({version: 7}),
      },
    );

    expect(response.status).toBe(403);
    expect(vi.mocked(restoreTreeVersion)).not.toHaveBeenCalled();
  });
});
