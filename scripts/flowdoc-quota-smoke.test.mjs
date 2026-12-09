import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {test} from 'node:test';

test('remote quota target fails fast before minting or requesting', () => {
  const result = spawnSync(process.execPath, ['scripts/flowdoc-quota-smoke.mjs'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      COLLAB_API_TOKEN: '',
      COLLAB_API_TOKEN_FILE: '',
      COLLAB_API_URL: 'https://remote.invalid',
      FLOWDOC_SMOKE_ALLOW_REMOTE: '1',
    },
    timeout: 10_000,
  });

  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /COLLAB_API_TOKEN or COLLAB_API_TOKEN_FILE is required when targeting a remote API/,
  );
  assert.doesNotMatch(result.stdout, /token minted/);
});
