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

function runValidate(filename: string) {
  const file = path.join(FIXTURES, filename);
  return spawnSync(TSX, [CLI, '--validate', file], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {...process.env, DATABASE_URL: ''},
  });
}

const schemaOneTree = `schema: 1
kind: tree
id: flowdoc/test-tree
version: 1.0.0
defaultLocale: en
label:
  en: Test tree
workflow:
  id: flowdoc/single-review
  version: 1
authoring:
  presence: optional
  removal: subtree
  addChildren: any
  minChildren: 0
  maxChildren: null
  renamable: true
  movable:
    reorder: true
    reparent: true
acl:
  owner:
    label:
      en: Owner
    capabilities: [read, comment, edit, review, manage_tree]
sectionTypes:
  overview:
    label:
      en: Overview
    content:
      kind: document
    review: required
    blocks:
      - key: summary
        type: paragraph
        label:
          en: Summary
        required: true
        instructions:
          en: Write a short summary.
    checks:
      - id: summary-filled
        kind: block_filled
        block: summary
        message: Fill in the summary before submitting.
tree:
  root:
    key: root
    type: overview
    label:
      en: Test tree
    authoring:
      presence: required
      removal: forbid
      addChildren: any
      minChildren: 0
      maxChildren: null
      renamable: true
      movable:
        reorder: false
        reparent: false
    children: []
`;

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

describe('templates:validate CLI', () => {
  it('validates and prints a schema-1 tree manifest', () => {
    writeFileSync(path.join(FIXTURES, 'tree.yaml'), schemaOneTree);
    const result = runValidate('tree.yaml');

    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('template flowdoc/test-tree@1.0.0 schema 1');
    expect(result.stdout).toContain('manifest hash:');
    expect(result.stdout).toContain('"kind":"tree"');
  });

  it('rejects a schema-2 document with the tree-only parser', () => {
    writeFileSync(path.join(FIXTURES, 'legacy.yaml'), schemaTwoDocument);
    const result = runValidate('legacy.yaml');

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/schema must be 1/i);
    expect(result.stdout).not.toContain('manifest hash:');
  });
});
