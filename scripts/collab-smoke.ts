import {HocuspocusProvider} from '@hocuspocus/provider';
import * as Y from 'yjs';

import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {mintFromEnvironment} from './lib/token-issuer.mjs';

const API_URL = process.env.COLLAB_API_URL ?? 'http://localhost:3000';
const WS_URL = process.env.COLLAB_WS_URL ?? 'ws://localhost:1234';

function waitForSync(provider: HocuspocusProvider, timeoutMs = 5000) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for sync')),
      timeoutMs,
    );
    provider.on('synced', ({state}) => {
      if (state) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

function connect(documentId: string, token?: string) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: WS_URL,
    name: documentId,
    document: doc,
    token,
  });
  return {doc, provider};
}

async function smokeToken(documentId: string, role = 'owner', name = 'Collab smoke') {
  return mintFromEnvironment({
    actor: {id: name, name},
    bucket: 'default',
    documentId,
    role,
  });
}

async function main() {
  const setupToken = await mintFromEnvironment({
    actor: {id: 'collab-smoke', name: 'Collab smoke'},
    bucket: 'default',
    role: 'owner',
  });
  const created = await fetch(`${API_URL}/api/documents`, {
    method: 'POST',
    headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
    body: JSON.stringify({title: 'Collab smoke'}),
  });
  if (!created.ok) {
    throw new Error(`Create failed: ${created.status}`);
  }
  const createdBody = (await created.json()) as {document: {id: string}};
  const document = createdBody.document;
  const token = await smokeToken(document.id);

  const a = connect(document.id, token);
  const b = connect(document.id, token);
  await Promise.all([waitForSync(a.provider), waitForSync(b.provider)]);

  a.doc.getText('smoke').insert(0, 'hello from A');
  await new Promise((resolve) => setTimeout(resolve, 500));

  if (b.doc.getText('smoke').toString() !== 'hello from A') {
    throw new Error('Client B did not receive the update');
  }
  console.log('realtime sync: ok');

  a.provider.destroy();
  b.provider.destroy();

  const c = connect(document.id, token);
  await waitForSync(c.provider);
  if (c.doc.getText('smoke').toString() !== 'hello from A') {
    throw new Error('Persisted state was not restored');
  }
  console.log('postgres persistence: ok');
  c.provider.destroy();

  async function expectRejected(
    documentId: string,
    connectionToken?: string,
    label = 'connection',
  ) {
    const candidate = connect(documentId, connectionToken);
    const rejected = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000);
      candidate.provider.on('authenticationFailed', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    candidate.provider.destroy();
    if (!rejected) {
      throw new Error(`${label} was not rejected`);
    }
  }

  await expectRejected(
    '00000000-0000-4000-8000-000000000000',
    undefined,
    'Unknown document',
  );
  console.log('unknown document rejected: ok');

  // A wrong-document token has to be minted for a second real document.
  const otherResponse = await fetch(`${API_URL}/api/documents`, {
    method: 'POST',
    headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
    body: JSON.stringify({title: 'Collab smoke (other)'}),
  });
  if (!otherResponse.ok) {
    throw new Error(`Create failed: ${otherResponse.status}`);
  }
  const otherDocument = unwrapCreatedDocument(await otherResponse.json());
  const wrongDocumentToken = await smokeToken(otherDocument.id);
  await expectRejected(
    document.id,
    wrongDocumentToken,
    'Token for a different document',
  );
  console.log('wrong-document token rejected: ok');

  for (const role of ['viewer', 'commenter'] as const) {
    const readOnlyToken = await smokeToken(document.id, role, role);
    const owner = connect(document.id, token);
    const readOnly = connect(document.id, readOnlyToken);
    await Promise.all([waitForSync(owner.provider), waitForSync(readOnly.provider)]);

    const marker = `${role}-write:`;
    readOnly.doc.getText('smoke').insert(0, marker);
    await new Promise((resolve) => setTimeout(resolve, 700));
    if (owner.doc.getText('smoke').toString().includes(marker)) {
      throw new Error(`${role} update reached the owner`);
    }

    owner.provider.destroy();
    readOnly.provider.destroy();
    console.log(`${role} connection is read-only: ok`);
  }

  const auth = {authorization: `Bearer ${token}`};
  await fetch(`${API_URL}/api/documents/${document.id}`, {
    headers: auth,
    method: 'DELETE',
  });
  await fetch(`${API_URL}/api/documents/${otherDocument.id}`, {
    headers: auth,
    method: 'DELETE',
  });

  console.log(JSON.stringify({documentId: document.id}));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
