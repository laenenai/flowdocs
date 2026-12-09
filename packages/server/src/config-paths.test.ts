import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, expect, it} from 'vitest';
import {REPO_ROOT, resolveRepoFile} from './config-paths.js';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, {force: true, recursive: true});
  }
});

it('resolves the documented token file against the repo root from every cwd', () => {
  const documented = '.data/openbao-token';
  const original = process.cwd();
  try {
    process.chdir(REPO_ROOT);
    const fromRepoRoot = resolveRepoFile(documented);
    process.chdir(path.join(REPO_ROOT, 'packages/server'));
    const fromServer = resolveRepoFile(documented);
    expect(fromRepoRoot).toBe(path.join(REPO_ROOT, documented));
    expect(fromServer).toBe(fromRepoRoot);
  } finally {
    process.chdir(original);
  }
});

it('server env points at the init file from app-stack root and packages/server', () => {
  const token = 'openbao-token-fixture';
  const dataDir = path.join(REPO_ROOT, '.data');
  mkdirSync(dataDir, {recursive: true});
  const dir = mkdtempSync(path.join(dataDir, 'token-path-test-'));
  created.push(dir);
  const tokenFile = path.join(dir, 'openbao-token');
  writeFileSync(tokenFile, `${token}\n`, {mode: 0o600});
  // Exactly the repo-relative shape documented in .env.app.example.
  const relativeTokenFile = path.relative(REPO_ROOT, tokenFile);

  const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
  const envModule = pathToFileURL(
    path.join(REPO_ROOT, 'packages/server/src/env.ts'),
  ).href;
  const script = `
    (async () => {
      const [{readFileSync}, {env}] = await Promise.all([
        import('node:fs'),
        import(${JSON.stringify(envModule)}),
      ]);
      process.stdout.write(readFileSync(env.OPENBAO_TOKEN_FILE, 'utf8').trim());
    })().catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `;
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    AUTH_MODE: 'jwt',
    AUTH_ISSUER: 'https://issuer.test.flowdoc.invalid',
    AUTH_PUBLIC_KEY_FILE: '/nonexistent/test-public.pem',
    AUTH_DISABLE_COLLECTION_ROUTES: 'true',
    ENCRYPTION_PROVIDER: 'local',
    STORAGE_PROVIDER: 'local',
    OPENBAO_TOKEN_FILE: relativeTokenFile,
  };

  for (const cwd of [REPO_ROOT, path.join(REPO_ROOT, 'packages/server')]) {
    const result = spawnSync(process.execPath, [tsxCli, '-e', script], {
      cwd,
      encoding: 'utf8',
      env,
    });
    expect(result.stderr).not.toMatch(/Cannot find|ERR_MODULE/);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(token);
  }
});
