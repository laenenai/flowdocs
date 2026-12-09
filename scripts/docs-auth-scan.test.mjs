import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

// Current-facing docs, manifests, and generated guides. apps/web,
// scripts/e2e*.mjs, and scripts/tree-authoring-e2e.mjs are deliberately
// tree-v1-owned and excluded; historical plans/specs under docs/superpowers
// are excluded because they record the retired design.
const FILES = [
  'README.md',
  '.env.example',
  'deploy/nomad/flowdoc-api.nomad.hcl',
  'deploy/vm/README.md',
  'docker-compose.yml',
  'docker-compose.multi.yml',
  'docker-compose.ha.yml',
  'docs/getting-started.md',
  'docs/operations.md',
  'docs/SECURITY.md',
  'docs/API.md',
  'docs/http-api.md',
  'docs/editor.md',
  'docs/troubleshooting.md',
  'docs/concepts.md',
  'docs/glossary.md',
  'docs/templates.md',
  'docs/runbooks/flowdoc-import-export.md',
  'docs/mcp.md',
  'docs/adr/0012-jwt-roles-and-enforcement.md',
  'docs/adr/0016-buckets-and-path-scoped-access.md',
  'docs/adr/0021-ci-and-executable-verification.md',
  'docs/embedding-guide.html',
  'docs/guide.html',
];

const FORBIDDEN =
  /AUTH_MODE|AUTH_SERVICE_TOKEN|ALLOW_UNSAFE_PUBLIC_DEV_AUTH|\/api\/dev\/token|\/api\/auth\/config/;

test('current-facing docs and manifests are dev-auth-free', () => {
  for (const file of FILES) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), FORBIDDEN, file);
  }
});

test('Nomad sets explicit container binds and the JWT contract', () => {
  const nomad = readFileSync('deploy/nomad/flowdoc-api.nomad.hcl', 'utf8');
  assert.match(nomad, /API_BIND_HOST\s*=\s*"0\.0\.0\.0"/);
  assert.match(nomad, /COLLAB_BIND_HOST\s*=\s*"0\.0\.0\.0"/);
  assert.match(nomad, /AUTH_ISSUER\s*=/);
  assert.match(nomad, /AUTH_AUDIENCE\s*=/);
});

test('the full Compose server profile is JWT-configured and container-bound', () => {
  const compose = readFileSync('docker-compose.yml', 'utf8');
  const start = compose.indexOf('  server:');
  const end = compose.indexOf('  dex:');
  assert.ok(start !== -1 && end > start, 'server service block');
  const server = compose.slice(start, end);
  assert.match(server, /API_BIND_HOST: 0\.0\.0\.0/);
  assert.match(server, /COLLAB_BIND_HOST: 0\.0\.0\.0/);
  assert.match(server, /AUTH_ISSUER:/);
  assert.match(server, /AUTH_AUDIENCE:/);
  assert.match(server, /AUTH_JWKS_URL:/);
  assert.match(server, /AUTH_PUBLIC_KEY_FILE:/);
});
