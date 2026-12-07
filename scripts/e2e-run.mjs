/**
 * Managed end-to-end runner.
 *
 * Brings up an isolated docker-compose stack with real infrastructure:
 *   - Postgres for documents
 *   - OpenBao Transit for document DEK wrapping
 *   - SeaweedFS S3 gateway for encrypted image assets
 *
 * It then starts the API and web app on dedicated ports, runs the Playwright
 * suite in scripts/e2e.mjs, and tears everything down.
 *
 * `E2E_KEEP_STACK=1` keeps the containers and child processes running after
 * the test for debugging. `E2E_EXTERNAL=1` skips orchestration and runs the
 * Playwright suite against an already-running stack (WEB_URL).
 */
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const COMPOSE_PROJECT = 'lexical-e2e';
const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yml');
const COMPOSE = [
  'compose',
  '-p',
  COMPOSE_PROJECT,
  '--profile',
  'e2e',
  '-f',
  COMPOSE_FILE,
];

const API_PORT = 3100;
const COLLAB_PORT = 1334;
const WEB_PORT = 5273;
const DB_PORT = 5435;
const OPENBAO_PORT = 8201;
const S3_PORT = 8333;

const E2E_TOKEN_FILE = path.join(ROOT, '.e2e', 'openbao-token');
const E2E_S3_BUCKET = 'lexical-assets';
const E2E_S3_ACCESS_KEY = 'lexical';
const E2E_S3_SECRET_KEY = 'lexical-e2e-secret';

const baseEnv = {
  ...process.env,
  NODE_ENV: 'development',
  AUTH_MODE: 'dev',
  API_PORT: String(API_PORT),
  COLLAB_PORT: String(COLLAB_PORT),
  CORS_ORIGIN: `http://localhost:${WEB_PORT}`,
  DATABASE_URL: `postgres://lexical:lexical@127.0.0.1:${DB_PORT}/lexical`,
  ENCRYPTION_PROVIDER: 'openbao',
  ENCRYPTION_ALLOW_LEGACY_PLAINTEXT: 'false',
  OPENBAO_ADDR: `http://127.0.0.1:${OPENBAO_PORT}`,
  OPENBAO_TOKEN_FILE: E2E_TOKEN_FILE,
  OPENBAO_ALLOW_HTTP: 'true',
  OPENBAO_TRANSIT_MOUNT: 'transit',
  OPENBAO_DOCUMENT_KEY: 'lexical-documents',
  STORAGE_PROVIDER: 's3',
  S3_ENDPOINT: `http://127.0.0.1:${S3_PORT}`,
  S3_REGION: 'us-east-1',
  S3_BUCKET: E2E_S3_BUCKET,
  S3_ACCESS_KEY_ID: E2E_S3_ACCESS_KEY,
  S3_SECRET_ACCESS_KEY: E2E_S3_SECRET_KEY,
  S3_FORCE_PATH_STYLE: 'true',
  S3_AUTO_CREATE_BUCKET: 'true',
  // Direct assertions in the Playwright suite inspect ciphertext at rest.
  E2E_API_URL: `http://127.0.0.1:${API_PORT}`,
  E2E_COLLAB_URL: `ws://127.0.0.1:${COLLAB_PORT}`,
  E2E_DATABASE_URL: `postgres://lexical:lexical@127.0.0.1:${DB_PORT}/lexical`,
  E2E_S3_ENDPOINT: `http://127.0.0.1:${S3_PORT}`,
  E2E_S3_REGION: 'us-east-1',
  E2E_S3_BUCKET,
  E2E_S3_ACCESS_KEY_ID: E2E_S3_ACCESS_KEY,
  E2E_S3_SECRET_ACCESS_KEY: E2E_S3_SECRET_KEY,
};

const children = new Map();
let shuttingDown = false;

function log(label, chunk) {
  const text = chunk.toString();
  for (const line of text.split(/\r?\n/)) {
    if (line !== '') {
      console.log(`[${label}] ${line}`);
    }
  }
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: baseEnv,
      stdio: 'inherit',
      ...options,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${
              signal ? `signal ${signal}` : `code ${code}`
            }`,
          ),
        );
      }
    });
  });
}

function start(label, command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: {...baseEnv, ...env},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => log(label, chunk));
  child.stderr.on('data', (chunk) => log(label, chunk));
  children.set(label, child);
  child.on('exit', (code, signal) => {
    children.delete(label);
    if (!shuttingDown) {
      console.error(
        `[${label}] exited unexpectedly with ${
          signal ? `signal ${signal}` : `code ${code}`
        }`,
      );
    }
  });
  return child;
}

async function waitForHttp(url, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${label} at ${url}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

async function stopChildren() {
  const running = [...children.entries()];
  for (const [, child] of running) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }
  await Promise.all(
    running.map(
      ([, child]) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 8_000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        }),
    ),
  );
}

async function teardown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await stopChildren();
  if (process.env.E2E_KEEP_STACK !== '1') {
    try {
      await run('docker', [...COMPOSE, 'down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
      });
    } catch {
      // Best effort: teardown must not mask the test result.
    }
  }
}

async function main() {
  if (process.env.E2E_EXTERNAL === '1') {
    const webUrl = process.env.WEB_URL ?? 'http://localhost:5173';
    await run(process.execPath, [path.join(ROOT, 'scripts/e2e.mjs')], {
      env: {...baseEnv, WEB_URL: webUrl},
    });
    return;
  }

  fs.mkdirSync(path.dirname(E2E_TOKEN_FILE), {recursive: true});

  // Always start from a clean project-scoped stack. The project name isolates
  // this from the normal development database on port 5434.
  try {
    await run('docker', [...COMPOSE, 'down', '-v', '--remove-orphans'], {
      stdio: 'ignore',
    });
  } catch {
    // Nothing was running.
  }

  await run('docker', [
    ...COMPOSE,
    'up',
    '-d',
    '--wait',
    'db-e2e',
    'openbao',
    'seaweedfs',
  ]);
  await run('docker', [...COMPOSE, 'run', '--rm', 'openbao-init']);

  if (!fs.existsSync(E2E_TOKEN_FILE)) {
    throw new Error(`OpenBao token was not written to ${E2E_TOKEN_FILE}`);
  }

  start('api', 'npm', ['run', 'start', '-w', '@lexical-collab/server']);
  await waitForHttp(
    `http://127.0.0.1:${API_PORT}/api/health`,
    'API server',
  );

  // The section folding/outline checks create a document from the vendor
  // policy template. Publish it into the isolated e2e database so the suite
  // never depends on state left by an earlier run.
  await run(
    'npm',
    [
      'run',
      'templates:publish',
      '--',
      'templates/vendor-policy/1.0.0.yaml',
      '--scope',
      'deployment',
    ],
    {env: baseEnv},
  );

  start(
    'web',
    'npm',
    [
      'run',
      'dev',
      '-w',
      '@lexical-collab/web',
      '--',
      '--port',
      String(WEB_PORT),
      '--strictPort',
      '--bypass-lock',
    ],
    {
      VITE_API_URL: '',
      VITE_API_PROXY_TARGET: `http://localhost:${API_PORT}`,
      VITE_COLLAB_URL: `ws://localhost:${COLLAB_PORT}`,
    },
  );
  await waitForHttp(`http://localhost:${WEB_PORT}`, 'web app');

  await run(process.execPath, [path.join(ROOT, 'scripts/e2e.mjs')], {
    env: {...baseEnv, WEB_URL: `http://localhost:${WEB_PORT}`},
  });
}

process.once('SIGINT', () => {
  void teardown().finally(() => process.exit(130));
});
process.once('SIGTERM', () => {
  void teardown().finally(() => process.exit(143));
});

try {
  await main();
  console.log('e2e: all checks passed against real OpenBao and SeaweedFS');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await teardown();
}
