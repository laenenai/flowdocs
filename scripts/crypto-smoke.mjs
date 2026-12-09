/**
 * Verifies that document and history rows are stored as ciphertext while the
 * HTTP API still returns plaintext to authenticated readers.
 *
 * Requires the dev stack and Postgres. Run: npm run smoke:crypto
 */
import pg from 'pg';

import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {mintFromEnvironment} from './lib/token-issuer.mjs';

const BASE = process.env.API_URL ?? 'http://localhost:3000';
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgres://lexical:lexical@localhost:5434/lexical';
const SECRET = 'Crypto smoke secret 42';
const {Client} = pg;

function auth(token) {
  return {authorization: `Bearer ${token}`};
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, options);
  const body = await response.text();
  if (!response.ok) {
    throw new Error(
      `${options.method ?? 'GET'} ${path} -> ${response.status} ${body}`,
    );
  }
  return body ? JSON.parse(body) : null;
}

async function smokeToken(documentId, role, name) {
  return mintFromEnvironment({
    actor: {id: name, name},
    bucket: 'default',
    documentId,
    role,
  });
}

async function waitFor(label, read, predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) {
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${label} timed out; last value: ${JSON.stringify(last)}`);
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const client = new Client({connectionString: DATABASE_URL});
await client.connect();

let documentId;
let token;
try {
  const setupToken = await mintFromEnvironment({
    actor: {id: 'Crypto smoke', name: 'Crypto smoke'},
    bucket: 'default',
    role: 'owner',
  });
  const created = await request('/api/documents', {
    method: 'POST',
    headers: {...auth(setupToken), 'content-type': 'application/json'},
    body: JSON.stringify({title: 'Crypto smoke'}),
  });
  documentId = unwrapCreatedDocument(created).id;
  token = await smokeToken(documentId, 'owner', 'Crypto smoke');

  await request(`/api/documents/${documentId}/markdown`, {
    method: 'PUT',
    headers: {...auth(token), 'content-type': 'application/json'},
    body: JSON.stringify({markdown: `# Encrypted\n\n${SECRET}\n`}),
  });

  const history = await waitFor(
    'encrypted history version',
    () => request(`/api/documents/${documentId}/history`, {headers: auth(token)}),
    (result) => result.versions.length >= 2,
  );

  // Allow Hocuspocus's debounced database store to flush.
  await new Promise((resolve) => setTimeout(resolve, 1500));

  const document = (
    await client.query(
      `SELECT state, encryption, state_nonce, state_tag
         FROM documents
        WHERE id = $1`,
      [documentId],
    )
  ).rows[0];
  assert(document !== undefined, 'document row missing');
  assert(
    document.encryption === 'aes-256-gcm-v1',
    `document encryption marker was ${document.encryption}`,
  );
  assert(Buffer.isBuffer(document.state), 'document state is not bytea');
  assert(
    !document.state.includes(Buffer.from(SECRET, 'utf8')),
    'document state contains plaintext',
  );
  assert(document.state_nonce.length === 12, 'document nonce is not 12 bytes');
  assert(document.state_tag.length === 16, 'document tag is not 16 bytes');
  console.log('documents.state is ciphertext: ok');

  const key = (
    await client.query(
      `SELECT wrapped_dek, key_version, provider
         FROM document_keys
        WHERE document_id = $1`,
      [documentId],
    )
  ).rows[0];
  assert(key !== undefined, 'document_keys row missing');
  assert(key.wrapped_dek.length > 0, 'wrapped DEK is empty');
  assert(Number.isInteger(key.key_version), 'key version is invalid');
  assert(key.provider === 'local' || key.provider === 'openbao', 'unknown provider');
  console.log(`document key is wrapped (${key.provider} v${key.key_version}): ok`);

  const versions = (
    await client.query(
      `SELECT id, state, encryption, state_nonce, state_tag
         FROM document_versions
        WHERE document_id = $1
        ORDER BY id ASC`,
      [documentId],
    )
  ).rows;
  assert(versions.length >= 2, 'history rows missing');
  for (const version of versions) {
    assert(
      version.encryption === 'aes-256-gcm-v1',
      `history ${version.id} is not encrypted`,
    );
    assert(
      !version.state.includes(Buffer.from(SECRET, 'utf8')),
      `history ${version.id} contains plaintext`,
    );
    assert(version.state_nonce.length === 12, `history ${version.id} nonce invalid`);
    assert(version.state_tag.length === 16, `history ${version.id} tag invalid`);
  }
  console.log(`${versions.length} history rows are ciphertext: ok`);

  const markdown = await request(`/api/documents/${documentId}/markdown`, {
    headers: auth(token),
  });
  assert(markdown.markdown.includes(SECRET), 'authenticated markdown read failed');

  const latest = history.versions[0];
  const detail = await request(
    `/api/documents/${documentId}/history/${latest.id}`,
    {headers: auth(token)},
  );
  assert(
    detail.version.markdown.includes(SECRET),
    'authenticated history read failed',
  );
  console.log('encrypted reads through the API: ok');
} finally {
  if (documentId !== undefined && token !== undefined) {
    await fetch(`${BASE}/api/documents/${documentId}`, {
      method: 'DELETE',
      headers: auth(token),
    });
    const remaining = await client.query(
      'SELECT count(*)::int AS count FROM document_keys WHERE document_id = $1',
      [documentId],
    );
    assert(
      remaining.rows[0].count === 0,
      'document key was not removed with its document',
    );
    console.log('document key cascades on delete: ok');
  }
  await client.end();
}

console.log('crypto smoke: all checks passed');
