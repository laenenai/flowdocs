import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {after, before, test} from 'node:test';
import {
  assertAppPortsFree,
  checkDependencies,
  INTERNAL_LOOPBACK_HOST,
  startAppChildren,
  startAppStackFrom,
  waitForAppReadiness,
} from './app-stack.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function tcpServer() {
  return net.createServer((socket) => socket.end());
}

function httpServer() {
  return http.createServer((request, response) => {
    response.writeHead(200, {'content-type': 'application/json'});
    response.end('{}');
  });
}

const healthy = {env: {}};
let dependencyServers = [];

before(async () => {
  const postgres = tcpServer();
  const redis = tcpServer();
  const s3 = tcpServer();
  const dex = httpServer();
  const openbao = httpServer();
  dependencyServers = [postgres, redis, s3, dex, openbao];
  const [postgresPort, redisPort, s3Port, dexPort, openbaoPort] = await Promise.all(
    dependencyServers.map(listen),
  );
  healthy.env = {
    DATABASE_URL: `postgres://127.0.0.1:${postgresPort}/lexical`,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    OIDC_ISSUER: `http://127.0.0.1:${dexPort}/dex`,
    OPENBAO_ADDR: `http://127.0.0.1:${openbaoPort}`,
    S3_ENDPOINT: `http://127.0.0.1:${s3Port}`,
  };
});

after(async () => {
  await Promise.all(dependencyServers.map(closeServer));
});

function stackConfig(env) {
  return {
    env,
    ports: {
      APP_API_PORT: 3000,
      APP_COLLAB_PORT: 1234,
      APP_WS_HEALTH_PORT: 1235,
      APP_BFF_PORT: 8088,
      APP_WEB_PORT: 5173,
    },
    collabPort: 1234,
    bffOrigin: 'http://localhost:8088',
    appUrl: 'http://localhost:5173',
  };
}

async function expectNoSpawn(env, labelPattern) {
  let spawns = 0;
  let commands = 0;
  await assert.rejects(
    () => startAppStackFrom(stackConfig(env), {
      installCleanup: () => {},
      cleanup: async () => {},
      assertPortsFree: async () => {},
      runCommand: async () => {
        commands += 1;
      },
      startChildren: async () => {
        spawns += 1;
        return {running: new Map(), startBff: async () => {}, stopBff: async () => {}};
      },
    }),
    (error) => {
      assert.match(error.message, /mise run up/);
      assert.match(error.message, labelPattern);
      return true;
    },
  );
  assert.equal(spawns, 0, 'no app child was spawned');
  assert.equal(commands, 0, 'no migration/template command ran');
}

test('waits for the BFF and JWKS before websocket readiness', async () => {
  const calls = [];
  await waitForAppReadiness({
    apiPort: 3000, wsHealthPort: 1235, bffOrigin: 'http://localhost:8088',
    waitForHttp: async (url) => { calls.push(url); },
  });
  assert.deepEqual(calls.map((url) => new URL(url).pathname), [
    '/api/health', '/healthz', '/.well-known/jwks.json', '/ws/ready',
  ]);
  assert.equal(new URL(calls[0]).hostname, '127.0.0.1');
  assert.equal(new URL(calls[3]).hostname, '127.0.0.1');
  assert.equal(INTERNAL_LOOPBACK_HOST, '127.0.0.1');
});

test('port-availability probe dials IPv4 loopback', async () => {
  const server = net.createServer((socket) => socket.end());
  const port = await listen(server);
  try {
    await assert.rejects(
      () => assertAppPortsFree([port]),
      /already in use/,
    );
  } finally {
    await closeServer(server);
  }
});

test('production orchestration uses the shared gate before Vite', async () => {
  const events = [];
  const stack = await startAppChildren({
    env: {},
    ports: {APP_API_PORT: 3000, APP_WS_HEALTH_PORT: 1235},
    bffOrigin: 'http://localhost:8088',
    appUrl: 'http://localhost:5173',
    onExit: () => {},
    start: (label) => {
      events.push(`start:${label}`);
      return {label};
    },
    waitForHttp: async (url) => {
      events.push(`wait:${new URL(url).pathname}`);
    },
  });

  assert.deepEqual(events, [
    'start:server',
    'wait:/api/health',
    'start:bff',
    'wait:/healthz',
    'wait:/.well-known/jwks.json',
    'wait:/ws/ready',
    'start:web',
    'wait:/',
  ]);
  const jwks = events.indexOf('wait:/.well-known/jwks.json');
  assert.ok(jwks > events.indexOf('start:bff'), 'BFF starts after API health');
  assert.ok(jwks > events.indexOf('wait:/healthz'), 'JWKS wait follows BFF health');
  assert.ok(jwks < events.indexOf('wait:/ws/ready'), 'JWKS wait precedes collab readiness');
  assert.ok(jwks < events.indexOf('start:web'), 'JWKS wait precedes Vite spawn');
  assert.equal(stack.running.size, 3);
});

test('unreachable dependencies fail before spawning with mise run up guidance', async () => {
  await assert.rejects(
    () => checkDependencies({
      DATABASE_URL: 'postgres://127.0.0.1:1/x',
      REDIS_URL: 'redis://127.0.0.1:1',
      OIDC_ISSUER: 'http://127.0.0.1:1/dex',
      OPENBAO_ADDR: 'http://127.0.0.1:1',
      S3_ENDPOINT: 'http://127.0.0.1:1',
    }),
    /mise run up/,
  );
});

test('a missing Postgres stops before spawning', async () => {
  await expectNoSpawn(
    {...healthy.env, DATABASE_URL: 'postgres://127.0.0.1:1/x'},
    /Postgres/,
  );
});

test('a missing Redis stops before spawning', async () => {
  await expectNoSpawn(
    {...healthy.env, REDIS_URL: 'redis://127.0.0.1:1'},
    /Redis/,
  );
});

test('a missing Dex stops before spawning', async () => {
  await expectNoSpawn(
    {...healthy.env, OIDC_ISSUER: 'http://127.0.0.1:1/dex'},
    /Dex/,
  );
});

test('a missing OpenBao stops before spawning', async () => {
  await expectNoSpawn(
    {...healthy.env, OPENBAO_ADDR: 'http://127.0.0.1:1'},
    /OpenBao/,
  );
});

test('a missing S3 stops before spawning', async () => {
  await expectNoSpawn(
    {...healthy.env, S3_ENDPOINT: 'http://127.0.0.1:1'},
    /S3/,
  );
});

test('malformed dependency URLs carry mise run up guidance', async () => {
  await assert.rejects(
    () => checkDependencies({...healthy.env, DATABASE_URL: 'not a url'}),
    /Postgres.*mise run up/s,
  );
  await assert.rejects(
    () => checkDependencies({...healthy.env, OIDC_ISSUER: 'not a url'}),
    /Dex discovery.*mise run up/s,
  );
});
