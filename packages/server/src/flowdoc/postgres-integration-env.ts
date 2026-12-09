// Test-only environment setup for the FlowDoc Postgres integration suite.
//
// postgres.integration.test.ts imports this module first so it runs before
// any module that transitively loads src/env.ts (which reads DATABASE_URL at
// import time) and before db-pool.ts creates the shared pool. ESM evaluates
// a file's imports in source order, so a leading side-effect import is all
// that is needed.
//
// When TEST_DATABASE_URL is unset the suite skips and nothing below runs:
// this module must never change the environment of the skipping case. When
// it is set, TEST_DATABASE_URL always wins over DATABASE_URL (a local .env
// may point the server at a long-lived development database), and the same
// safe provider defaults CI uses (scripts/ci.mjs and the GitHub workflow)
// are applied — but only for values that are still unset, so an explicit
// configuration always wins.
//
// Auth is not configured here: Vitest's setup file installs the per-worker
// Ed25519 issuer. Running one integration file outside Vitest requires
// AUTH_ISSUER, AUTH_AUDIENCE, and AUTH_PUBLIC_KEY_FILE to be supplied.

import {randomBytes} from 'node:crypto';

/**
 * The normalized (trimmed) test database URL. The integration suite gates on
 * exactly this value — never on the raw environment variable — so a
 * whitespace-only TEST_DATABASE_URL counts as absent: the suite skips and
 * nothing is forced onto DATABASE_URL.
 */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

/** Set `name` only when it is unset or blank (the convention env.ts uses). */
function defaultEnv(name: string, value: string): void {
  if ((process.env[name] ?? '').trim() === '') {
    process.env[name] = value;
  }
}

if (TEST_DATABASE_URL !== '') {
  process.env.DATABASE_URL = TEST_DATABASE_URL;

  // The local providers are the only ones a disposable test database can use
  // without external services. Blank means unset (the .env.example
  // convention), so a present-but-empty value must not win here.
  defaultEnv('NODE_ENV', 'test');
  defaultEnv('ENCRYPTION_PROVIDER', 'local');
  defaultEnv('STORAGE_PROVIDER', 'local');

  // The local key provider needs a master key. A fresh process-local key is
  // fine because this suite deletes every document it encrypts; a real key
  // from .env or the caller's environment is left untouched and used instead.
  defaultEnv('ENCRYPTION_DEV_KEY', randomBytes(32).toString('base64'));
}
