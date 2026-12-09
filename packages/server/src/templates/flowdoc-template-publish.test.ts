import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {afterAll, describe, expect, it} from 'vitest';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const CLI = path.join(ROOT, 'scripts/flowdoc-template-publish.ts');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const FIXTURES = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-publish-cli-'));

afterAll(() => {
  rmSync(FIXTURES, {recursive: true, force: true});
});

function runValidate(file: string) {
  return spawnSync(TSX, [CLI, '--validate', file], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {...process.env, DATABASE_URL: ''},
  });
}

const schemaTwoDocument = `schema: 2
id: legacy-policy
version: 1.0.0
defaultLocale: en
label:
  en: Legacy policy
sections:
  - key: body
    label:
      en: Body
blocks:
  - key: title
    type: heading
    label:
      en: Title
    required: true
checks: []
`;

const STARTER = path.join(ROOT, 'templates/tree-starter/1.0.0.yaml');

describe('templates:validate CLI', () => {
  it('validates the committed schema-1 tree starter', () => {
    const result = runValidate(STARTER);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('template flowdoc/tree-starter@1.0.0 schema 1');
    expect(result.stdout).toContain('manifest hash:');
    expect(result.stdout).toContain('"kind":"tree"');
  });

  it('rejects a schema-2 document with the tree-only parser', () => {
    writeFileSync(path.join(FIXTURES, 'legacy.yaml'), schemaTwoDocument);
    const result = runValidate(path.join(FIXTURES, 'legacy.yaml'));

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/schema must be 1/i);
    expect(result.stdout).not.toContain('manifest hash:');
  });
});
