import express, {type NextFunction, type Request} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({requireDocumentAccess: vi.fn()}));
vi.mock('../db.js', () => ({getDocumentLocation: vi.fn()}));
vi.mock('./authoring.js', () => ({
  addTreeNode: vi.fn(), renameTreeNode: vi.fn(), removeTreeNode: vi.fn(),
  renameSectionTitle: vi.fn(), findSectionNodeByContentDocument: vi.fn(),
}));
vi.mock('./move.js', () => ({moveNode: vi.fn()}));

import {requireDocumentAccess} from '../auth.js';
import {getDocumentLocation} from '../db.js';
import {HttpError} from '../types.js';
import {
  addTreeNode, findSectionNodeByContentDocument, removeTreeNode, renameSectionTitle, renameTreeNode,
} from './authoring.js';
import {mountTreeAuthoringRoutes} from './authoring-routes.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import type {VisibleTreeNode} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const CONTENT_ID = '99999999-9999-4999-8999-999999999999';
const ROOT_ID = 'root-node';
const NODE_ID = 'child-node';
const bus = new MemoryTreeEventBus();
const NODE: VisibleTreeNode = {
  id: NODE_ID, parentId: ROOT_ID, position: 0, kind: 'section', label: 'Section',
  contentDocumentId: 'content-id', content: {kind: 'document'},
  placementKey: null, sectionTypeKey: 'document',
};
let server: ReturnType<express.Express['listen']>;
let baseUrl = '';

function errorHandler(error: unknown, _req: Request, res: express.Response, _next: NextFunction): void {
  if (error instanceof HttpError) {
    res.status(error.status).json({
      error: error.message, code: error.code,
      ...(error.details === undefined ? {} : {details: error.details}),
    });
    return;
  }
  res.status(500).json({error: 'internal'});
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, init);
}

function mutation(path: string, method: string, body?: unknown, ifMatch = '"tree-3"'): Promise<Response> {
  return request(path, {
    method,
    headers: {
      ...(body === undefined ? {} : {'content-type': 'application/json'}),
      ...(ifMatch === '' ? {} : {'if-match': ifMatch}),
    },
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  mountTreeAuthoringRoutes(app, {bus});
  app.use(errorHandler);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No test port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

beforeEach(() => {
  vi.mocked(requireDocumentAccess).mockReset();
  vi.mocked(getDocumentLocation).mockReset();
  for (const service of [
    addTreeNode, renameTreeNode, removeTreeNode, moveNode,
    renameSectionTitle, findSectionNodeByContentDocument,
  ]) vi.mocked(service).mockReset();
  vi.mocked(requireDocumentAccess).mockResolvedValue({
    role: 'owner',
    treeGrants: [{treeId: DOCUMENT_ID, bucket: 'default', prefix: '', role: 'owner'}],
    actor: {id: 'owner-1', name: 'Owner'},
  } as never);
  vi.mocked(getDocumentLocation).mockResolvedValue({
    id: DOCUMENT_ID, bucket: 'default', key: 'agreement',
  });
});

describe('transactional tree authoring routes', () => {
  it('adds a node with 201 and forwards only normalized command fields', async () => {
    vi.mocked(addTreeNode).mockResolvedValue({treeVersion: 4, node: NODE, nodes: [NODE]});
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes`, 'POST', {
      parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null, position: 0, label: 'Custom',
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({treeVersion: 4, node: NODE, nodes: [NODE]});
    expect(addTreeNode).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID, parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null,
      position: 0, label: 'Custom', baseVersion: 3,
      actor: {id: 'owner-1', name: 'Owner'},
      claims: {role: 'owner', scope: 'tree-wide', binding: {}}, bus,
    });
  });

  it('accepts an omitted add label without manufacturing an empty label', async () => {
    vi.mocked(addTreeNode).mockResolvedValue({treeVersion: 4, node: NODE, nodes: [NODE], placementMap: {optional: NODE_ID}});
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes`, 'POST', {
      parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: 'optional', position: 8,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({placementMap: {optional: NODE_ID}});
    expect(vi.mocked(addTreeNode).mock.calls[0]?.[0]).not.toHaveProperty('label');
  });

  it('renames and removes through server-selected policy', async () => {
    vi.mocked(renameTreeNode).mockResolvedValue({treeVersion: 4, node: {...NODE, label: 'Renamed'}});
    const renamed = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, 'PATCH', {label: 'Renamed'});
    expect(renamed.status).toBe(200);
    expect(renameTreeNode).toHaveBeenCalledWith(expect.objectContaining({nodeId: NODE_ID, label: 'Renamed', baseVersion: 3}));

    vi.mocked(removeTreeNode).mockResolvedValue({
      treeVersion: 4, removal: 'promote', removedNodeIds: [NODE_ID], promotedNodeIds: ['grandchild'],
      retainedContentDocumentIds: ['content-id'],
    });
    const removed = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, 'DELETE', undefined);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({removal: 'promote', promotedNodeIds: ['grandchild']});
    expect(vi.mocked(removeTreeNode).mock.calls[0]?.[0]).not.toHaveProperty('removal');
  });

  it('keeps move input narrow and returns normalized from/to positions', async () => {
    vi.mocked(moveNode).mockResolvedValue({
      treeVersion: 4, node: NODE,
      from: {parentId: 'old-parent', position: 3}, to: {parentId: ROOT_ID, position: 0},
    });
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/move`, 'POST', {
      nodeId: NODE_ID, parentId: ROOT_ID, position: 99,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      treeVersion: 4, node: NODE,
      from: {parentId: 'old-parent', position: 3}, to: {parentId: ROOT_ID, position: 0},
    });
    expect(moveNode).toHaveBeenCalledWith(expect.objectContaining({nodeId: NODE_ID, parentId: ROOT_ID, position: 99}));
  });

  it.each([
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/nodes`, {parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null, position: 0, acl: {owner: ['manage_tree']} }],
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/nodes`, {parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null, position: 0, content: {kind: 'host'} }],
    ['PATCH', `/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, {label: 'New', role: 'owner'}],
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/move`, {nodeId: NODE_ID, parentId: ROOT_ID, position: 0, policy: {presence: 'optional'}}],
  ] as const)('rejects authority-bearing or unknown fields: %s', async (method, path, body) => {
    const response = await mutation(path, method, body);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    for (const service of [addTreeNode, renameTreeNode, moveNode]) expect(service).not.toHaveBeenCalled();
  });

  it('rejects a client-selected removal mode and all other DELETE body fields', async () => {
    for (const body of [{removal: 'subtree'}, {mode: 'promote'}, {label: 'not-empty'}]) {
      const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, 'DELETE', body);
      expect(response.status).toBe(422);
      expect(removeTreeNode).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/nodes`, {parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null, position: -1}],
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/nodes`, {parentId: ROOT_ID, sectionTypeKey: 'document', placementKey: null, position: 1.5}],
    ['POST', `/api/documents/${DOCUMENT_ID}/tree/move`, {nodeId: NODE_ID, parentId: ROOT_ID, position: '0'}],
  ] as const)('returns TreeInvalidPosition for malformed positions %#', async (method, path, body) => {
    const response = await mutation(path, method, body);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'TreeInvalidPosition'});
  });

  it.each(['', '"v3"', '3', '"tree-x"'])('requires a valid If-Match validator: %s', async (validator) => {
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, 'PATCH', {label: 'New'}, validator);
    expect(response.status).toBe(428);
    expect(await response.json()).toMatchObject({code: 'TreeVersionRequired'});
    expect(renameTreeNode).not.toHaveBeenCalled();
  });

  it('denies non-owner and scoped credentials before parsing references', async () => {
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'owner', actor: {id: 'viewer', name: 'Viewer'}, bucket: 'default', prefix: '',
      treeGrants: [{treeId: DOCUMENT_ID, bucket: 'default', prefix: '', role: 'viewer'}],
    } as never);
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes`, 'POST', {
      parentId: 'unknown-sensitive-id', sectionTypeKey: 'unknown-sensitive-type', placementKey: 'unknown', position: -1,
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(expect.objectContaining({code: 'TreeForbidden'}));
    expect(addTreeNode).not.toHaveBeenCalled();
  });

  it('returns service policy errors including exact removeReason details', async () => {
    vi.mocked(removeTreeNode).mockRejectedValue(new HttpError(
      409, 'A required descendant prevents subtree removal', 'TreeRequiredPlacementViolation',
      {removeReason: 'required-descendant'},
    ));
    const response = await mutation(`/api/documents/${DOCUMENT_ID}/tree/nodes/${NODE_ID}`, 'DELETE', undefined);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'TreeRequiredPlacementViolation', details: {removeReason: 'required-descendant'},
    });
  });
});

describe('section-title route', () => {
  const path = `/api/documents/${CONTENT_ID}/section-title`;

  beforeEach(() => {
    vi.mocked(findSectionNodeByContentDocument).mockResolvedValue({
      treeId: DOCUMENT_ID, nodeId: NODE_ID,
    });
  });

  function mockRename(): void {
    vi.mocked(renameSectionTitle).mockResolvedValue({treeVersion: 4, node: {...NODE, label: 'Café'}});
  }

  it('authorizes write on the content document and forwards the normalized title', async () => {
    mockRename();
    const response = await mutation(path, 'PATCH', {label: 'Cafe\u0301'});

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({treeVersion: 4, node: {...NODE, label: 'Café'}});
    expect(requireDocumentAccess).toHaveBeenCalledWith(expect.anything(), CONTENT_ID, 'write');
    expect(findSectionNodeByContentDocument).toHaveBeenCalledWith(CONTENT_ID);
    expect(renameSectionTitle).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      nodeId: NODE_ID,
      contentDocumentId: CONTENT_ID,
      label: 'Café',
      baseVersion: 3,
      actor: {id: 'owner-1', name: 'Owner'},
      claims: {role: 'owner', scope: 'tree-wide', binding: {}},
      bus,
    });
  });

  it('authorizes write rather than owner and selects an editor tree claim', async () => {
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'editor',
      treeGrants: [{treeId: DOCUMENT_ID, bucket: 'default', prefix: '', role: 'editor'}],
      actor: {id: 'editor-1', name: 'Editor'},
    } as never);
    mockRename();
    const response = await mutation(path, 'PATCH', {label: 'Overview'});

    expect(response.status).toBe(200);
    expect(vi.mocked(requireDocumentAccess).mock.calls[0]?.[2]).toBe('write');
    expect(renameSectionTitle).toHaveBeenCalledWith(expect.objectContaining({
      claims: {role: 'editor', scope: 'tree-wide', binding: {}},
    }));
  });

  it('selects a section-scoped grant for the authorized content document', async () => {
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'editor',
      treeGrants: [{
        treeId: DOCUMENT_ID, bucket: 'default', prefix: '', role: 'editor',
        nodeId: NODE_ID, documentId: CONTENT_ID,
      }],
      actor: {id: 'editor-1', name: 'Editor'},
    } as never);
    mockRename();
    const response = await mutation(path, 'PATCH', {label: 'Overview'});

    expect(response.status).toBe(200);
    expect(renameSectionTitle).toHaveBeenCalledWith(expect.objectContaining({
      claims: {
        role: 'editor', scope: 'section',
        binding: {nodeId: NODE_ID, documentId: CONTENT_ID},
      },
    }));
  });

  it('requires a valid If-Match header before mutating', async () => {
    const response = await mutation(path, 'PATCH', {label: 'New'}, '');
    expect(response.status).toBe(428);
    expect(await response.json()).toMatchObject({code: 'TreeVersionRequired'});
    expect(renameSectionTitle).not.toHaveBeenCalled();
  });

  it.each(['', '   ', 'bad\nlabel', 'a'.repeat(257)])(
    'rejects an invalid label without mutating: %j',
    async (label) => {
      const response = await mutation(path, 'PATCH', {label});
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
      expect(renameSectionTitle).not.toHaveBeenCalled();
    },
  );

  it('rejects unknown or authority-bearing body fields', async () => {
    const response = await mutation(path, 'PATCH', {label: 'New', role: 'owner'});
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({code: 'InvalidRequest'});
    expect(renameSectionTitle).not.toHaveBeenCalled();
  });

  it('returns 404 when the content document has no attached tree node', async () => {
    vi.mocked(findSectionNodeByContentDocument).mockResolvedValue(null);
    const response = await mutation(path, 'PATCH', {label: 'New'});
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({code: 'SectionNotFound'});
    expect(getDocumentLocation).not.toHaveBeenCalled();
    expect(renameSectionTitle).not.toHaveBeenCalled();
  });

  it('denies a caller with no selectable tree claims', async () => {
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'editor', actor: {id: 'editor-1', name: 'Editor'},
    } as never);
    const response = await mutation(path, 'PATCH', {label: 'New'});
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({code: 'TreeForbidden'});
    expect(renameSectionTitle).not.toHaveBeenCalled();
  });
});
