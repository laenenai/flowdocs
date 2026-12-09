import assert from 'node:assert/strict';
import {test} from 'node:test';

import {unwrapCreatedDocument} from './lib/document-create.mjs';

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
