import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {remoteAuthToken, resolveRemoteToken} from './remote-auth.mjs';

test('uses an explicit remote token', () => {
  assert.equal(remoteAuthToken({CHAOS_AUTH_TOKEN: ' token '}, 'CHAOS'), 'token');
});

test('reads a token file and trims it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'flowdoc-remote-auth-'));
  try {
    const file = path.join(dir, 'token');
    writeFileSync(file, ' file-token \n');
    assert.equal(
      remoteAuthToken({LOAD_AUTH_TOKEN_FILE: file}, 'LOAD'),
      'file-token',
    );
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('fails fast without a remote token, naming the actionable env vars', () => {
  assert.throws(
    () => remoteAuthToken({}, 'LOAD'),
    /LOAD_AUTH_TOKEN or LOAD_AUTH_TOKEN_FILE is required/,
  );
  assert.throws(
    () => remoteAuthToken({CHAOS_AUTH_TOKEN_FILE: '/definitely/missing'}, 'CHAOS'),
    /CHAOS_AUTH_TOKEN_FILE is set but unreadable/,
  );
});

test('resolves the quota smoke external token or token file', () => {
  const options = {
    fileVar: 'COLLAB_API_TOKEN_FILE',
    hint: 'cannot mint remotely',
    label: 'a remote API',
    tokenName: 'COLLAB_API_TOKEN',
  };
  assert.equal(
    resolveRemoteToken({COLLAB_API_TOKEN: ' remote-token '}, options),
    'remote-token',
  );
  assert.throws(
    () => resolveRemoteToken({}, options),
    /COLLAB_API_TOKEN or COLLAB_API_TOKEN_FILE is required when targeting a remote API/,
  );
});
