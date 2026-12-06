import type {Server} from 'node:http';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {createInstanceState} from './instance.js';
import {createReadiness} from './readiness.js';
import {startWsHealthServer} from './ws-health.js';

let server: Server;
let baseUrl: string;
let redisUp = false;

beforeAll(async () => {
  server = await startWsHealthServer({
    port: 0,
    readiness: createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => true,
      redis: async () => redisUp,
      migrations: async () => true,
    }),
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('WS health server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

describe('ws health listener', () => {
  it('serves liveness on GET /ws/health without touching dependencies', async () => {
    const response = await fetch(`${baseUrl}/ws/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ok: true});
  });

  it('returns 503 on GET /ws/ready while Redis is down', async () => {
    const response = await fetch(`${baseUrl}/ws/ready`);
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.ready).toBe(false);
    expect(body.checks.redis).toEqual({ok: false});
  });

  it('returns 200 on GET /ws/ready once Redis recovers', async () => {
    redisUp = true;
    const response = await fetch(`${baseUrl}/ws/ready`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ready).toBe(true);
    expect(body.checks.redis).toEqual({ok: true});
  });
});
