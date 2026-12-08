// Wiring coverage for the expensive-endpoint rate limits on the real
// `createApi` route registration (review finding: the FlowDoc archive
// import path once escaped the limiter because it was guarded through an
// `app.use` prefix that did not match the real route). The app is served
// over real HTTP; every request is tokenless, so in jwt mode each guarded
// route answers 401 (auth refuses before any database access) while still
// paying the expensive budget — until the bucket drains and the route
// answers 429. If a path is NOT wired to the limiter, it keeps answering
// 401 forever and this suite fails.

import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHmac} from 'node:crypto';

import {createSharedRateLimiter, type SharedRateLimiter} from './distributed-rate-limit.js';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';

// The expensive bucket holds 10 tokens per client; a few extra iterations
// absorb the 1/s refill without ever letting an unguarded route pass.
const MAX_ATTEMPTS = 15;

let api: typeof import('./api.js');
let tempDir: string;
let privateKey: CryptoKey;

const servers: Server[] = [];

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });

  privateKey = keyPair.privateKey;
  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-expensive-limits-'));
  const keyFile = path.join(tempDir, 'public.pem');
  await writeFile(keyFile, await exportSPKI(keyPair.publicKey), 'utf8');

  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'jwt';
  process.env.AUTH_ISSUER = 'https://app.example.test';
  process.env.AUTH_AUDIENCE = 'lexical-collab';
  process.env.AUTH_PUBLIC_KEY_FILE = keyFile;
  process.env.AUTH_SERVICE_TOKEN = 'test-service-token';
  delete process.env.AUTH_DISABLE_COLLECTION_ROUTES;

  vi.resetModules();
  api = await import('./api.js');
});

afterAll(async () => {
  await rm(tempDir, {force: true, recursive: true});
});

/** A fresh `createApi` app over real HTTP, with its own fresh buckets. */
async function createApp(rateLimiter?: SharedRateLimiter): Promise<string> {
  const app = api.createApi({} as never, {} as never,rateLimiter === undefined ? {} : {rateLimiter});
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  servers.push(server);
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
});

/**
 * Drains the per-client expensive budget against one guarded path: every
 * admitted request must reach the route's own auth (401), and once the
 * budget is spent the path itself must answer 429 with a retry hint.
 */
async function assertThrottled(
  baseUrl: string,
  method: string,
  pathname: string,
): Promise<void> {
  let throttled: Response | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && throttled === undefined; attempt += 1) {
    const response = await fetch(`${baseUrl}${pathname}`, {method});
    if (response.status === 429) {
      throttled = response;
    } else {
      // The limiter admitted the request, so the route's own auth answered.
      expect(response.status).toBe(401);
    }
  }
  expect(throttled).toBeDefined();
  expect(throttled!.status).toBe(429);
  expect(throttled!.headers.get('retry-after')).toBe('1');
}

describe('expensive-endpoint limiter wiring', () => {
  it('throttles the markdown write once the budget is drained', async () => {
    const baseUrl = await createApp();
    await assertThrottled(
      baseUrl,
      'PUT',
      `/api/documents/${DOCUMENT_ID}/markdown`,
    );
  });

  it('throttles the flowdoc export once the budget is drained', async () => {
    const baseUrl = await createApp();
    await assertThrottled(
      baseUrl,
      'GET',
      `/api/documents/${DOCUMENT_ID}/export`,
    );
  });

  it('throttles the flowdoc archive import once the budget is drained', async () => {
    const baseUrl = await createApp();
    await assertThrottled(
      baseUrl,
      'POST',
      '/api/buckets/acme/documents/import',
    );
  });

  it('shares comment and search budgets across two real HTTP serving instances in production mode',async () => {
    const previousEnvironment = process.env.NODE_ENV;
    const now = Math.floor(Date.now()/1000);
    const documentToken = await new SignJWT({bucket: 'acme',prefix: 'contracts/',doc: DOCUMENT_ID,role: 'viewer',name: 'Limit Test'})
      .setProtectedHeader({alg: 'EdDSA',typ: 'JWT'})
      .setSubject('shared-limit-principal')
      .setIssuer('https://app.example.test')
      .setAudience('lexical-collab')
      .setIssuedAt(now)
      .setNotBefore(now-1)
      .setExpirationTime(now+60)
      .sign(privateKey);
    const authorization = `Bearer ${documentToken}`;
    const counts = new Map<string,number>();
    const deps = {
      increment: async (key: string) => {
        const count = (counts.get(key) ?? 0)+1;
        counts.set(key,count);
        return count;
      },
      hmac: (value: string) => createHmac('sha256',Buffer.alloc(32,9)).update(value).digest('base64url'),
    };
    const first = await createApp(createSharedRateLimiter(deps));
    const second = await createApp(createSharedRateLimiter(deps));
    try {
      process.env.NODE_ENV = 'production';
      for (const route of [
        {method: 'POST',path: `/api/documents/${DOCUMENT_ID}/comments`,limit: 30},
        {method: 'GET',path: `/api/documents/${DOCUMENT_ID}/search?q=section`,limit: 60},
      ]) {
        for (let index = 0; index < route.limit; index += 1) {
          const response = await fetch(`${index % 2 === 0 ? first : second}${route.path}`,{method: route.method,headers: {authorization}});
          expect(response.status,`${route.method} ${route.path} request ${index+1}`).not.toBe(429);
        }
        const denied = await fetch(`${first}${route.path}`,{method: route.method,headers: {authorization}});
        expect(denied.status).toBe(429);
        expect(await denied.json()).toMatchObject({code: 'TooManyRequests'});
      }
    } finally {
      process.env.NODE_ENV = previousEnvironment;
    }
  });
});
