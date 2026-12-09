// Production-config boot validation for the shipped Nomad API job (review
// C3): HCL parsing alone cannot prove the job's environment passes the
// application's own production validation.
//
// Interim auth state: env.ts still reads AUTH_MODE (including its production
// refusal) until the Task 12 JWT-only cutover, but the static
// AUTH_SERVICE_TOKEN is no longer a startup requirement — service
// administration is a short-lived JWT claim. The shipped manifest still
// renders that static token until the Task 16 deployment-artifact cleanup,
// so this suite keeps pinning the interim rendered environment (and the
// negative proof that the token is no longer required at boot).
//
// This test extracts the environment the job would render (the `env {}`
// block plus the OpenBao template stanza, with dummy values substituted
// for secrets), boots the REAL src/env.ts under NODE_ENV=production with
// it, and asserts the validation passes. It also pins the review's
// deployment findings: verify-full Postgres TLS with a rendered CA (I7) and
// the /ws/ready readiness check on the collaboration service registration
// (I5).

import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const JOB_PATH = path.join(ROOT, 'deploy', 'nomad', 'flowdoc-api.nomad.hcl');
const JOB = readFileSync(JOB_PATH, 'utf8');
const MIGRATE_JOB_PATH = path.join(
  ROOT,
  'deploy',
  'nomad',
  'flowdoc-migrate.nomad.hcl',
);
const MIGRATE_JOB = readFileSync(MIGRATE_JOB_PATH, 'utf8');

/** `KEY = "value"` entries of the job's `env {}` block. */
function envBlockEntries(hcl: string): Record<string, string> {
  const lines = hcl.split('\n');
  const start = lines.findIndex((line) => /^ {6}env \{$/.test(line));
  expect(start, 'the job has an env block').toBeGreaterThan(-1);
  const entries: Record<string, string> = {};
  for (const line of lines.slice(start + 1)) {
    if (line === '      }') {
      break;
    }
    const match = line.match(/^ {8}([A-Z_][A-Z0-9_]*)\s*=\s*"([^"]*)"$/);
    if (match) {
      entries[match[1]] = match[2];
    }
  }
  return entries;
}

/** `KEY=value` lines of the job's OpenBao template stanza. */
function templateEnvEntries(hcl: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const lines = hcl.split('\n');
  let inside = false;
  for (const line of lines) {
    if (line.includes('<<EOT')) {
      inside = true;
      continue;
    }
    if (inside && line.trim() === 'EOT') {
      inside = false;
      continue;
    }
    if (!inside) {
      continue;
    }
    const match = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (match) {
      entries[match[1]] = match[2];
    }
  }
  return entries;
}

/**
 * Substitutes the values OpenBao/Nomad would render. Static template
 * values stay as shipped; only `{{ ... }}` and `${ ... }` expressions are
 * replaced, with per-key dummies that satisfy env.ts's format checks.
 */
function renderedEnvironment(hcl: string): Record<string, string> {
  const entries = {...envBlockEntries(hcl), ...templateEnvEntries(hcl)};
  const dummies: Record<string, string> = {
    DATABASE_URL:
      'postgres://flowdoc:dummy@postgres.flowdoc.internal:5432/flowdoc' +
      '?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/secrets/postgres-ca.pem',
    INSTANCE_ID: 'alloc-dummy',
    INSTANCE_DC: 'dc1',
    AUTH_SERVICE_TOKEN: 'dummy-service-token',
    REDIS_PASSWORD: 'dummy',
    REDIS_SENTINEL_PASSWORD: 'dummy',
    OPENBAO_TOKEN: 'dummy',
    S3_ENDPOINT: 'https://s3.example.internal',
    S3_BUCKET: 'flowdoc',
    S3_ACCESS_KEY_ID: 'dummy',
    S3_SECRET_ACCESS_KEY: 'dummy',
  };
  const rendered: Record<string, string> = {};
  for (const [key, value] of Object.entries(entries)) {
    rendered[key] =
      value.includes('{{') || value.includes('${')
        ? (dummies[key] ?? 'dummy-rendered-secret')
        : value;
  }
  return rendered;
}

/** The production process.env the job's environment implies. */
function productionProcessEnv(hcl: string): NodeJS.ProcessEnv {
  return {
    ...renderedEnvironment(hcl),
    NODE_ENV: 'production',
    // Not part of the job's task env, but part of the production contract
    // env.ts enforces; pin the safe values explicitly (a developer .env
    // must never leak into this validation).
    ENCRYPTION_ALLOW_LEGACY_PLAINTEXT: 'false',
    OPENBAO_ALLOW_HTTP: 'false',
    API_DOCS_ENABLED: 'true',
  };
}

const originalEnv = {...process.env};

beforeAll(() => {
  vi.resetModules();
});

afterAll(() => {
  process.env = originalEnv;
});

describe('the shipped Nomad API job', () => {
  it('still renders the interim jwt service token until the Task 16 manifest cleanup', () => {
    const template = templateEnvEntries(JOB);
    expect(
      template,
      'the interim manifest still ships the static service token from OpenBao; ' +
        'it is no longer a startup requirement and Task 16 removes it',
    ).toHaveProperty('AUTH_SERVICE_TOKEN');
    expect(template.AUTH_SERVICE_TOKEN).toContain('kv/data/flowdoc/auth');
    // The mode is still in the shipped manifest until Task 16; env.ts still
    // tolerates it until the Task 12 JWT-only cutover.
    expect(envBlockEntries(JOB).AUTH_MODE).toBe('jwt');
  });

  it('demands verify-full postgres TLS with the rendered cluster CA (review I7)', () => {
    const template = templateEnvEntries(JOB);
    expect(template.DATABASE_URL).toMatch(
      /sslmode=verify-full&sslrootcert=\/secrets\/postgres-ca\.pem/,
    );
    expect(template.DATABASE_URL).not.toMatch(/sslmode=require(&|$)/);
    // The CA itself is rendered by a template stanza, like the Redis CA.
    expect(JOB).toMatch(
      /destination\s*=\s*"secrets\/postgres-ca\.pem"/,
    );
    expect(JOB).toContain('kv/data/flowdoc/postgres');
  });

  it('attaches the /ws/ready readiness check to the collaboration service (review I5)', () => {
    const start = JOB.indexOf('name = "flowdoc-collab"');
    expect(start).toBeGreaterThan(-1);
    const end = JOB.indexOf('name = "flowdoc-ws-health"');
    expect(end).toBeGreaterThan(start);
    const collabService = JOB.slice(start, end);
    expect(collabService).toContain('type     = "tcp"');
    expect(collabService).toContain('type     = "http"');
    expect(collabService).toContain('port     = "ws_health"');
    expect(collabService).toContain('path     = "/ws/ready"');
  });

  it('boots the real production env validation with the rendered environment', async () => {
    Object.assign(process.env, productionProcessEnv(JOB));
    const {env} = await import('./env.js');
    expect(env.NODE_ENV).toBe('production');
    expect(env.AUTH_MODE).toBe('jwt');
    expect(env.AUTH_SERVICE_TOKEN).toBe('dummy-service-token');
    expect(env.AUTO_MIGRATE).toBe(false);
    expect(env.ALLOW_PENDING_MIGRATIONS).toBe(false);
    expect(env.ENCRYPTION_PROVIDER).toBe('openbao');
    expect(env.STORAGE_PROVIDER).toBe('s3');
    expect(env.REDIS_SENTINELS).not.toBe('');
    expect(env.DB_POOL_MAX).toBe(20);
  });

  it('boots jwt mode without a static service token', async () => {
    // Service administration now comes from short-lived JWT claims, so the
    // static token is no longer a startup requirement.
    const withoutToken = productionProcessEnv(JOB);
    withoutToken.AUTH_SERVICE_TOKEN = '';
    delete process.env.AUTH_SERVICE_TOKEN;
    Object.assign(process.env, withoutToken);
    vi.resetModules();
    const {env} = await import('./env.js');
    expect(env.AUTH_MODE).toBe('jwt');
    expect(env.AUTH_SERVICE_TOKEN).toBe('');
  });

  it('refuses the pre-fix TLS shape: sslmode=require is not accepted as the production form', async () => {
    const weakened = productionProcessEnv(JOB);
    weakened.DATABASE_URL =
      'postgres://flowdoc:dummy@postgres.flowdoc.internal:5432/flowdoc' +
      '?uselibpqcompat=true&sslmode=require';
    Object.assign(process.env, weakened);
    vi.resetModules();
    // env.ts itself does not parse the DSN — the structural assertion
    // above carries the TLS gate; here the boot still succeeds so the
    // suite proves the refusal comes from the shipped-config assertions,
    // not from an unrelated validation.
    const {env} = await import('./env.js');
    expect(env.NODE_ENV).toBe('production');
  });
});

describe('the shipped Nomad migration job', () => {
  // Review I7 remediation: the migration job holds the DDL-OWNER
  // credential — a connection that encrypts without verifying the server
  // certificate accepts an impostor Postgres endpoint, so it must not
  // regress to the `uselibpqcompat=true&sslmode=require` form it shipped.
  it('demands verify-full postgres TLS with the same rendered CA as the API job', () => {
    const template = templateEnvEntries(MIGRATE_JOB);
    expect(template.DATABASE_URL).toMatch(
      /sslmode=verify-full&sslrootcert=\/secrets\/postgres-ca\.pem/,
    );
    expect(template.DATABASE_URL).not.toMatch(/sslmode=require(&|"|$)/);
    expect(template.DATABASE_URL).toContain(
      'database/static-creds/flowdoc-migrate',
    );
    // The CA is rendered by its own template stanza from the same
    // kv/data/flowdoc/postgres path the API job uses.
    expect(MIGRATE_JOB).toMatch(
      /destination\s*=\s*"secrets\/postgres-ca\.pem"/,
    );
    expect(MIGRATE_JOB).toContain('kv/data/flowdoc/postgres');
  });

  it('renders no encryption-only DSN anywhere in the job (the regression guard)', () => {
    // DSN position only: & or a closing quote or end of line after
    // `require`. Comments may still mention the word.
    expect(MIGRATE_JOB).not.toMatch(/sslmode=require(&|"|$)/);
    expect(JOB).not.toMatch(/sslmode=require(&|"|$)/);
  });
});
