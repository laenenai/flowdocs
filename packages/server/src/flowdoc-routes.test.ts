import http, {type Server} from 'node:http';

import express from 'express';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

import {env} from './env.js';
import {FlowdocError} from './flowdoc/errors.js';
import type {FlowdocManifest} from './flowdoc/types.js';
import {mountFlowdocRoutes} from './flowdoc-routes.js';
import {HttpError} from './types.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR = {color: '#2563eb', id: 'u1', name: 'Ada'};

function manifest(profile: 'archive' | 'content' = 'content'): FlowdocManifest {
  return {
    assets: [],
    checksumAlgorithm: 'sha256',
    checksums: {},
    comments: {count: 0, file: null, included: false},
    features: {
      blockIds: false,
      comments: false,
      history: false,
      hostAnchors: false,
      images: false,
      sealedBlocks: false,
    },
    format: 'flowdoc',
    formatVersion: 1,
    history: {file: null, included: false, versions: 0},
    lexicalVersion: '0.54.0',
    nodeTypes: [],
    profile,
    requiredFeatures: [],
    source: {
      bucket: 'acme',
      createdAt: '2026-12-05T00:00:00.000Z',
      documentId: DOCUMENT_ID,
      exportedAt: '2026-12-05T00:00:00.000Z',
      exportedBy: ACTOR,
      key: 'contracts/msa',
      revision: 7,
      revisionSource: 'history',
      title: 'MSA',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    warnings: [],
  };
}

const mocks = vi.hoisted(() => ({
  acquireFlowdocLease: vi.fn(),
  exportFlowdoc: vi.fn(),
  getBucket: vi.fn(),
  importFlowdoc: vi.fn(),
  lookupDocument: vi.fn(),
  query: vi.fn(),
  recordFlowdocTransfer: vi.fn(),
  releaseFlowdocLease: vi.fn(),
  requireDocumentAccess: vi.fn(),
  resolveScopeAccess: vi.fn(),
}));

vi.mock('./flowdoc/export-service.js', () => ({
  exportFlowdoc: mocks.exportFlowdoc,
}));
vi.mock('./flowdoc/import-service.js', () => ({
  importFlowdoc: mocks.importFlowdoc,
}));
vi.mock('./flowdoc/audit-db.js', () => ({
  recordFlowdocTransfer: mocks.recordFlowdocTransfer,
}));
vi.mock('./flowdoc/concurrency.js', () => ({
  acquireFlowdocLease: mocks.acquireFlowdocLease,
  releaseFlowdocLease: mocks.releaseFlowdocLease,
}));
vi.mock('./db-pool.js', () => ({pool: {query: mocks.query}}));
vi.mock('./auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth.js')>()),
  requireDocumentAccess: mocks.requireDocumentAccess,
  resolveScopeAccess: mocks.resolveScopeAccess,
}));
vi.mock('./buckets-db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./buckets-db.js')>()),
  getBucket: mocks.getBucket,
  lookupDocument: mocks.lookupDocument,
}));

function ownerScope() {
  return {
    actor: ACTOR,
    admin: false,
    bucket: 'acme',
    documentId: undefined,
    prefix: 'contracts/',
    role: 'owner' as const,
    service: false,
    wildcard: false,
  };
}

function exportResult() {
  return {
    bytes: Buffer.from('PK'),
    filename: 'document.flowdoc',
    manifest: manifest(),
  };
}

function importResult() {
  return {
    document: {
      address: 'acme/contracts/msa',
      bucket: 'acme',
      createdAt: '2026-12-05T00:00:00.000Z',
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      key: 'contracts/msa',
      title: 'MSA',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    manifest: manifest('archive'),
    warnings: [],
  };
}

type TestServer = {baseUrl: string; server: Server};

async function startServer(): Promise<TestServer> {
  const app = express();
  mountFlowdocRoutes(app, {history: {flush: vi.fn()} as never});
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  return {baseUrl: `http://127.0.0.1:${address.port}`, server};
}

async function stopServer({server}: TestServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function exportPath(query = 'profile=content'): string {
  return `/api/documents/${DOCUMENT_ID}/export${query === '' ? '' : `?${query}`}`;
}

function zipForm(key = 'contracts/msa'): FormData {
  const form = new FormData();
  form.set('file', new Blob([Buffer.from('PK')], {type: 'application/zip'}), 'doc.flowdoc');
  form.set('key', key);
  return form;
}

async function postImport(
  baseUrl: string,
  form: FormData,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${baseUrl}/api/buckets/acme/documents/import`, {
    body: form,
    headers,
    method: 'POST',
  });
}

function multipartBody(fileBytes: Buffer, extraFields = ''): {body: Buffer; contentType: string} {
  const boundary = 'flowdoc-test-boundary';
  return {
    body: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="doc.flowdoc"\r\nContent-Type: application/zip\r\n\r\n`,
      ),
      fileBytes,
      Buffer.from(`\r\n${extraFields}--${boundary}--\r\n`),
    ]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function rawImport(
  baseUrl: string,
  body: Buffer,
  contentType: string,
): Promise<{body: Record<string, unknown>; status: number; headers: http.IncomingHttpHeaders}> {
  const url = new URL('/api/buckets/acme/documents/import', baseUrl);
  return new Promise((resolve, reject) => {
    const request = http.request(
      url,
      {headers: {'content-type': contentType}, method: 'POST'},
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
            headers: response.headers,
            status: response.statusCode ?? 0,
          });
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

describe('FlowDoc HTTP routes', () => {
  let testServer: TestServer;
  const originalLimits = {...env.FLOWDOC_LIMITS};

  beforeAll(async () => {
    Object.assign(env.FLOWDOC_LIMITS, {
      exportConcurrency: 1,
      importConcurrency: 1,
      maxBytes: 64,
      maxRequestDurationMs: 60_000,
    });
    testServer = await startServer();
  });

  afterAll(async () => {
    await stopServer(testServer);
    Object.assign(env.FLOWDOC_LIMITS, originalLimits);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    let leaseSequence = 0;
    mocks.acquireFlowdocLease.mockImplementation(async ({direction}) => {
      leaseSequence += 1;
      return `${direction}-lease-${leaseSequence}`;
    });
    mocks.releaseFlowdocLease.mockResolvedValue(undefined);
    mocks.exportFlowdoc.mockImplementation(async () => exportResult());
    mocks.importFlowdoc.mockImplementation(async () => importResult());
    mocks.getBucket.mockImplementation(async (name: string) =>
      name === 'acme' ? {createdAt: '2026-12-05T00:00:00.000Z', name} : null,
    );
    mocks.lookupDocument.mockResolvedValue(null);
    mocks.query.mockResolvedValue({rows: [{count: 0, oldest: null}]});
    mocks.recordFlowdocTransfer.mockResolvedValue(undefined);
    mocks.requireDocumentAccess.mockResolvedValue(ownerScope());
    mocks.resolveScopeAccess.mockResolvedValue(ownerScope());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports a ZIP with all documented headers and no cache or range metadata', async () => {
    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('content-length')).toBe('2');
    expect(response.headers.get('content-disposition')).toBe(
      "attachment; filename=\"document.flowdoc\"; filename*=UTF-8''document.flowdoc",
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-flowdoc-format-version')).toBe('1');
    expect(response.headers.get('x-flowdoc-profile')).toBe('content');
    expect(response.headers.get('x-flowdoc-revision')).toBe('7');
    expect(response.headers.get('etag')).toBeNull();
    expect(response.headers.get('accept-ranges')).toBeNull();
    expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from('PK'));
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'read',
    );
    expect(mocks.exportFlowdoc).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      expect.objectContaining({includeHistory: false, profile: 'content'}),
      ACTOR,
    );
  });

  it('uses a shared export lease and releases it exactly once on success', async () => {
    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);

    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(mocks.acquireFlowdocLease).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'export',
        limit: 1,
        ttlMs: 90_000,
      }),
    );
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledWith(
      'export',
      'export-lease-1',
    );
  });

  it('returns 503 with Retry-After when the shared database limit is full', async () => {
    mocks.acquireFlowdocLease.mockResolvedValueOnce(null);

    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('5');
    expect((await response.json()).code).toBe('ServiceUnavailable');
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();
    expect(mocks.releaseFlowdocLease).not.toHaveBeenCalled();

    const next = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(next.status).toBe(200);
    await next.arrayBuffer();
  });

  it('releases a shared lease exactly once when the service fails', async () => {
    mocks.exportFlowdoc.mockRejectedValueOnce(new Error('export failed'));

    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(response.status).toBe(500);
    await response.json();
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledWith(
      'export',
      'export-lease-1',
    );
  });

  it('sanitizes the ASCII filename and RFC 5987 encoding', async () => {
    mocks.exportFlowdoc.mockResolvedValue({
      ...exportResult(),
      filename: 'résumé "final".flowdoc',
    });

    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      "attachment; filename=\"r_sum___final_.flowdoc\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.flowdoc",
    );
  });

  it('uses owner authorization for archive exports and writes an empty null revision', async () => {
    const archive = manifest('archive');
    archive.source.revision = null;
    mocks.exportFlowdoc.mockResolvedValue({...exportResult(), manifest: archive});

    const response = await fetch(`${testServer.baseUrl}${exportPath('includeHistory=true')}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-flowdoc-revision')).toBe('');
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'owner',
    );
    expect(mocks.exportFlowdoc).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      expect.objectContaining({includeHistory: true, profile: 'archive'}),
      ACTOR,
    );
  });

  it('lets a read-only actor export content but not archive', async () => {
    mocks.requireDocumentAccess.mockImplementation(async (_req, _id, capability) => {
      if (capability === 'owner') {
        throw new HttpError(403, 'Insufficient permissions');
      }
      return ownerScope();
    });

    const denied = await fetch(`${testServer.baseUrl}${exportPath('profile=archive')}`);
    expect(denied.status).toBe(403);
    expect((await denied.json()).code).toBe('AccessDenied');
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();

    const allowed = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(allowed.status).toBe(200);
    expect(mocks.exportFlowdoc).toHaveBeenCalledOnce();
  });

  it('preserves coded 403 and 404 authorization errors', async () => {
    const errors = [
      new HttpError(403, 'Explicit denial', 'CustomForbidden'),
      new HttpError(404, 'Explicit absence', 'CustomMissing'),
    ];
    for (const error of errors) {
      mocks.requireDocumentAccess.mockRejectedValueOnce(error);
      const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
      expect(response.status).toBe(error.status);
      expect((await response.json()).code).toBe(error.code);
    }
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();
  });

  it('returns 400 InvalidKey for a malformed export document ID', async () => {
    const response = await fetch(
      `${testServer.baseUrl}/api/documents/not-a-uuid/export?profile=content`,
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('InvalidKey');
    expect(mocks.requireDocumentAccess).not.toHaveBeenCalled();
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();
  });

  it('returns 400 for content + includeHistory before calling the service', async () => {
    const response = await fetch(
      `${testServer.baseUrl}${exportPath('profile=content&includeHistory=true')}`,
    );
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe('InvalidProfileOption');
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();
  });

  it('denies the 31st export in an hour, sets Retry-After, and awaits its audit', async () => {
    mocks.query.mockResolvedValue({
      rows: [{count: 30, oldest: new Date(Date.now() - 60_000)}],
    });

    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(response.status).toBe(429);
    expect((await response.json()).code).toBe('RateLimited');
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(3500);
    expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(3600);
    expect(mocks.exportFlowdoc).not.toHaveBeenCalled();
    expect(mocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'u1',
        direction: 'export',
        errorCode: 'RateLimited',
        includeHistory: false,
        profile: 'content',
        status: 'denied',
      }),
    );
    expect(mocks.query.mock.calls[0]?.[0]).toContain("error_code = 'RateLimited'");
  });

  it('fails closed if the quota-denial audit cannot be written', async () => {
    mocks.query.mockResolvedValue({
      rows: [{count: 30, oldest: new Date(Date.now() - 60_000)}],
    });
    mocks.recordFlowdocTransfer.mockRejectedValue(new Error('secret SQL failure'));

    const response = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      code: 'InternalError',
      error: 'Internal server error',
    });
  });

  it('returns 503 with Retry-After when the export queue wait times out', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.exportFlowdoc.mockImplementationOnce(async () => {
      await blocked;
      return exportResult();
    });
    const first = fetch(`${testServer.baseUrl}${exportPath()}`);
    while (mocks.exportFlowdoc.mock.calls.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    vi.useFakeTimers({toFake: ['clearTimeout', 'setTimeout']});
    const second = fetch(`${testServer.baseUrl}${exportPath()}`);
    while (mocks.query.mock.calls.length < 2) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(30_000);
    const queued = await second;
    expect(queued.status).toBe(503);
    expect(queued.headers.get('retry-after')).toBe('5');
    expect((await queued.json()).code).toBe('ServiceUnavailable');
    expect(mocks.exportFlowdoc).toHaveBeenCalledOnce();

    release();
    expect((await first).status).toBe(200);
    vi.useRealTimers();
  });

  it('imports one multipart file with defaults and returns 201', async () => {
    const response = await postImport(testServer.baseUrl, zipForm());

    expect(response.status).toBe(201);
    expect((await response.json()).document.id).toBe(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    );
    expect(mocks.importFlowdoc).toHaveBeenCalledWith(
      Buffer.from('PK'),
      expect.objectContaining({
        allocateKey: expect.any(Function),
        bucket: 'acme',
        includeHistory: true,
        key: 'contracts/msa',
        mode: 'new',
      }),
      ACTOR,
    );
  });

  it('passes validated idempotency and request IDs to the import service', async () => {
    const response = await postImport(testServer.baseUrl, zipForm(), {
      'idempotency-key': 'import:batch_1.2026-12-05',
      'x-request-id': 'req:01_ABC.xyz',
    });

    expect(response.status).toBe(201);
    expect(mocks.importFlowdoc).toHaveBeenCalledWith(
      Buffer.from('PK'),
      expect.objectContaining({
        idempotencyKey: 'import:batch_1.2026-12-05',
        requestId: 'req:01_ABC.xyz',
      }),
      ACTOR,
    );
  });

  it('generates a request ID when X-Request-Id is missing or unsafe', async () => {
    const headerCases: Array<Record<string, string>> = [
      {},
      {'x-request-id': 'not safe/request'},
    ];
    for (const headers of headerCases) {
      mocks.importFlowdoc.mockClear();
      const response = await postImport(testServer.baseUrl, zipForm(), headers);
      expect(response.status).toBe(201);
      const options = mocks.importFlowdoc.mock.calls[0]?.[1];
      expect(options.requestId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
    }
  });

  it.each(['', 'contains space', 'bad/value', 'x'.repeat(129)])(
    'rejects invalid Idempotency-Key %j before reading the body',
    async (idempotencyKey) => {
      const response = await postImport(testServer.baseUrl, zipForm(), {
        'idempotency-key': idempotencyKey,
      });
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body).toEqual({code: 'InvalidKey', error: 'Invalid Idempotency-Key header'});
      expect(mocks.query).not.toHaveBeenCalled();
      expect(mocks.importFlowdoc).not.toHaveBeenCalled();
    },
  );

  it('maps a service idempotency conflict to 409', async () => {
    mocks.importFlowdoc.mockRejectedValueOnce(
      new FlowdocError(409, 'KeyAlreadyExists', 'Idempotency replay conflict'),
    );
    const response = await postImport(testServer.baseUrl, zipForm(), {
      'idempotency-key': 'import:duplicate-1',
      'x-request-id': 'request:duplicate-1',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: 'KeyAlreadyExists',
      error: 'Idempotency replay conflict',
    });
  });

  it('authorizes the bucket before reading multipart or checking quota', async () => {
    mocks.resolveScopeAccess.mockRejectedValue(
      new FlowdocError(403, 'AccessDenied', 'Access denied'),
    );

    const response = await postImport(testServer.baseUrl, zipForm());
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('AccessDenied');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('rejects document claims and unknown buckets before reading multipart', async () => {
    mocks.resolveScopeAccess.mockResolvedValue({...ownerScope(), documentId: DOCUMENT_ID});
    const documentClaim = await postImport(testServer.baseUrl, zipForm());
    expect(documentClaim.status).toBe(403);
    expect(mocks.query).not.toHaveBeenCalled();

    mocks.resolveScopeAccess.mockResolvedValue(ownerScope());
    mocks.getBucket.mockResolvedValue(null);
    const missing = await postImport(testServer.baseUrl, zipForm());
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe('NoSuchBucket');
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('denies and audits the 11th import before reading the upload body', async () => {
    mocks.query.mockResolvedValue({
      rows: [{count: 10, oldest: new Date(Date.now() - 60_000)}],
    });

    const response = await postImport(testServer.baseUrl, zipForm());
    expect(response.status).toBe(429);
    expect((await response.json()).code).toBe('RateLimited');
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(3500);
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
    expect(mocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'u1',
        bucket: 'acme',
        direction: 'import',
        errorCode: 'RateLimited',
        key: null,
        status: 'denied',
      }),
    );
  });

  it('rejects replace, merge, and missing files with revised error codes', async () => {
    for (const mode of ['replace', 'merge']) {
      const form = zipForm();
      form.set('mode', mode);
      const response = await postImport(testServer.baseUrl, form);
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe('UnsupportedImportMode');
    }

    const missing = await postImport(testServer.baseUrl, new FormData());
    expect(missing.status).toBe(400);
    expect((await missing.json()).code).toBe('MissingFile');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('rejects duplicate and unexpected file parts as invalid multipart', async () => {
    const duplicate = new FormData();
    duplicate.append('file', new Blob([Buffer.from('PK')]), 'a.flowdoc');
    duplicate.append('file', new Blob([Buffer.from('PK')]), 'b.flowdoc');
    const duplicateResponse = await postImport(testServer.baseUrl, duplicate);
    expect(duplicateResponse.status).toBe(400);
    expect((await duplicateResponse.json()).code).toBe('InvalidMultipart');

    const unexpected = new FormData();
    unexpected.set('other', new Blob([Buffer.from('PK')]), 'a.flowdoc');
    const unexpectedResponse = await postImport(testServer.baseUrl, unexpected);
    expect(unexpectedResponse.status).toBe(400);
    expect((await unexpectedResponse.json()).code).toBe('InvalidMultipart');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('maps a missing multipart field name to InvalidMultipart', async () => {
    const boundary = 'flowdoc-test-boundary';
    const body = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; filename="doc.flowdoc"\r\nContent-Type: application/zip\r\n\r\nPK\r\n--${boundary}--\r\n`,
    );
    const response = await rawImport(
      testServer.baseUrl,
      body,
      `multipart/form-data; boundary=${boundary}`,
    );
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('InvalidMultipart');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('enforces multipart field count and field size limits', async () => {
    const manyFields = zipForm();
    for (let index = 0; index < 9; index += 1) {
      manyFields.set(`extra${index}`, 'x');
    }
    const countResponse = await postImport(testServer.baseUrl, manyFields);
    expect(countResponse.status).toBe(400);
    expect((await countResponse.json()).code).toBe('InvalidMultipart');

    const largeField = zipForm();
    largeField.set('title', 'x'.repeat(4097));
    const sizeResponse = await postImport(testServer.baseUrl, largeField);
    expect(sizeResponse.status).toBe(400);
    expect((await sizeResponse.json()).code).toBe('InvalidMultipart');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('enforces the file limit while streaming without trusting Content-Length', async () => {
    const {body, contentType} = multipartBody(Buffer.alloc(65, 1));
    const response = await rawImport(testServer.baseUrl, body, contentType);

    expect(response.status).toBe(413);
    expect(response.body.code).toBe('PayloadTooLarge');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('rejects an explicit key outside the token prefix', async () => {
    const response = await postImport(testServer.baseUrl, zipForm('private/msa'));
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe('AccessDenied');
    expect(mocks.importFlowdoc).not.toHaveBeenCalled();
  });

  it('maps FlowdocError failures and hides unknown error details', async () => {
    mocks.importFlowdoc.mockRejectedValueOnce(
      new FlowdocError(409, 'KeyAlreadyExists', 'Key already exists'),
    );
    const conflict = await postImport(testServer.baseUrl, zipForm());
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).code).toBe('KeyAlreadyExists');

    mocks.exportFlowdoc.mockRejectedValueOnce(new Error('SELECT secret FROM /private/path'));
    const failure = await fetch(`${testServer.baseUrl}${exportPath()}`);
    expect(failure.status).toBe(500);
    expect(await failure.json()).toEqual({
      code: 'InternalError',
      error: 'Internal server error',
    });
  });

  it('releases the lease once on client abort and never writes a late response', async () => {
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.exportFlowdoc.mockImplementationOnce(async () => {
      await blocked;
      return exportResult();
    });
    let responded = false;
    const request = http.get(
      `${testServer.baseUrl}${exportPath()}`,
      () => {
        responded = true;
      },
    );
    request.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => request.once('close', resolve));
    while (mocks.exportFlowdoc.mock.calls.length === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    request.destroy();
    await closed;
    await vi.waitFor(() => {
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
    });
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledWith(
      'export',
      'export-lease-1',
    );

    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(responded).toBe(false);
    expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
  });

  it('enforces a wall-clock deadline, aborts the service, and releases the lease', async () => {
    const originalDuration = env.FLOWDOC_LIMITS.maxRequestDurationMs;
    env.FLOWDOC_LIMITS.maxRequestDurationMs = 1000;
    const shortServer = await startServer();
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mocks.exportFlowdoc.mockImplementationOnce(async () => {
      await blocked;
      return exportResult();
    });
    let responded = false;
    try {
      vi.useFakeTimers({toFake: ['clearTimeout', 'setTimeout']});
      const request = http.get(
        `${shortServer.baseUrl}${exportPath()}`,
        () => {
          responded = true;
        },
      );
      request.on('error', () => undefined);
      const closed = new Promise<void>((resolve) => request.once('close', resolve));
      while (mocks.exportFlowdoc.mock.calls.length === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      await vi.advanceTimersByTimeAsync(1000);
      await closed;
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledWith(
        'export',
        'export-lease-1',
      );
      const signal = mocks.exportFlowdoc.mock.calls[0]?.[2].signal as AbortSignal;
      expect(signal.aborted).toBe(true);

      finish();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(responded).toBe(false);
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      vi.useRealTimers();
      await stopServer(shortServer);
      env.FLOWDOC_LIMITS.maxRequestDurationMs = originalDuration;
    }
  });

  it('destroys timed-out uploads and releases the import slot without calling the service', async () => {
    const originalDuration = env.FLOWDOC_LIMITS.maxRequestDurationMs;
    env.FLOWDOC_LIMITS.maxRequestDurationMs = 25;
    const shortServer = await startServer();
    try {
      const url = new URL('/api/buckets/acme/documents/import', shortServer.baseUrl);
      await new Promise<void>((resolve, reject) => {
        const request = http.request(
          url,
          {
            headers: {'content-type': 'multipart/form-data; boundary=slow'},
            method: 'POST',
          },
        );
        const keepActive = setInterval(() => request.write('x'), 5);
        const finish = (): void => {
          clearInterval(keepActive);
          resolve();
        };
        request.on('error', finish);
        request.on('close', finish);
        request.write('--slow\r\nContent-Disposition: form-data; name="file"; filename="x"\r\n\r\n');
        setTimeout(() => request.destroy(), 200).unref();
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mocks.importFlowdoc).not.toHaveBeenCalled();
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(1);
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledWith(
        'import',
        'import-lease-1',
      );

      const next = await postImport(shortServer.baseUrl, zipForm());
      expect(next.status).toBe(201);
      await next.json();
      expect(mocks.importFlowdoc).toHaveBeenCalledOnce();
      expect(mocks.releaseFlowdocLease).toHaveBeenCalledTimes(2);
    } finally {
      await stopServer(shortServer);
      env.FLOWDOC_LIMITS.maxRequestDurationMs = originalDuration;
    }
  });
});
