/**
 * CI database phase. Starts an empty, disposable PostgreSQL container, applies
 * migrations, checks status, validates the schema-1 tree starter, runs the
 * workspace tests with TEST_DATABASE_URL, checks migration idempotency, then
 * removes the container.
 */
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PROJECT = 'lexical-ci';
const PORT = '5435';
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

try {
  compose('--profile', 'e2e', 'up', '-d', '--wait', 'db-e2e', 'redis');
  run('npm', ['run', 'db:migrate']);
  run('npm', ['run', 'db:migrate:status']);
  // Malformed template YAML must fail the gate before anything is published.
  run('npm', [
    'run',
    'templates:validate',
    '--',
    'templates/tree-starter/1.0.0.yaml',
  ]);
  run('npm', ['test']);

  run('npm', ['run', 'db:migrate']);
  run('npm', ['run', 'db:migrate:status']);
  console.log(
    'ci database: migrate, status, tests, and idempotent rerun are clean',
  );
} finally {
  compose('--profile', 'e2e', 'down', '-v', '--remove-orphans');
}
