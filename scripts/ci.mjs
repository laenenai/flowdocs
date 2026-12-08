/**
 * CI database phase. Starts an empty, disposable PostgreSQL container, applies
 * migrations, checks status, runs the workspace tests with TEST_DATABASE_URL,
 * runs the FlowDoc smoke against the built server, checks migration
 * idempotency, then removes the container and child server.
 */
import {spawn, spawnSync} from 'node:child_process';
import {rmSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PROJECT = 'lexical-ci';
const PORT = '5435';
const API_URL = 'http://127.0.0.1:3199';
const SMOKE_ASSET_DIR = path.join(ROOT, '.ci-flowdoc-smoke-assets');
const DATABASE_URL = `postgres://lexical:lexical@127.0.0.1:${PORT}/lexical`;
const env = {
  ...process.env,
  // A clean checkout has no .env. Use the same safe test defaults as the
  // GitHub workflow so `mise run ci` is reproducible from any worktree.
  NODE_ENV: process.env.NODE_ENV ?? 'test',
  AUTH_MODE: process.env.AUTH_MODE ?? 'dev',
  ENCRYPTION_PROVIDER: process.env.ENCRYPTION_PROVIDER ?? 'local',
  // Deterministic test-only key for disposable CI data, never a deployment secret.
  ENCRYPTION_DEV_KEY:
    process.env.ENCRYPTION_DEV_KEY ?? Buffer.alloc(32, 7).toString('base64'),
  STORAGE_PROVIDER: process.env.STORAGE_PROVIDER ?? 'local',
  TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER ?? 'mock',
  DATABASE_URL,
  TEST_DATABASE_URL: DATABASE_URL,
};
const smokeEnv = {
  ...env,
  NODE_ENV: 'development',
  AUTH_MODE: 'dev',
  ENCRYPTION_PROVIDER: 'local',
  STORAGE_PROVIDER: 'local',
  API_PORT: '3199',
  COLLAB_PORT: '1340',
  COLLAB_API_URL: API_URL,
  COLLAB_API_TOKEN: '',
  ASSET_LOCAL_DIR: SMOKE_ASSET_DIR,
};

function run(command, args, childEnv = env) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} exited with ${
        result.signal ? `signal ${result.signal}` : `code ${result.status}`
      }`,
    );
  }
}

function compose(...args) {
  run('docker', ['compose', '-p', PROJECT, '-f', 'docker-compose.yml', ...args]);
}

function startSmokeServer() {
  const child = spawn(process.execPath, ['packages/server/dist/index.js'], {
    cwd: ROOT,
    env: smokeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stdout.write(`[flowdoc-ci] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[flowdoc-ci] ${chunk}`));
  return child;
}

async function waitForApi(child) {
  const deadline = Date.now() + 60_000;
  let lastError = 'server has not responded';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Built server exited before the FlowDoc smoke could start');
    }
    try {
      const response = await fetch(`${API_URL}/api/buckets`);
      if (response.ok) {
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for the built server: ${lastError}`);
}

/**
 * The FlowDoc smoke mutates through a direct Hocuspocus connection. That
 * connection is refused until the Redis heartbeat has proven itself, which
 * is reported by the WebSocket health port (not by `/api/buckets`). Waiting
 * for it prevents a startup race where the smoke's first PUT gets a 503.
 */
async function waitForCollaboration(child) {
  const url = `http://127.0.0.1:${Number(smokeEnv.COLLAB_PORT) + 1}/ws/ready`;
  const deadline = Date.now() + 60_000;
  let lastError = 'collaboration readiness has not responded';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error('Built server exited before collaboration readiness');
    }
    try {
      const response = await fetch(url);
      if (response.ok) {
        const body = await response.json().catch(() => null);
        if (body === null || body.ready === true) {
          return;
        }
        lastError = 'not ready';
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for collaboration readiness: ${lastError}`);
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
  await exited;
  clearTimeout(timer);
}

try {
  compose('--profile', 'e2e', 'up', '-d', '--wait', 'db-e2e', 'redis');
  run('npm', ['run', 'db:migrate']);
  run('npm', ['run', 'db:migrate:status']);
  // Malformed template YAML must fail the gate before anything is published.
  run('npm', [
    'run',
    'templates:validate',
    '--',
    'templates/vendor-policy/1.0.0.yaml',
  ]);
  run('npm', ['test']);

  rmSync(SMOKE_ASSET_DIR, {recursive: true, force: true});
  const server = startSmokeServer();
  try {
    await waitForApi(server);
    await waitForCollaboration(server);
    run('npm', ['run', 'smoke:flowdoc'], smokeEnv);
  } finally {
    await stopServer(server);
    rmSync(SMOKE_ASSET_DIR, {recursive: true, force: true});
  }

  run('npm', ['run', 'db:migrate']);
  run('npm', ['run', 'db:migrate:status']);
  console.log(
    'ci database: migrate, status, tests, FlowDoc smoke, and idempotent rerun are clean',
  );
} finally {
  compose('--profile', 'e2e', 'down', '-v', '--remove-orphans');
}
