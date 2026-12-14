import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';

import express from 'express';
import {afterAll, beforeAll, describe, expect, it, test, vi} from 'vitest';

import {installTestAuthEnvironment} from './test-auth.test-helpers.js';

/** A fetched response with its headers flattened to lowercase keys. */
type TestResponse = {headers: Record<string, string>; status: number};

let api: typeof import('./api.js');
let securityHeadersModule: typeof import('./security-headers.js');
let httpServer: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  installTestAuthEnvironment();
  // The default-policy assertions below pin `'self'`, so keep a stray
  // CSP_CONNECT_SRC from the surrounding environment out of this file's
  // worker process.
  delete process.env.CSP_CONNECT_SRC;

  vi.resetModules();
  api = await import('./api.js');
  securityHeadersModule = await import('./security-headers.js');

  const app = api.createApi({} as never, {} as never);
  httpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${(address as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
});

/** Fetches a path from the mounted API, headers as a lowercase record. */
async function request(pathname: string): Promise<TestResponse> {
  return headersOf(await fetch(`${baseUrl}${pathname}`));
}

function headersOf(response: Response): TestResponse {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return {headers, status: response.status};
}

/** Serves `mount` on a throwaway server so per-construction options apply. */
async function serveWith(
  mount: (app: express.Express) => void,
): Promise<{request: (pathname: string) => Promise<TestResponse>; server: Server}> {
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
  const url = `http://127.0.0.1:${(address as AddressInfo).port}`;
  return {
    server,
    request: async (pathname) => headersOf(await fetch(`${url}${pathname}`)),
  };
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

test('sets the PDF-safe CSP and hardening headers', async () => {
  const res = await request('/api/health');
  expect(res.headers['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['permissions-policy']).toBeTruthy();
});

test('serves the exact PDF-safe directive set by default', async () => {
  const res = await request('/api/health');
  expect(res.headers['content-security-policy']).toBe(
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
      "worker-src 'self' blob:; img-src 'self' blob: data:; " +
      "style-src 'self' 'unsafe-inline'; object-src 'none'; " +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; " +
      "connect-src 'self'; report-uri /api/csp-report",
  );
});

test('does not enable COOP or COEP yet', async () => {
  const res = await request('/api/health');
  expect(res.headers['cross-origin-opener-policy']).toBeUndefined();
  expect(res.headers['cross-origin-embedder-policy']).toBeUndefined();
});

test('pins the exact Permissions-Policy deny-list', async () => {
  const res = await request('/api/health');
  expect(res.headers['permissions-policy']).toBe(
    'accelerometer=(), camera=(), geolocation=(), gyroscope=(), ' +
      'magnetometer=(), microphone=(), payment=(), usb=()',
  );
});

test('carries the headers on unrouted paths too', async () => {
  const res = await request('/api/no-such-route');
  expect(res.status).toBe(404);
  expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
});

describe('buildCsp', () => {
  it('defaults connect-src to self', () => {
    expect(securityHeadersModule.buildCsp()).toContain("connect-src 'self'");
  });

  it('lists a deployment connect-src with the API, SSE, and collab origins', () => {
    const csp = securityHeadersModule.buildCsp({
      connectSrc: "'self' https://api.example.com wss://collab.example.com",
    });
    expect(csp).toContain(
      "connect-src 'self' https://api.example.com wss://collab.example.com",
    );
    expect(csp).toContain("default-src 'none'");
  });

  it('takes connect-src from CSP_CONNECT_SRC when no option is given', () => {
    process.env.CSP_CONNECT_SRC = "'self' https://env.example.com";
    try {
      expect(securityHeadersModule.buildCsp()).toContain(
        "connect-src 'self' https://env.example.com",
      );
    } finally {
      delete process.env.CSP_CONNECT_SRC;
    }
  });

  it('prefers an explicit connectSrc over CSP_CONNECT_SRC', () => {
    process.env.CSP_CONNECT_SRC = 'https://env.example.com';
    try {
      expect(
        securityHeadersModule.buildCsp({connectSrc: "'self'"}),
      ).toContain("connect-src 'self'");
    } finally {
      delete process.env.CSP_CONNECT_SRC;
    }
  });

  it('keeps a report-only policy byte-identical to the enforcing one', () => {
    expect(securityHeadersModule.buildCsp({reportOnly: true})).toBe(
      securityHeadersModule.buildCsp(),
    );
  });

  it('refuses control characters that could split the header', () => {
    expect(() =>
      securityHeadersModule.buildCsp({connectSrc: "'self'\r\nSet-Cookie: x"}),
    ).toThrow(/connectSrc/);
  });
});

describe('securityHeaders middleware', () => {
  it('emits Content-Security-Policy-Report-Only when reportOnly is set', async () => {
    const app = await serveWith((app) => {
      app.use(securityHeadersModule.securityHeaders({reportOnly: true}));
      app.get('/health', (_req, res) => {
        res.json({ok: true});
      });
    });
    try {
      const res = await app.request('/health');
      expect(res.headers['content-security-policy-report-only']).toContain(
        "default-src 'none'",
      );
      expect(res.headers['content-security-policy']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['permissions-policy']).toBeTruthy();
    } finally {
      await close(app.server);
    }
  });

  it('reads CSP_CONNECT_SRC at construction so a deployment can list origins', async () => {
    process.env.CSP_CONNECT_SRC =
      "'self' https://api.example.com wss://collab.example.com";
    try {
      const app = await serveWith((app) => {
        app.use(securityHeadersModule.securityHeaders());
        app.get('/health', (_req, res) => {
          res.json({ok: true});
        });
      });
      try {
        const res = await app.request('/health');
        expect(res.headers['content-security-policy']).toContain(
          "connect-src 'self' https://api.example.com wss://collab.example.com",
        );
      } finally {
        await close(app.server);
      }
    } finally {
      delete process.env.CSP_CONNECT_SRC;
    }
  });

  it('fails fast when a configured connect-src could split the header', () => {
    expect(() =>
      securityHeadersModule.securityHeaders({connectSrc: "'self'\nX-Evil: 1"}),
    ).toThrow(/connectSrc/);
  });

  it('rejects a directive-injection attempt at construction', () => {
    expect(() =>
      securityHeadersModule.securityHeaders({
        connectSrc: "'self'; report-uri https://example.test",
      }),
    ).toThrow(/connectSrc/);
  });
});
