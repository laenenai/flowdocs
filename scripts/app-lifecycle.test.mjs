import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function runAppDatabase(args, appDatabaseURL = '') {
  return spawnSync(process.execPath, ['scripts/app-db.mjs', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {...process.env, APP_DATABASE_URL: appDatabaseURL},
    timeout: 10_000,
  });
}

test('app database derivation preserves connection settings and uses the requested unique name', async () => {
  const {deriveAppDatabaseURL} = await import('./app-stack.mjs');

  const derived = deriveAppDatabaseURL(
    'postgres://app:secret@db.example:55432/flowdoc_showcase?sslmode=disable',
    'flowdoc_app_e2e_4242',
  );

  assert.equal(
    derived,
    'postgres://app:secret@db.example:55432/flowdoc_app_e2e_4242?sslmode=disable',
  );
});

test('app database commands refuse credentialed positional URLs', () => {
  const secret = 'positional-secret-must-not-leak';
  const result = runAppDatabase(['drop', `postgres://app:${secret}@127.0.0.1:1/flowdoc_app_e2e_1`]);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /node scripts\/app-db\.mjs ensure\|drop/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
});

test('app database commands read the URL from the environment without logging its password', () => {
  const secret = 'environment-secret-must-not-leak';
  const result = runAppDatabase(
    ['ensure'],
    `postgres://app:${secret}@127.0.0.1:1/flowdoc_app_e2e_1?connect_timeout=1`,
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /app-db ensure failed/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
});

test('e2e teardown drops the owned database and removes the key when stopping fails', async () => {
  const {cleanupAppE2E} = await import('./app-e2e-cleanup.mjs');
  const actions = [];
  const stopError = new Error('stop failed');

  await assert.rejects(cleanupAppE2E({
    stop: async () => {
      actions.push('stop');
      throw stopError;
    },
    dropDatabase: async () => {
      actions.push('drop');
    },
    removeSigningKey: () => {
      actions.push('key');
    },
  }), stopError);

  assert.deepEqual(actions, ['stop', 'drop', 'key']);
});

test('e2e teardown removes the key when the owned database drop fails', async () => {
  const {cleanupAppE2E} = await import('./app-e2e-cleanup.mjs');
  const actions = [];
  const dropError = new Error('drop failed');

  await assert.rejects(cleanupAppE2E({
    stop: async () => {
      actions.push('stop');
    },
    dropDatabase: async () => {
      actions.push('drop');
      throw dropError;
    },
    removeSigningKey: () => {
      actions.push('key');
    },
  }), dropError);

  assert.deepEqual(actions, ['stop', 'drop', 'key']);
});
