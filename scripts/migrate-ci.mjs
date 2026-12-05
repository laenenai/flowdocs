/**
 * CI migration smoke: start a disposable PostgreSQL container with an empty
 * data directory, apply every migration, check status, then remove it.
 *
 * This proves both directions of the migration contract: an empty database
 * migrates cleanly, and a rerun reports no pending work.
 */
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PROJECT = 'lexical-ci';
const PORT = '5435';
const DATABASE_URL = `postgres://lexical:lexical@127.0.0.1:${PORT}/lexical`;

function run(command, args, env = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: {...process.env, ...env},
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
  compose('--profile', 'e2e', 'up', '-d', '--wait', 'db-e2e');
  run('npm', ['run', 'db:migrate'], {DATABASE_URL});
  run('npm', ['run', 'db:migrate:status'], {DATABASE_URL});
  run('npm', ['run', 'db:migrate'], {DATABASE_URL});
  console.log('migrations: fresh apply, status check, and rerun are clean');
} finally {
  compose('--profile', 'e2e', 'down', '-v', '--remove-orphans');
}
