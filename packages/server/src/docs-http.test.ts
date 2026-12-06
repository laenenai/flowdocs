import type {Server} from 'node:http';

import express from 'express';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {mountApiDocs} from './docs.js';

type TestServer = {
  baseUrl: string;
  server: Server;
};

async function startWith(
  mount: (app: express.Express) => void,
): Promise<TestServer> {
  const app = express();
  mount(app);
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

async function stop({server}: TestServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe('API docs routes', () => {
  let testServer: TestServer;

  beforeAll(async () => {
    testServer = await startWith(mountApiDocs);
  });

  afterAll(async () => {
    await stop(testServer);
  });

  it('serves a discovery document at GET /api', async () => {
    const response = await fetch(`${testServer.baseUrl}/api`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.name).toBe('FlowDoc Collaboration API');
    expect(body.version).toBe('0.1.0');
    expect(body.docs).toBe('/api/docs');
    expect(body.openapi).toBe('/api/openapi.json');
    expect(body.mcp).toBe('/api/docs/mcp');
    expect(body.mcpTools).toBe('/api/mcp-tools.json');
    expect(body.mcpToolCount).toBe(27);
    expect(body.health).toBe('/api/health');
  });

  it('serves the OpenAPI document under the API prefix', async () => {
    for (const pathname of [
      '/openapi.json',
      '/docs/openapi.json',
      '/api/openapi.json',
      '/api/docs/openapi.json',
    ]) {
      const response = await fetch(`${testServer.baseUrl}${pathname}`);
      expect(response.status, pathname).toBe(200);
      const body = (await response.json()) as {openapi?: string};
      expect(body.openapi, pathname).toBe('3.1.0');
    }
  });

  it('serves Swagger UI with API-prefixed asset and spec links', async () => {
    const response = await fetch(`${testServer.baseUrl}/api/docs`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');

    const html = await response.text();
    expect(html).toContain('/api/docs/assets/swagger-ui-bundle.js');
    expect(html).toContain('/api/docs/assets/swagger-ui.css');
    expect(html).toContain("url: '/api/docs/openapi.json'");

    const css = await fetch(
      `${testServer.baseUrl}/api/docs/assets/swagger-ui.css`,
    );
    expect(css.status).toBe(200);
  });

  it('serves the generated MCP tool reference and manifest', async () => {
    const page = await fetch(`${testServer.baseUrl}/api/docs/mcp`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const html = await page.text();
    expect(html).toContain('list_documents');
    expect(html).toContain('/api/mcp-tools.json');

    const manifest = await fetch(`${testServer.baseUrl}/api/mcp-tools.json`);
    expect(manifest.status).toBe(200);
    const body = (await manifest.json()) as {
      generatedFrom?: string;
      tools?: Array<{name?: string}>;
    };
    expect(body.generatedFrom).toBe('tools/list');
    expect(body.tools?.some((tool) => tool.name === 'list_documents')).toBe(
      true,
    );

    const canonical = await fetch(`${testServer.baseUrl}/mcp-tools.json`);
    expect(canonical.status).toBe(200);
  });

  it('keeps the canonical docs paths working', async () => {
    const docs = await fetch(`${testServer.baseUrl}/docs`);
    expect(docs.status).toBe(200);
    const html = await docs.text();
    expect(html).toContain('/docs/assets/swagger-ui-bundle.js');
    expect(html).toContain("url: '/docs/openapi.json'");
  });
});

describe('API docs disabled', () => {
  let testServer: TestServer;

  beforeAll(async () => {
    process.env.API_DOCS_ENABLED = 'false';
    vi.resetModules();
    const fresh = await import('./docs.js');
    testServer = await startWith(fresh.mountApiDocs);
  });

  afterAll(async () => {
    await stop(testServer);
    delete process.env.API_DOCS_ENABLED;
    vi.resetModules();
  });

  it('hides every docs route', async () => {
    for (const pathname of [
      '/api',
      '/api/docs',
      '/api/openapi.json',
      '/api/mcp-tools.json',
      '/api/docs/mcp',
      '/docs',
      '/docs/mcp',
      '/openapi.json',
      '/mcp-tools.json',
    ]) {
      const response = await fetch(`${testServer.baseUrl}${pathname}`);
      expect(response.status, pathname).toBe(404);
    }
  });
});
