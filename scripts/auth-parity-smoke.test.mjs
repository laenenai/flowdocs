import assert from 'node:assert/strict';
import {test} from 'node:test';

import {parityChecks} from './auth-parity-smoke.mjs';

test('the parity plan covers every required assertion', () => {
  assert.deepEqual(parityChecks().map((check) => check.name), [
    'dev routes return 404',
    'anonymous buckets return 401',
    'forged token returns 401',
    'valid token returns 200',
    'admin creates a bucket',
    'encrypted asset round-trip',
  ]);
});
