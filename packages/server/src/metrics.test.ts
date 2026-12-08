// HTTP coverage for the metrics endpoint and request identity. The app is
// the real `createApi` (fake Hocuspocus/history seam, dev auth) served over
// real HTTP, the same harness as dev-token-http.test.ts — only /metrics and
// /api/health are exercised, so no database or Redis is touched.

import type {Server} from 'node:http';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';

let api: typeof import('./api.js');
let metrics: typeof import('./metrics.js');
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'dev';
  process.env.ENCRYPTION_PROVIDER = 'local';
  process.env.STORAGE_PROVIDER = 'local';

  vi.resetModules();
  api = await import('./api.js');
  metrics = await import('./metrics.js');
  const app = api.createApi({} as never, {} as never);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

function get(pathname: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, init);
}

async function scrape(): Promise<string> {
  const response = await get('/metrics');
  expect(response.status).toBe(200);
  return response.text();
}

describe('GET /metrics', () => {
  it('exposes the documented metric names', async () => {
    const response = await get('/metrics');
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('flowdoc_ws_connections');
    expect(text).toContain('flowdoc_document_store_seconds');
  });

  it('serves the prometheus text format', async () => {
    const response = await get('/metrics');
    expect(response.headers.get('content-type')).toContain('text/plain');
  });

  it('exposes the fixed metrics registry interface', () => {
    // The registry is the single source the /metrics handler serves; every
    // documented family lives in it under its flowdoc_* name.
    const {registry} = metrics.metrics;
    expect(registry.getSingleMetric('flowdoc_ws_connections')).toBeDefined();
    expect(registry.getSingleMetric('flowdoc_rooms_loaded')).toBeDefined();
    expect(
      registry.getSingleMetric('flowdoc_redis_publish_seconds'),
    ).toBeDefined();
    expect(
      registry.getSingleMetric('flowdoc_document_store_seconds'),
    ).toBeDefined();
    expect(
      registry.getSingleMetric('flowdoc_document_store_lock_wait_seconds'),
    ).toBeDefined();
    expect(
      registry.getSingleMetric('flowdoc_history_flush_seconds'),
    ).toBeDefined();
    expect(
      registry.getSingleMetric('flowdoc_http_request_seconds'),
    ).toBeDefined();
    expect(registry.getSingleMetric('flowdoc_tree_authoring_mutations_total')).toBeDefined();
    expect(metrics.metrics.treeAuthoringMutations).toBeDefined();
  });

  it('labels every metric family with the instance id', async () => {
    const text = await scrape();
    expect(text).toMatch(/flowdoc_rooms_loaded\{instance="[^"]+"\} \d+/);
  });

  it('reports live connection and room counts from the server source', async () => {
    metrics.setMetricsServerCounts({
      getConnectionsCount: () => 7,
      getDocumentsCount: () => 3,
    });
    try {
      const text = await scrape();
      expect(text).toMatch(/flowdoc_ws_connections\{[^}]*\} 7/);
      expect(text).toMatch(/flowdoc_rooms_loaded\{[^}]*\} 3/);
    } finally {
      metrics.setMetricsServerCounts(undefined);
    }
    const drained = await scrape();
    expect(drained).toMatch(/flowdoc_ws_connections\{[^}]*\} 0/);
    expect(drained).toMatch(/flowdoc_rooms_loaded\{[^}]*\} 0/);
  });

  it('records http request duration by route', async () => {
    const health = await get('/api/health');
    expect(health.status).toBe(200);
    const text = await scrape();
    expect(text).toMatch(/flowdoc_http_request_seconds_count\{[^}]*\} [1-9]/);
    expect(text).toContain('route="/api/health"');
  });
});

describe('request identity', () => {
  it('echoes an incoming X-Request-Id', async () => {
    const response = await get('/api/health', {
      headers: {'x-request-id': 'req-abc-123'},
    });
    expect(response.headers.get('x-request-id')).toBe('req-abc-123');
  });

  it('generates a request id when none is supplied', async () => {
    const response = await get('/api/health');
    const id = response.headers.get('x-request-id');
    expect(id).toBeDefined();
    expect(UUID_RE.test(id ?? '')).toBe(true);
  });

  it('replaces an unsafe incoming request id', async () => {
    const response = await get('/api/health', {
      headers: {'x-request-id': 'not a safe id!'},
    });
    const id = response.headers.get('x-request-id') ?? '';
    expect(id).not.toBe('not a safe id!');
    expect(UUID_RE.test(id)).toBe(true);
  });

  it('stamps the request id on error responses too', async () => {
    const response = await get('/api/documents/not-a-uuid');
    expect(response.status).toBe(400);
    expect(UUID_RE.test(response.headers.get('x-request-id') ?? '')).toBe(
      true,
    );
  });
});

describe('body-parse failures', () => {
  it('still carry a request id and are recorded as unmatched routes', async () => {
    const response = await get(`/api/documents/${DOCUMENT_ID}/comments`, {
      body: '{not json',
      headers: {'content-type': 'application/json'},
      method: 'POST',
    });
    // The parse error skips every route, but the id was assigned before
    // the body parser ran, so the client can still quote it.
    expect(UUID_RE.test(response.headers.get('x-request-id') ?? '')).toBe(
      true,
    );
    // Duration tracking also ran before the parser, so the failed parse
    // is observed (no route matched → `unmatched`).
    const text = await scrape();
    expect(text).toMatch(
      /flowdoc_http_request_seconds_count\{[^}]*route="unmatched"[^}]*\} [1-9]/,
    );
  });
});
