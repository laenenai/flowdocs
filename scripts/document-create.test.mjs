import assert from 'node:assert/strict';
import {readdirSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {unwrapCreatedDocument} from './lib/document-create.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

test('unwraps the canonical tree-v1 document creation envelope', () => {
  const document = unwrapCreatedDocument({
    document: {id: 'doc-1', bucket: 'default', key: 'trees/doc-1', kind: 'tree'},
    treeVersion: 1,
    rootId: 'root-1',
    template: {id: 'flowdoc/blank-tree', version: '1.0.0'},
    placementMap: {root: 'root-1'},
  });
  assert.equal(document.id, 'doc-1');
  assert.equal(document.kind, 'tree');
});

test('rejects the pre-tree-v1 top-level id shape', () => {
  assert.throws(
    () => unwrapCreatedDocument({id: 'doc-1', bucket: 'default'}),
    /canonical `document` envelope/,
  );
});

test('rejects an envelope without a document id', () => {
  assert.throws(
    () => unwrapCreatedDocument({document: {bucket: 'default'}}),
    /canonical `document` envelope/,
  );
});

test('every script that unwraps a creation envelope imports the helper', () => {
  for (const name of readdirSync(scriptDir)) {
    if (!/\.(mjs|ts)$/.test(name)) continue;
    const source = readFileSync(path.join(scriptDir, name), 'utf8');
    if (!source.includes('unwrapCreatedDocument(')) continue;
    assert.match(
      source,
      /import\s*\{[^}]*unwrapCreatedDocument[^}]*\}\s*from\s*['"]\.\/lib\/document-create\.mjs['"]/,
      `${name} uses unwrapCreatedDocument without importing it`,
    );
  }
});
