import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

// In-scope for this JWT-only migration. tree-authoring-e2e.mjs is deliberately
// excluded: it drives apps/web, whose browser client obtains credentials from
// the retired dev route. The tree-v1 project owns that script and deletes it
// together with apps/web; adding an E2E_ACCESS_TOKEN compatibility path is
// explicitly out of scope.
const IN_SCOPE = [
  'auth-parity-smoke.mjs',
  'chaos-multi-instance.mjs', 'ci.mjs', 'collab-smoke.ts', 'crypto-smoke.mjs',
  'flowdoc-quota-smoke.mjs', 'flowdoc-smoke.mjs', 'history-smoke.mjs',
  'load-collab.mjs', 'multi-instance-e2e.mjs', 'security-multi-instance.mjs',
  'translation-smoke.mjs', 'tree-collaboration-security-e2e.mjs',
  'tree-multi-instance-e2e.mjs', 'tree-shared-socket-spike.mjs',
];

// This harness is allowed to name the removed route only to assert that it is
// gone (a 404 check); it must not mint from it.
const REMOVED_ROUTE_404_ASSERTIONS = new Set([
  'auth-parity-smoke.mjs',
  'security-multi-instance.mjs',
]);

// The parity smoke deletes inherited dev variables defensively so a developer
// shell cannot change its behavior. It never mints from or trusts them.
const ENV_CLEANUP_ONLY = new Set(['auth-parity-smoke.mjs']);

test('in-scope scripts do not use dev auth', () => {
  for (const name of IN_SCOPE) {
    const source = readFileSync(`scripts/${name}`, 'utf8');
    if (!REMOVED_ROUTE_404_ASSERTIONS.has(name)) {
      assert.doesNotMatch(source, /\/api\/dev\/token/, name);
    }
    if (!ENV_CLEANUP_ONLY.has(name)) {
      assert.doesNotMatch(source, /AUTH_MODE/, name);
    }
  }
});

test('remote profiles require an externally minted token', () => {
  for (const [file, prefix] of [
    ['load-collab.mjs', 'LOAD'],
    ['chaos-multi-instance.mjs', 'CHAOS'],
  ]) {
    const source = readFileSync(`scripts/${file}`, 'utf8');
    assert.match(
      source,
      new RegExp(`remoteAuthToken\\(process\\.env, '${prefix}'\\)`),
      `${file} must resolve ${prefix}_AUTH_TOKEN for remote targets`,
    );
  }
});
