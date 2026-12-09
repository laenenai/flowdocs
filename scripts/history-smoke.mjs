import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {mintFromEnvironment} from './lib/token-issuer.mjs';

const BASE = process.env.API_URL ?? 'http://localhost:3000';

function auth(token) {
  return {authorization: `Bearer ${token}`};
}

async function smokeToken(documentId, role, name) {
  return mintFromEnvironment({
    actor: {id: name, name},
    bucket: 'default',
    documentId,
    role,
  });
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, options);
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${options.method ?? 'GET'} ${path} -> ${response.status} ${body}`);
  }
  return body ? JSON.parse(body) : null;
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

const aliceSetupToken = await mintFromEnvironment({
  actor: {id: 'Alice', name: 'Alice'},
  bucket: 'default',
  role: 'owner',
});
const created = await request('/api/documents', {
  method: 'POST',
  headers: {...auth(aliceSetupToken), 'content-type': 'application/json'},
  body: JSON.stringify({ title: 'History smoke' }),
});
const id = unwrapCreatedDocument(created).id;
const aliceToken = await smokeToken(id, 'owner', 'Alice');
const bobToken = await smokeToken(id, 'editor', 'Bob');

try {
  const initial = await request(`/api/documents/${id}/history`, {
    headers: auth(aliceToken),
  });
  if (initial.versions.length !== 1 || initial.versions[0].summary !== 'Document created') {
    throw new Error(`Unexpected initial history: ${JSON.stringify(initial)}`);
  }
  if (initial.versions[0].actor.name !== 'Alice') {
    throw new Error('Initial version was not attributed to Alice');
  }
  console.log('initial version + actor: ok');

  await request(`/api/documents/${id}/markdown`, {
    method: 'PUT',
    headers: {...auth(bobToken), 'content-type': 'application/json'},
    body: JSON.stringify({
      markdown: '# Bob was here\n\nFirst paragraph.\n\nSecond paragraph.',
    }),
  });

  const edited = await waitFor(
    'Bob version',
    () => request(`/api/documents/${id}/history`, {headers: auth(aliceToken)}),
    (result) =>
      result.versions.length >= 2 &&
      result.versions[0].actor.name === 'Bob',
  );
  const bobVersion = edited.versions[0];
  if (!bobVersion.summary.includes('block')) {
    throw new Error(`Unreadable summary: ${bobVersion.summary}`);
  }
  console.log(`attribution + summary: ok (${bobVersion.summary})`);

  const detail = await request(`/api/documents/${id}/history/${bobVersion.id}`, {
    headers: auth(aliceToken),
  });
  if (!detail.version.markdown.includes('Bob was here')) {
    throw new Error('Version preview did not include the edited Markdown');
  }
  console.log('version preview: ok');

  const creation = edited.versions[edited.versions.length - 1];
  await request(`/api/documents/${id}/history/${creation.id}/restore`, {
    method: 'POST',
    headers: auth(aliceToken),
  });

  const restoredMarkdown = await waitFor(
    'restore',
    () => request(`/api/documents/${id}/markdown`, {headers: auth(aliceToken)}),
    (result) => result.markdown === '',
  );
  if (restoredMarkdown.markdown !== '') {
    throw new Error('Restore did not return to the initial empty document');
  }

  const restored = await waitFor(
    'restore version',
    () => request(`/api/documents/${id}/history`, {headers: auth(aliceToken)}),
    (result) => result.versions.some((version) => version.summary.startsWith('Restored version')),
  );
  if (restored.versions[0].actor.name !== 'Alice') {
    throw new Error('Restore was not attributed to Alice');
  }
  console.log('restore + new history entry: ok');

  const after = await request(`/api/documents/${id}/history`, {
    headers: auth(aliceToken),
  });
  if (after.versions.length < 3) {
    throw new Error('Restore did not append a version');
  }
  console.log('history is append-only: ok');
} finally {
  await fetch(`${BASE}/api/documents/${id}`, {
    method: 'DELETE',
    headers: auth(aliceToken),
  });
}

console.log('history smoke: all checks passed');
