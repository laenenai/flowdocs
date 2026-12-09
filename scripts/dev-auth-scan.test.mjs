import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const IN_SCOPE = [
  'chaos-multi-instance.mjs', 'ci.mjs', 'collab-smoke.ts', 'crypto-smoke.mjs',
  'flowdoc-quota-smoke.mjs', 'flowdoc-smoke.mjs', 'history-smoke.mjs',
  'load-collab.mjs', 'multi-instance-e2e.mjs', 'security-multi-instance.mjs',
  'translation-smoke.mjs', 'tree-authoring-e2e.mjs',
  'tree-collaboration-security-e2e.mjs', 'tree-multi-instance-e2e.mjs',
  'tree-shared-socket-spike.mjs',
];

test('in-scope scripts do not use dev auth', () => {
  for (const name of IN_SCOPE) {
    const source = readFileSync(`scripts/${name}`, 'utf8');
    assert.doesNotMatch(source, /\/api\/dev\/token/, name);
    assert.doesNotMatch(source, /AUTH_MODE/, name);
  }
});
