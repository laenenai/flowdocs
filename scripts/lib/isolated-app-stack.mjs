/**
 * Isolated browser-proof stack.
 *
 * Allocates free loopback ports, starts a disposable Compose project for
 * Postgres, Redis, Dex, OpenBao, and SeaweedFS, generates a per-run Dex config
 * whose issuer and redirect URIs match those ports, then hands the resulting
 * environment to the shared app-stack harness. A foreign development stack on
 * the documented ports is never touched.
 */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';

import {ROOT, startAppStack, stopAll} from '../app-stack.mjs';

const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yml');
const DEX_TEMPLATE = path.join(ROOT, 'docker/dex/config.yaml');
const OPENBAO_POLICY = path.join(ROOT, 'docker/openbao/policy.hcl');

function listenOnFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

export async function allocateFreePorts(count) {
  const servers = await Promise.all(
    Array.from({length: count}, () => listenOnFreePort()),
  );
  const ports = servers.map((server) => server.address().port);
  await Promise.all(servers.map(closeServer));
  if (new Set(ports).size !== ports.length) {
    throw new Error(`Free-port allocation returned duplicates: ${ports.join(', ')}`);
  }
  return ports;
}

function runCompose(args, {timeoutMs = 300_000} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      cwd: ROOT,
      env: process.env,
      stdio: 'inherit',
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`docker ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(
        `docker ${args.join(' ')} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
      ));
    });
  });
}

async function waitFor(label, read, predicate = Boolean, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${label}: ${lastError?.message ?? JSON.stringify(last)}`,
  );
}

function dexConfig({dexPort, webPort, bffPort}) {
  const issuer = `http://localhost:${dexPort}/dex`;
  const template = fs.readFileSync(DEX_TEMPLATE, 'utf8');
  const withIssuer = template.replace(/^issuer: .*$/m, `issuer: ${issuer}`);
  const redirects = [
    `      - http://localhost:${webPort}/bff/callback`,
    `      - http://localhost:${bffPort}/bff/callback`,
  ].join('\n');
  const withRedirects = withIssuer.replace(
    /(^    redirectURIs:\n)(?:^      - .*\n)+/m,
    `$1${redirects}\n`,
  );
  if (withRedirects === withIssuer) {
    throw new Error('Could not rewrite Dex redirectURIs for the isolated stack');
  }
  return {issuer, yaml: withRedirects};
}

function composeOverride({dbPort, redisPort, dexPort, baoPort, s3Port, dexConfigPath, workDir}) {
  return `services:
  db:
    ports: !override
      - "127.0.0.1:${dbPort}:5432"
  redis:
    ports: !override
      - "127.0.0.1:${redisPort}:6379"
  dex:
    ports: !override
      - "127.0.0.1:${dexPort}:5556"
    volumes: !override
      - "${dexConfigPath}:/etc/dex/config.yaml:ro"
  openbao:
    ports: !override
      - "127.0.0.1:${baoPort}:8200"
  seaweedfs:
    ports: !override
      - "127.0.0.1:${s3Port}:8333"
  openbao-init-dev:
    volumes: !override
      - "${OPENBAO_POLICY}:/etc/openbao/policy.hcl:ro"
      - "${workDir}:/token"
`;
}

/**
 * Starts the disposable dependencies and the app stack on free ports.
 *
 * Returns the regular app-stack handle plus `stopIsolated`, which stops the
 * app processes and removes the Compose project (and its volumes).
 */
export async function startIsolatedAppStack(overrides = {}, options = {}) {
  const [apiPort, collabPort, wsHealthPort, bffPort, webPort, dbPort, redisPort, dexPort, baoPort, s3Port] =
    await allocateFreePorts(10);

  const runId = `${process.pid}-${Date.now()}`;
  const workDir = path.join(ROOT, '.superpowers', `app-e2e-${runId}`);
  fs.mkdirSync(workDir, {recursive: true});

  const dexConfigPath = path.join(workDir, 'dex-config.yaml');
  const overridePath = path.join(workDir, 'compose.override.yml');
  const {issuer, yaml} = dexConfig({dexPort, webPort, bffPort});
  fs.writeFileSync(dexConfigPath, yaml);
  fs.writeFileSync(
    overridePath,
    composeOverride({dbPort, redisPort, dexPort, baoPort, s3Port, dexConfigPath, workDir}),
  );

  const project = `flowdoc-app-e2e-${runId}`;
  const compose = [
    'compose', '-p', project,
    '-f', COMPOSE_FILE,
    '-f', overridePath,
    '--profile', 'dev',
  ];

  const stopCompose = async () => {
    try {
      await runCompose([...compose, 'down', '-v', '--remove-orphans'], {timeoutMs: 180_000});
    } catch (error) {
      console.error(`isolated stack cleanup: ${error.message}`);
    }
    fs.rmSync(workDir, {recursive: true, force: true});
  };

  const env = {
    DATABASE_URL: `postgres://lexical:lexical@127.0.0.1:${dbPort}/lexical`,
    REDIS_URL: `redis://127.0.0.1:${redisPort}`,
    OIDC_ISSUER: issuer,
    OPENBAO_ADDR: `http://127.0.0.1:${baoPort}`,
    OPENBAO_TOKEN_FILE: path.join(workDir, 'openbao-token'),
    OPENBAO_ALLOW_HTTP: 'true',
    S3_ENDPOINT: `http://127.0.0.1:${s3Port}`,
    S3_FORCE_PATH_STYLE: 'true',
    S3_AUTO_CREATE_BUCKET: 'true',
    APP_API_PORT: String(apiPort),
    APP_COLLAB_PORT: String(collabPort),
    APP_WS_HEALTH_PORT: String(wsHealthPort),
    APP_BFF_PORT: String(bffPort),
    APP_WEB_PORT: String(webPort),
  };

  let stack;
  try {
    console.log(
      `[isolated] project=${project} dex=${dexPort} api=${apiPort} collab=${collabPort} ` +
      `ws=${wsHealthPort} bff=${bffPort} web=${webPort} db=${dbPort} redis=${redisPort} ` +
      `openbao=${baoPort} s3=${s3Port}`,
    );
    await runCompose([
      ...compose, 'up', '-d', '--wait',
      'db', 'redis', 'dex', 'openbao', 'seaweedfs',
    ]);
    await waitFor(
      'Dex discovery',
      async () => {
        const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
          signal: AbortSignal.timeout(1_500),
        });
        return response.ok;
      },
    );
    await runCompose([...compose, 'run', '--rm', 'openbao-init-dev'], {timeoutMs: 120_000});
    await waitFor(
      'OpenBao token file',
      () => fs.existsSync(path.join(workDir, 'openbao-token')),
    );

    stack = await startAppStack({...overrides, ...env}, options);
  } catch (error) {
    await stopAll();
    await stopCompose();
    throw error;
  }

  return {
    ...stack,
    stopIsolated: async () => {
      await stopAll();
      await stopCompose();
    },
  };
}
