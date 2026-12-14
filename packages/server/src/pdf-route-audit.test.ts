import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {Server} from 'node:http';
import {Worker} from 'node:worker_threads';

import {PDFDocument} from 'pdf-lib';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

import type {DocumentRole} from './auth-types.js';
import {createApi} from './api.js';
import {pool} from './db-pool.js';
import {env} from './env.js';
import {metrics} from './metrics.js';
import {mintTestToken} from './test-auth.test-helpers.js';

const actor = {id: `pdf-route-audit-${randomUUID()}`, name: 'PDF Audit Tester'};
let server: Server;
let baseUrl: string;
const documentIds: string[] = [];
const testClientListeners: Array<() => void> = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const app = createApi({} as never, {} as never, {rateLimiter: {take: async () => true}});
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No test port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  env.PDF_FEATURE_ENABLED = true;
  metrics.pdfParseFailures.reset();
  metrics.pdfWorkerCrashes.reset();
  metrics.pdfOom.reset();
});

afterEach(async () => {
  for (const remove of testClientListeners.splice(0)) remove();
  vi.restoreAllMocks();
  env.PDF_FEATURE_ENABLED = true;
  if (!TEST_DATABASE_URL) return;
  await pool.query('DELETE FROM documents WHERE id = ANY($1)', [documentIds.splice(0)]);
  await pool.query('DELETE FROM pdf_audit_events WHERE actor_id = $1', [actor.id]);
});

afterAll(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await pool.end();
});

async function token(role: DocumentRole, documentId: string): Promise<string> {
  return mintTestToken({actor, bucket: 'default', documentId, prefix: '', role});
}

async function request(
  method: string,
  documentId: string,
  suffix: string,
  role: DocumentRole,
  requestId: string,
  body?: Uint8Array | Record<string, unknown>,
): Promise<Response> {
  const binary = body instanceof Uint8Array;
  return fetch(`${baseUrl}/api/documents/${documentId}${suffix}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(role, documentId)}`,
      'x-request-id': requestId,
      ...(body === undefined ? {} : {'content-type': binary ? 'application/pdf' : 'application/json'}),
    },
    ...(body === undefined ? {} : {body: binary ? new Uint8Array(body) : JSON.stringify(body)}),
  });
}

async function makeDocument(): Promise<string> {
  const id = randomUUID();
  documentIds.push(id);
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'PDF audit routes')`,
    [id, `pdf-audit-routes/${id}`],
  );
  return id;
}

async function pdfBytes(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]);
  return pdf.save();
}

async function upload(documentId: string, requestId = 'seed-upload'): Promise<string> {
  const response = await request('POST', documentId, '/assets', 'editor', requestId, await pdfBytes());
  expect(response.status).toBe(201);
  return ((await response.json()) as {asset: {id: string}}).asset.id;
}

async function events(requestIds: string[]) {
  const rows = await pool.query<{
    document_id: string | null;
    asset_id: string | null;
    annotation_id: string | null;
    action: string;
    result: string;
    request_id: string;
  }>(
    `SELECT document_id, asset_id, annotation_id, action, result, request_id
       FROM pdf_audit_events WHERE actor_id = $1 AND request_id = ANY($2) ORDER BY id`,
    [actor.id, requestIds],
  );
  return rows.rows;
}

async function counterValue(name: string, labels: Record<string, string> = {}): Promise<number> {
  const scrape = await metrics.registry.metrics();
  const line = scrape.split('\n').find((candidate) =>
    candidate.startsWith(`${name}{`) &&
    Object.entries(labels).every(([key, value]) => candidate.includes(`${key}="${value}"`)),
  );
  return line === undefined ? 0 : Number(line.slice(line.lastIndexOf(' ') + 1));
}

/** Fail one audit insert through either the pool or a transaction client. */
function failNextPdfAuditInsert(): void {
  let failed = false;
  const fail = (text: unknown): boolean => {
    if (!failed && typeof text === 'string' && text.includes('INSERT INTO pdf_audit_events')) {
      failed = true;
      return true;
    }
    return false;
  };
  const originalPoolQuery = pool.query.bind(pool);
  vi.spyOn(pool, 'query').mockImplementation(((text: unknown, ...values: unknown[]) => {
    if (fail(text)) return Promise.reject(new Error('injected audit insert failure'));
    return originalPoolQuery(text as string, values[0] as any[] | undefined);
  }) as typeof pool.query);
  const onAcquire = (client: import('pg').PoolClient): void => {
    const originalClientQuery = client.query.bind(client);
    client.query = ((text: unknown, ...values: unknown[]) => {
      if (fail(text)) return Promise.reject(new Error('injected audit insert failure'));
      // Pool.query uses the client's callback overload internally. Preserve
      // all arguments or its callback never runs and the client never releases.
      return (originalClientQuery as unknown as (...args: unknown[]) => unknown)(text, ...values);
    }) as typeof client.query;
  };
  pool.on('acquire', onAcquire);
  testClientListeners.push(() => pool.off('acquire', onAcquire));
}

function annotationBody(page = 0): Record<string, unknown> {
  return {
    page,
    kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]},
    quote: 'private selected quote',
    style: {color: '#ffff00'},
  };
}

describe.skipIf(!TEST_DATABASE_URL)('PDF route audit hooks', () => {
  it('records upload, download, and every annotation mutation success with only ids', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId, 'route-upload-success');
    const downloaded = await request('GET', documentId, `/assets/${assetId}`, 'viewer', 'route-download-success');
    expect(downloaded.status).toBe(200);
    await downloaded.arrayBuffer();

    const created = await request('POST', documentId, `/assets/${assetId}/annotations`, 'editor', 'route-create-success', annotationBody());
    expect(created.status).toBe(201);
    const annotation = (await created.json()) as {id: string};
    const updated = await request('PATCH', documentId, `/assets/${assetId}/annotations/${annotation.id}`, 'editor', 'route-update-success', {quote: 'revised private quote'});
    expect(updated.status).toBe(200);
    const deleted = await request('DELETE', documentId, `/assets/${assetId}/annotations/${annotation.id}`, 'editor', 'route-delete-success');
    expect(deleted.status).toBe(204);

    expect(await events([
      'route-upload-success', 'route-download-success', 'route-create-success',
      'route-update-success', 'route-delete-success',
    ])).toEqual([
      expect.objectContaining({document_id: documentId, asset_id: assetId, action: 'upload', result: 'success', request_id: 'route-upload-success'}),
      expect.objectContaining({document_id: documentId, asset_id: assetId, action: 'download', result: 'success', request_id: 'route-download-success'}),
      expect.objectContaining({document_id: documentId, asset_id: assetId, annotation_id: annotation.id, action: 'annotation.create', result: 'success', request_id: 'route-create-success'}),
      expect.objectContaining({document_id: documentId, asset_id: assetId, annotation_id: annotation.id, action: 'annotation.update', result: 'success', request_id: 'route-update-success'}),
      expect.objectContaining({document_id: documentId, asset_id: assetId, annotation_id: annotation.id, action: 'annotation.delete', result: 'success', request_id: 'route-delete-success'}),
    ]);
  });

  it('records bad payloads as action failures and flag denials as feature.denied/denied', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId);
    const malformed = await request('POST', documentId, '/assets', 'editor', 'route-upload-failure', new TextEncoder().encode('%PDF-1.7\nnot a pdf'));
    expect(malformed.status).toBe(415);
    expect(await counterValue('flowdoc_pdf_parse_failures_total', {reason: 'malformed'})).toBe(1);

    env.PDF_FEATURE_ENABLED = false;
    const deniedUpload = await request('POST', documentId, '/assets', 'editor', 'route-upload-denied', await pdfBytes());
    expect(deniedUpload.status).toBe(503);
    const deniedCreate = await request('POST', documentId, `/assets/${assetId}/annotations`, 'editor', 'route-create-denied', annotationBody());
    expect(deniedCreate.status).toBe(503);
    env.PDF_FEATURE_ENABLED = true;

    const invalidCreate = await request('POST', documentId, `/assets/${assetId}/annotations`, 'editor', 'route-create-failure', annotationBody(-1));
    expect(invalidCreate.status).toBe(400);
    const created = await request('POST', documentId, `/assets/${assetId}/annotations`, 'editor', 'route-create-for-failures', annotationBody());
    const annotation = (await created.json()) as {id: string};
    const invalidUpdate = await request('PATCH', documentId, `/assets/${assetId}/annotations/${annotation.id}`, 'editor', 'route-update-failure', {page: -1});
    expect(invalidUpdate.status).toBe(400);
    const missingDelete = await request('DELETE', documentId, `/assets/${assetId}/annotations/missing-annotation`, 'editor', 'route-delete-failure');
    expect(missingDelete.status).toBe(404);

    expect(await events([
      'route-upload-failure', 'route-upload-denied', 'route-create-denied',
      'route-create-failure', 'route-update-failure', 'route-delete-failure',
    ])).toEqual([
      expect.objectContaining({action: 'upload', result: 'failure', request_id: 'route-upload-failure', asset_id: null}),
      expect.objectContaining({action: 'feature.denied', result: 'denied', request_id: 'route-upload-denied', asset_id: null}),
      expect.objectContaining({action: 'feature.denied', result: 'denied', request_id: 'route-create-denied', asset_id: assetId}),
      expect.objectContaining({action: 'annotation.create', result: 'failure', request_id: 'route-create-failure'}),
      expect.objectContaining({action: 'annotation.update', result: 'failure', request_id: 'route-update-failure', annotation_id: annotation.id}),
      expect.objectContaining({action: 'annotation.delete', result: 'failure', request_id: 'route-delete-failure', annotation_id: 'missing-annotation'}),
    ]);
  });

  it('records a server parse worker crash against the upload document', async () => {
    const documentId = await makeDocument();
    const original = Worker.prototype.postMessage;
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, ...args: Parameters<Worker['postMessage']>) {
      original.apply(this, args);
      void this.terminate();
    });

    const response = await request('POST', documentId, '/assets', 'editor', 'route-worker-failure', await pdfBytes());

    expect(response.status).toBe(500);
    expect(await counterValue('flowdoc_pdf_parse_failures_total', {reason: 'worker'})).toBe(1);
    expect(await counterValue('flowdoc_pdf_worker_crashes_total', {kind: 'exit'})).toBe(1);
    expect(await events(['route-worker-failure'])).toEqual([
      expect.objectContaining({document_id: documentId, asset_id: null, action: 'worker.failure', result: 'failure', request_id: 'route-worker-failure'}),
    ]);
  });

  it('compensates an uploaded PDF when its success audit insert fails', async () => {
    const documentId = await makeDocument();
    failNextPdfAuditInsert();

    const response = await request(
      'POST', documentId, '/assets', 'editor', 'route-upload-audit-failure', await pdfBytes(),
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.status).not.toBe(201);
    const stored = await pool.query<{count: number}>(
      `SELECT count(*)::int AS count FROM document_assets
        WHERE document_id = $1 AND deleted_at IS NULL`,
      [documentId],
    );
    expect(stored.rows[0]?.count).toBe(0);
  });

  it('rolls back an annotation create when its success audit insert fails', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId);
    failNextPdfAuditInsert();

    const response = await request(
      'POST', documentId, `/assets/${assetId}/annotations`, 'editor',
      'route-create-audit-failure', annotationBody(),
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    const stored = await pool.query<{count: number}>(
      'SELECT count(*)::int AS count FROM pdf_annotations WHERE document_id = $1',
      [documentId],
    );
    expect(stored.rows[0]?.count).toBe(0);
  });

  it('rolls back an annotation update when its success audit insert fails', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId);
    const created = await request(
      'POST', documentId, `/assets/${assetId}/annotations`, 'editor',
      'route-update-audit-seed', annotationBody(),
    );
    const annotation = (await created.json()) as {id: string};
    failNextPdfAuditInsert();

    const response = await request(
      'PATCH', documentId, `/assets/${assetId}/annotations/${annotation.id}`, 'editor',
      'route-update-audit-failure', {quote: 'must not persist'},
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    const stored = await pool.query<{quote: string}>(
      'SELECT quote FROM pdf_annotations WHERE id = $1',
      [annotation.id],
    );
    expect(stored.rows[0]?.quote).toBe('private selected quote');
  });

  it('rolls back an annotation delete when its success audit insert fails', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId);
    const created = await request(
      'POST', documentId, `/assets/${assetId}/annotations`, 'editor',
      'route-delete-audit-seed', annotationBody(),
    );
    const annotation = (await created.json()) as {id: string};
    failNextPdfAuditInsert();

    const response = await request(
      'DELETE', documentId, `/assets/${assetId}/annotations/${annotation.id}`,
      'editor', 'route-delete-audit-failure',
    );

    expect(response.status).toBeGreaterThanOrEqual(500);
    const stored = await pool.query<{deleted_at: Date | null}>(
      'SELECT deleted_at FROM pdf_annotations WHERE id = $1',
      [annotation.id],
    );
    expect(stored.rows[0]?.deleted_at).toBeNull();
  });

  it('keeps a PDF download readable when its best-effort audit insert fails', async () => {
    const documentId = await makeDocument();
    const assetId = await upload(documentId);
    metrics.pdfAuditFailures.reset();
    const originalQuery = pool.query.bind(pool);
    vi.spyOn(pool, 'query').mockImplementation(((text: unknown, ...values: unknown[]) => {
      if (typeof text === 'string' && text.includes('INSERT INTO pdf_audit_events')) {
        return Promise.reject(new Error('audit database offline'));
      }
      return originalQuery(text as string, values[0] as any[] | undefined);
    }) as typeof pool.query);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const response = await request('GET', documentId, `/assets/${assetId}`, 'viewer', 'route-audit-best-effort');

    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0);
    expect(await metrics.registry.metrics()).toMatch(/flowdoc_pdf_audit_failures_total\{[^}]*\} 1(?:\.\d+)?/);
  });
});
