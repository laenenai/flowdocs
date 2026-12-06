// Unit coverage for the in-memory token bucket and the Express middleware
// built on it. The bucket is deterministic through the injected clock; the
// middleware is exercised over real HTTP the same way the api-* tests drive
// `createApi`.

import type {Server} from 'node:http';

import express, {type RequestHandler} from 'express';
import {afterEach, describe, expect, it} from 'vitest';

import {
  createRateLimitMiddleware,
  createTokenBucket,
} from './rate-limit.js';

const servers: Server[] = [];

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

async function serve(middleware: RequestHandler): Promise<string> {
  const app = express();
  app.use(middleware);
  app.get('/ok', (_req, res) => {
    res.json({ok: true});
  });
  app.get('/denied', (_req, res) => {
    res.status(401).json({error: 'unauthorized'});
  });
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

describe('createTokenBucket', () => {
  it('limits bursts and refills over time', () => {
    let now = 0;
    const bucket = createTokenBucket({capacity: 2, refillPerSecond: 1, now: () => now});
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
    now = 1000;
    expect(bucket.take('a')).toBe(true);
  });

  it('refills gradually, never past the capacity', () => {
    let now = 0;
    const bucket = createTokenBucket({
      capacity: 2,
      refillPerSecond: 4,
      now: () => now,
    });
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
    now = 250;
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
    now = 10_000;
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
  });

  it('tracks keys independently', () => {
    const bucket = createTokenBucket({capacity: 1, refillPerSecond: 1});
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
    expect(bucket.take('b')).toBe(true);
  });

  it('never refunds time that runs backwards', () => {
    let now = 1000;
    const bucket = createTokenBucket({
      capacity: 1,
      refillPerSecond: 10,
      now: () => now,
    });
    expect(bucket.take('a')).toBe(true);
    expect(bucket.take('a')).toBe(false);
    now = 0;
    expect(bucket.take('a')).toBe(false);
  });
});

describe('createRateLimitMiddleware', () => {
  it('allows requests within the budget and rejects with 429 once exhausted', async () => {
    const baseUrl = await serve(
      createRateLimitMiddleware({
        bucket: createTokenBucket({capacity: 2, refillPerSecond: 0.001}),
      }),
    );
    expect((await fetch(`${baseUrl}/ok`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/ok`)).status).toBe(200);
    const rejected = await fetch(`${baseUrl}/ok`);
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get('retry-after')).toBe('1');
  });

  it('penalizes auth failures by draining extra tokens', async () => {
    const baseUrl = await serve(
      createRateLimitMiddleware({
        bucket: createTokenBucket({capacity: 2, refillPerSecond: 0.001}),
        penaltyStatuses: [401],
        penaltyCount: 1,
      }),
    );
    // Each 401 costs one request token plus one penalty token, so the
    // bucket (capacity 2) is drained after the first failure.
    expect((await fetch(`${baseUrl}/denied`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/denied`)).status).toBe(429);
  });

  it('never drains penalty tokens on successful responses', async () => {
    const baseUrl = await serve(
      createRateLimitMiddleware({
        bucket: createTokenBucket({capacity: 1, refillPerSecond: 0.001}),
        penaltyStatuses: [401],
        penaltyCount: 5,
      }),
    );
    expect((await fetch(`${baseUrl}/ok`)).status).toBe(200);
  });

  it('keys limits per client, honouring the forwarded-for chain', async () => {
    const baseUrl = await serve(
      createRateLimitMiddleware({
        bucket: createTokenBucket({capacity: 1, refillPerSecond: 0.001}),
      }),
    );
    const first = await fetch(`${baseUrl}/ok`, {
      headers: {'x-forwarded-for': '203.0.113.10'},
    });
    expect(first.status).toBe(200);
    // Same forwarded client: exhausted.
    expect(
      (
        await fetch(`${baseUrl}/ok`, {
          headers: {'x-forwarded-for': '203.0.113.10'},
        })
      ).status,
    ).toBe(429);
    // A different client has its own bucket.
    expect(
      (
        await fetch(`${baseUrl}/ok`, {
          headers: {'x-forwarded-for': '203.0.113.11'},
        })
      ).status,
    ).toBe(200);
  });
});
