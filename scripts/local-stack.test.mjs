import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const compose = readFileSync('docker-compose.yml', 'utf8');
const env = readFileSync('.env.app.example', 'utf8');

test('dev profile defines the production-shaped dependencies', () => {
  for (const service of ['dex', 'openbao', 'seaweedfs', 'openbao-init-dev']) {
    assert.match(compose, new RegExp(`\\n  ${service}:`));
  }
  assert.match(compose, /profiles: \["dev"\]/);
  assert.match(compose, /\.\/\.data:\/token/);
  assert.match(compose, /\.data\/openbao-token/);
});

test('app env is JWT-only and uses OpenBao + S3', () => {
  assert.doesNotMatch(env, /AUTH_MODE|AUTH_SERVICE_TOKEN/);
  assert.match(env, /AUTH_JWKS_URL=http:\/\/localhost:8088\/\.well-known\/jwks\.json/);
  assert.match(env, /ENCRYPTION_PROVIDER=openbao/);
  assert.match(env, /STORAGE_PROVIDER=s3/);
  assert.match(env, /API_BIND_HOST=127\.0\.0\.1/);
});
