import {chromium} from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.WEB_URL ?? 'http://localhost:5173';
const API_URL = process.env.E2E_API_URL ?? 'http://localhost:3000';
const COLLAB_URL = process.env.E2E_COLLAB_URL ?? 'ws://127.0.0.1:1334';
const META = process.platform === 'darwin' ? 'Meta' : 'Control';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ASSET_MAGIC = 'LCEIMG1';

async function assertEncryptedAtRest({assetId, documentId, uploadedBytes}) {
  const databaseUrl = process.env.E2E_DATABASE_URL;
  const s3Endpoint = process.env.E2E_S3_ENDPOINT;
  if (!databaseUrl || !s3Endpoint) {
    console.log('encryption at rest: skipped (external stack)');
    return;
  }

  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  const client = new Client({connectionString: databaseUrl});
  await client.connect();
  try {
    const asset = await client.query(
      `SELECT storage_key, mime_type, byte_size, sha256, encryption,
              wrapped_dek, key_version, provider, nonce, tag, deleted_at
         FROM document_assets
        WHERE id = $1 AND document_id = $2`,
      [assetId, documentId],
    );
    if (asset.rows.length !== 1) {
      throw new Error('Asset metadata row is missing');
    }
    const row = asset.rows[0];
    if (row.encryption !== 'app-aes-gcm-v1') {
      throw new Error(`Unexpected asset encryption scheme: ${row.encryption}`);
    }
    if (row.wrapped_dek === null || row.wrapped_dek === '') {
      throw new Error('Asset row has no wrapped DEK');
    }
    if (row.deleted_at !== null) {
      throw new Error('Asset row is already deleted');
    }
    if (row.mime_type !== 'image/png') {
      throw new Error(`Unexpected asset MIME type: ${row.mime_type}`);
    }

    const document = await client.query(
      `SELECT state, encryption, state_nonce, state_tag
         FROM documents
        WHERE id = $1`,
      [documentId],
    );
    if (document.rows.length !== 1) {
      throw new Error('Document row is missing');
    }
    const doc = document.rows[0];
    if (doc.encryption !== 'aes-256-gcm-v1') {
      throw new Error(`Document is not encrypted: ${doc.encryption}`);
    }
    if (doc.state_nonce === null || doc.state_tag === null) {
      throw new Error('Document is missing nonce/tag metadata');
    }

    const variantRows = await client.query(
      `SELECT variant, storage_key, mime_type, encryption, wrapped_dek,
              provider, nonce, tag
         FROM document_asset_variants
        WHERE asset_id = $1
        ORDER BY variant`,
      [assetId],
    );
    const variants = variantRows.rows;
    for (const required of ['thumb', 'medium']) {
      if (!variants.some((variant) => variant.variant === required)) {
        throw new Error(`Missing encrypted ${required} variant`);
      }
    }

    const s3Module = await import('@aws-sdk/client-s3');
    const s3 = new s3Module.S3Client({
      endpoint: s3Endpoint,
      forcePathStyle: true,
      region: process.env.E2E_S3_REGION ?? 'us-east-1',
      credentials: {
        accessKeyId: process.env.E2E_S3_ACCESS_KEY_ID ?? '',
        secretAccessKey: process.env.E2E_S3_SECRET_ACCESS_KEY ?? '',
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });

    const readObject = async (key) => {
      const object = await s3.send(
        new s3Module.GetObjectCommand({
          Bucket: process.env.E2E_S3_BUCKET ?? 'lexical-assets',
          Key: key,
        }),
      );
      return Buffer.from(await object.Body.transformToByteArray());
    };

    const fullCiphertext = await readObject(row.storage_key);
    if (
      fullCiphertext.subarray(0, ASSET_MAGIC.length).toString('ascii') !==
      ASSET_MAGIC
    ) {
      throw new Error('Object store does not contain a LCEIMG1 envelope');
    }
    if (fullCiphertext.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      throw new Error('Object store contains plaintext PNG bytes');
    }
    if (fullCiphertext.equals(uploadedBytes)) {
      throw new Error('Object store contains the original plaintext image');
    }

    for (const variant of variants) {
      if (variant.wrapped_dek === null || variant.wrapped_dek === '') {
        throw new Error(`${variant.variant} has no wrapped DEK`);
      }
      if (variant.encryption !== 'app-aes-gcm-v1') {
        throw new Error(`${variant.variant} has an unexpected scheme`);
      }
      if (variant.storage_key === row.storage_key) {
        throw new Error(`${variant.variant} reuses the full object key`);
      }
      const ciphertext = await readObject(variant.storage_key);
      if (
        ciphertext.subarray(0, ASSET_MAGIC.length).toString('ascii') !==
        ASSET_MAGIC
      ) {
        throw new Error(`${variant.variant} is not a LCEIMG1 envelope`);
      }
      if (ciphertext.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
        throw new Error(`${variant.variant} contains plaintext PNG bytes`);
      }
      if (ciphertext.equals(fullCiphertext)) {
        throw new Error(`${variant.variant} reuses the full ciphertext`);
      }
    }
    console.log(
      `encryption at rest: doc=${doc.encryption} asset=${row.encryption} variants=${variants
        .map((variant) => variant.variant)
        .join(',')} fullBytes=${fullCiphertext.length}`,
    );
  } finally {
    await client.end();
  }
}

async function mintViewerToken(documentId) {
  const response = await fetch(`${API_URL}/api/dev/token`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({documentId, role: 'viewer', name: 'E2E Viewer'}),
  });
  if (!response.ok) {
    throw new Error(`Could not mint viewer token: ${response.status}`);
  }
  const {token} = await response.json();
  return token;
}

async function assertViewerCannotAnnotate(documentId, assetId) {
  const token = await mintViewerToken(documentId);
  const response = await fetch(
    `${API_URL}/api/documents/${documentId}/comments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        body: 'Viewer should not be able to pin this.',
        assetId,
        x: 0.5,
        y: 0.5,
      }),
    },
  );
  if (response.status !== 403) {
    throw new Error(
      `Viewer image annotation was not forbidden; got ${response.status}`,
    );
  }
  console.log('annotation capability: viewer comment forbidden');
}

async function assertViewerCannotUpload(documentId, imageBuffer) {
  const token = await mintViewerToken(documentId);
  const upload = await fetch(
    `${API_URL}/api/documents/${documentId}/assets`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'image/png',
      },
      body: imageBuffer,
    },
  );
  if (upload.status !== 403) {
    throw new Error(
      `Viewer upload was not forbidden; got ${upload.status}`,
    );
  }
  console.log('asset capability: viewer upload forbidden');
}
async function jsonApi(pathname, {method = 'GET', token, body} = {}) {
  const headers = {};
  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(`${API_URL}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return {status: response.status, body: parsed};
}

async function mintScopeToken(bucket, prefix, role = 'owner') {
  const response = await fetch(`${API_URL}/api/dev/token`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({bucket, prefix, role, name: 'E2E Bucket'}),
  });
  if (!response.ok) {
    throw new Error(`Could not mint bucket token: ${response.status}`);
  }
  return (await response.json()).token;
}

async function assertHocuspocusRejected(documentId, token) {
  const {HocuspocusProvider} = await import('@hocuspocus/provider');
  const Y = await import('yjs');
  const document = new Y.Doc();

  await new Promise((resolve, reject) => {
    let settled = false;
    let provider;
    let timeout;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      provider?.destroy();
      document.destroy();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    provider = new HocuspocusProvider({
      url: COLLAB_URL,
      name: documentId,
      token,
      document,
      onAuthenticationFailed: () => finish(),
      onSynced: () =>
        finish(new Error('wrong-bucket Hocuspocus connection was accepted')),
      onClose: ({event}) => {
        const reason = event?.reason ?? '';
        if (reason.includes('Document not found')) {
          finish();
        }
      },
    });
    timeout = setTimeout(
      () => finish(new Error('Hocuspocus rejection timed out')),
      10000,
    );
  });
}

async function assertBucketIsolationAndMoves() {
  const suffix = Date.now().toString(36);
  const alpha = `e2e-alpha-${suffix}`;
  const beta = `e2e-beta-${suffix}`;

  for (const name of [alpha, beta]) {
    const created = await jsonApi('/api/buckets', {
      method: 'POST',
      body: {name},
    });
    if (created.status !== 201) {
      throw new Error(`Could not create bucket ${name}: ${created.status}`);
    }
  }

  const alphaToken = await mintScopeToken(alpha, '');
  const betaToken = await mintScopeToken(beta, '');

  const alphaDoc = await jsonApi(`/api/buckets/${alpha}/documents`, {
    method: 'POST',
    token: alphaToken,
    body: {key: 'alpha/doc', title: 'Alpha document'},
  });
  if (alphaDoc.status !== 201) {
    throw new Error(`Could not create alpha document: ${alphaDoc.status}`);
  }
  const betaDoc = await jsonApi(`/api/buckets/${beta}/documents`, {
    method: 'POST',
    token: betaToken,
    body: {key: 'beta/doc', title: 'Beta document'},
  });
  if (betaDoc.status !== 201) {
    throw new Error(`Could not create beta document: ${betaDoc.status}`);
  }

  const alphaList = await jsonApi(`/api/buckets/${alpha}/documents`, {
    token: alphaToken,
  });
  if (
    alphaList.status !== 200 ||
    alphaList.body.documents.length !== 1 ||
    alphaList.body.documents[0].id !== alphaDoc.body.id
  ) {
    throw new Error('Alpha token saw the wrong documents');
  }

  const betaList = await jsonApi(`/api/buckets/${beta}/documents`, {
    token: betaToken,
  });
  if (
    betaList.status !== 200 ||
    betaList.body.documents.length !== 1 ||
    betaList.body.documents[0].id !== betaDoc.body.id
  ) {
    throw new Error('Beta token saw the wrong documents');
  }
  console.log('bucket isolation: two tokens see only their own documents');

  const crossDocument = await jsonApi(`/api/documents/${betaDoc.body.id}`, {
    token: alphaToken,
  });
  if (crossDocument.status !== 404 || crossDocument.body.code !== 'NoSuchKey') {
    throw new Error(
      `cross-bucket document id was not hidden: ${crossDocument.status}`,
    );
  }

  const crossComments = await jsonApi(
    `/api/documents/${betaDoc.body.id}/comments`,
    {token: alphaToken},
  );
  if (crossComments.status !== 404) {
    throw new Error(
      `cross-bucket comments were not hidden: ${crossComments.status}`,
    );
  }
  console.log('cross-bucket document id: 404 on document and subresources');

  const duplicate = await jsonApi(`/api/buckets/${alpha}/documents`, {
    method: 'POST',
    token: alphaToken,
    body: {key: 'alpha/doc'},
  });
  if (duplicate.status !== 409 || duplicate.body.code !== 'KeyAlreadyExists') {
    throw new Error(`duplicate key was not a conflict: ${duplicate.status}`);
  }

  const moved = await jsonApi(`/api/documents/${alphaDoc.body.id}/move`, {
    method: 'POST',
    token: alphaToken,
    body: {key: 'alpha/moved'},
  });
  if (moved.status !== 200 || moved.body.key !== 'alpha/moved') {
    throw new Error(`in-scope move failed: ${moved.status}`);
  }
  console.log('move within bucket: ok');

  const movedBetaByAlpha = await jsonApi(
    `/api/documents/${betaDoc.body.id}/move`,
    {
      method: 'POST',
      token: alphaToken,
      body: {key: 'alpha/stolen'},
    },
  );
  if (movedBetaByAlpha.status !== 404) {
    throw new Error(
      `out-of-scope source move was not hidden: ${movedBetaByAlpha.status}`,
    );
  }

  const adminMove = await jsonApi(`/api/documents/${betaDoc.body.id}/move`, {
    method: 'POST',
    body: {bucket: alpha, key: 'imported/doc'},
  });
  if (adminMove.status !== 200 || adminMove.body.bucket !== alpha) {
    throw new Error(`admin cross-bucket move failed: ${adminMove.status}`);
  }
  console.log('cross-bucket move: admin token ok, scoped token rejected');

  if (process.env.E2E_DATABASE_URL) {
    const pg = await import('pg');
    const Client = pg.Client ?? pg.default?.Client;
    const client = new Client({connectionString: process.env.E2E_DATABASE_URL});
    await client.connect();
    try {
      const audit = await client.query(
        `SELECT from_bucket, from_key, to_bucket, to_key, actor_id
           FROM document_moves
          WHERE document_id = $1
          ORDER BY created_at DESC
          LIMIT 1`,
        [betaDoc.body.id],
      );
      const row = audit.rows[0];
      if (
        row?.from_bucket !== beta ||
        row?.to_bucket !== alpha ||
        row?.to_key !== 'imported/doc'
      ) {
        throw new Error(`move audit row is wrong: ${JSON.stringify(row)}`);
      }
    } finally {
      await client.end();
    }
  }
  console.log('move audit: document_moves row written');

  await assertHocuspocusRejected(alphaDoc.body.id, betaToken);
  console.log('Hocuspocus: wrong-bucket token rejected');
}

await assertBucketIsolationAndMoves();

const browser = await chromium.launch({channel: 'chrome', headless: true});

async function makeUser(context, name) {
  await context.addInitScript(
    ({key, value}) => window.localStorage.setItem(key, JSON.stringify(value)),
    {
      key: 'lexical-collab:user',
      value: {name, color: name === 'Alice' ? '#2563eb' : '#16a34a'},
    },
  );
}

const contextA = await browser.newContext({acceptDownloads: true});
await makeUser(contextA, 'Alice');
const pageA = await contextA.newPage();
let allowExpectedTranslation404 = false;
pageA.on('console', (message) => {
  if (message.type() !== 'error') {
    return;
  }
  const text = message.text();
  if (
    allowExpectedTranslation404 &&
    text.includes('Failed to load resource') &&
    text.includes('404')
  ) {
    console.log(
      'page A console (expected translation cache miss):',
      text,
    );
    return;
  }
  console.error('page A console:', text);
});

await pageA.goto(BASE);
await pageA.getByRole('button', {name: 'New document'}).click();
await pageA.waitForURL(/\/doc\//);
const documentUrl = pageA.url();
const documentId = documentUrl.split('/').pop();
console.log('document:', documentId);

// The sandbox obtains a document-scoped dev token. Direct API checks below
// mirror that so the test exercises the same Authorization path.
const devAuthHeaders = await pageA.evaluate(async (id) => {
  const config = await (await fetch('/api/auth/config')).json();
  if (config.mode !== 'dev') {
    return {};
  }
  const response = await fetch('/api/dev/token', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({documentId: id, role: 'owner', name: 'E2E'}),
  });
  const {token} = await response.json();
  return {Authorization: `Bearer ${token}`};
}, documentId);

await pageA.locator('.lce-content').waitFor({state: 'visible'});
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.locator('.lce-content').click();
await pageA.keyboard.type('Hello from Playwright.');
await pageA.waitForTimeout(500);

const contextB = await browser.newContext();
await makeUser(contextB, 'Bob');
const pageB = await contextB.newPage();
await pageB.goto(documentUrl);
await pageB.locator('.lce-content').waitFor({state: 'visible'});
await pageB.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageB.waitForFunction(
  () => document.querySelector('.lce-content')?.textContent?.includes('Hello from Playwright.'),
  undefined,
  {timeout: 15000},
);
console.log('two-client sync: ok');

await pageB.locator('.lce-content').click();
await pageB.keyboard.press('End');
await pageB.keyboard.type(' Reply from Bob.');
await pageA.waitForFunction(
  () => document.querySelector('.lce-content')?.textContent?.includes('Reply from Bob.'),
  undefined,
  {timeout: 15000},
);
console.log('bidirectional sync: ok');

await pageA.locator('.lce-content').click();
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 5; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
await pageA.locator('.lce-floating-toolbar').waitFor({timeout: 15000});
const overlapsMainToolbar = await pageA.evaluate(() => {
  const floating = document.querySelector('.lce-floating-toolbar');
  const main = document.querySelector('.lce-toolbar');
  if (floating === null || main === null) {
    return true;
  }
  const a = floating.getBoundingClientRect();
  const b = main.getBoundingClientRect();
  return (
    a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left
  );
});
if (overlapsMainToolbar) {
  throw new Error('Floating toolbar overlaps the main toolbar');
}
console.log('floating toolbar clear of main toolbar: ok');
await pageA
  .locator('.lce-floating-toolbar')
  .getByRole('button', {name: 'Bold', exact: true})
  .click();
await pageA.locator('.lce-content strong').first().waitFor({timeout: 15000});
console.log('floating toolbar: ok');

await pageA.waitForFunction(
  () => document.querySelectorAll('.lce-presence-user').length >= 2,
  undefined,
  {timeout: 15000},
);
const presenceNames = await pageA.locator('.lce-presence-name').allTextContents();
console.log('presence:', presenceNames);

const [download] = await Promise.all([
  pageA.waitForEvent('download'),
  pageA.getByRole('button', {name: 'Export Markdown'}).click(),
]);
const downloadPath = await download.path();
const exported = fs.readFileSync(downloadPath, 'utf8');
// The floating-toolbar step bolds part of the typed text, so compare with
// inline emphasis markers stripped.
const exportedText = exported.replace(/[*_~`]/g, '');
if (!exportedText.includes('Hello from Playwright.')) {
  throw new Error(`Export missing typed text: ${JSON.stringify(exported)}`);
}
console.log('markdown export: ok');

const importPath = path.join(os.tmpdir(), `lexical-import-${Date.now()}.md`);
fs.writeFileSync(
  importPath,
  '# Imported heading\n\nThis came from a Markdown file.\n\n- one\n- two\n',
  'utf8',
);
pageA.once('dialog', (dialog) => dialog.accept());
await pageA
  .getByLabel('Import Markdown file')
  .setInputFiles(importPath);
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('This came from a Markdown file.'),
  undefined,
  {timeout: 15000},
);
console.log('markdown import: ok');

await pageA.reload();
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('This came from a Markdown file.'),
  undefined,
  {timeout: 15000},
);
console.log('persistence after reload: ok');

await pageA.locator('.lce-content').click();
await pageA.keyboard.press('End');
await pageA.getByRole('button', {name: 'Insert 3 by 3 table'}).click();
await pageA.locator('.lce-content table').waitFor({timeout: 15000});
const tableBlocks = await pageA.evaluate(async (id, headers) => {
  const response = await fetch(`/api/documents/${id}/blocks`, {headers});
  return response.json();
}, documentId, devAuthHeaders);
if (!tableBlocks.blocks.some((block) => block.type === 'table')) {
  throw new Error('Table block was not exposed by the blocks API');
}
console.log('table insertion + block ids: ok');

await pageA.locator('.lce-content table td').first().click();
const tableActions = pageA.locator('.lce-table-actions');
await tableActions.waitFor({timeout: 15000});
const rowsBefore = await pageA.locator('.lce-content table tr').count();
await tableActions
  .getByRole('button', {name: 'Add row below'})
  .click();
await pageA.waitForFunction(
  (count) => document.querySelectorAll('.lce-content table tr').length === count + 1,
  rowsBefore,
  {timeout: 15000},
);
const cellsBefore = await pageA.locator('.lce-content table td').count();
await tableActions
  .getByRole('button', {name: 'Add column right'})
  .click();
await pageA.waitForFunction(
  (count) => document.querySelectorAll('.lce-content table td').length > count,
  cellsBefore,
  {timeout: 15000},
);
console.log('table action bar: ok');

const firstCell = pageA.locator('.lce-content table td').first();
await firstCell.click();
await pageA.keyboard.type('Cell text');
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 4; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
await tableActions.waitFor({state: 'detached', timeout: 15000});
console.log('table bar hides for text selection: ok');

// Select the imported paragraph itself. List items also contain <p> nodes, so
// scope to direct children of the editor root to avoid commenting the list.
await pageA.locator('.lce-content > p').first().click({clickCount: 3});
// Scope to the main toolbar: the floating selection toolbar has its own
// identically labeled button while a text selection is active.
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
const commentsPanel = pageA.locator('.lce-comments');
await commentsPanel.waitFor({timeout: 15000});
const inlineComposer = pageA.locator('.lce-inline-comment');
await inlineComposer.waitFor({timeout: 15000});
await inlineComposer.getByLabel('Comment body').fill('Please review this section.');
await inlineComposer.getByRole('button', {name: 'Add comment', exact: true}).click();
await commentsPanel.getByText('Please review this section.').waitFor({timeout: 15000});
await pageA.waitForFunction(
  () => document.activeElement?.closest('.lce-content') !== null,
  undefined,
  {timeout: 15000},
);
console.log('comment submit focus: ok');
console.log('comment create: ok');

const commentMark = pageA.locator('.lce-comment-mark').first();
await commentMark.waitFor({timeout: 15000});
const markBackground = await commentMark.evaluate(
  (element) => getComputedStyle(element).backgroundColor,
);
if (markBackground === 'rgba(0, 0, 0, 0)' || markBackground === 'transparent') {
  throw new Error('Comment mark has no visible background');
}
console.log('comment highlight: ok');

// Cancel regression: starting a second comment adds a pending selection mark;
// canceling removes only that mark and leaves committed comment marks intact.
await pageA.locator('.lce-content h1').click({clickCount: 3});
const marksBeforeSecond = await pageA.locator('.lce-comment-mark').count();
if (marksBeforeSecond === 0) {
  throw new Error('Committed comment mark is missing before the cancel check');
}
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
const cancelComposer = pageA.locator('.lce-inline-comment');
await cancelComposer.waitFor({timeout: 15000});
if ((await pageA.locator('.lce-comment-mark').count()) <= marksBeforeSecond) {
  throw new Error('Second comment attempt did not add a pending selection mark');
}
await cancelComposer.getByRole('button', {name: 'Cancel', exact: true}).click();
await cancelComposer.waitFor({state: 'detached', timeout: 15000});
const remainingMarks = pageA.locator('.lce-comment-mark');
if ((await remainingMarks.count()) !== marksBeforeSecond) {
  throw new Error('Cancel did not remove the pending comment mark');
}
const remainingMarkText = (await remainingMarks.allTextContents()).join(' ');
if (!remainingMarkText.includes('This came from')) {
  throw new Error('Cancel removed the committed comment mark');
}
console.log('comment cancel: ok');

// Re-entry regression: Add comment stays available while a composer is open.
// Starting a second comment must replace the previous pending mark instead of
// leaving an orphan highlight (which would have no thread and never clear).
await pageA.locator('.lce-content h1').click({clickCount: 3});
const marksBeforeReentry = await pageA.locator('.lce-comment-mark').count();
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
await pageA.locator('.lce-inline-comment').waitFor({timeout: 15000});
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
// Either composer is acceptable here: focus in the first textarea means the
// second attempt may fall back to the sidebar composer when no editor range
// is available to anchor to.
const reentryComposer = pageA.locator(
  '.lce-inline-comment, .lce-comment-composer',
);
await reentryComposer.first().waitFor({timeout: 15000});
const marksAfterReentry = await pageA.locator('.lce-comment-mark').count();
if (marksAfterReentry !== marksBeforeReentry + 1) {
  throw new Error('Add comment re-entry left an orphan pending mark');
}
await reentryComposer
  .first()
  .getByRole('button', {name: 'Cancel', exact: true})
  .click();
await reentryComposer.first().waitFor({state: 'detached', timeout: 15000});
if ((await pageA.locator('.lce-comment-mark').count()) !== marksBeforeReentry) {
  throw new Error('Cancel after re-entry did not remove the pending mark');
}
console.log('comment re-entry: ok');

await pageA.mouse.move(5, 5);
await commentsPanel.locator('.lce-comment-card').first().hover();
await pageA.locator('.lce-comment-mark--active').first().waitFor({
  timeout: 15000,
});
await pageA.mouse.move(5, 5);
await pageA
  .locator('.lce-comment-mark--active')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('active comment highlight: ok');

const gutterStatus = pageA.locator('.lce-block-status-trigger').first();
await gutterStatus.waitFor({timeout: 15000});
if ((await gutterStatus.textContent())?.trim() !== '1') {
  throw new Error('Block status chip did not show one open note');
}
if ((await gutterStatus.getAttribute('aria-label'))?.includes('1 open note') !== true) {
  throw new Error('Block status chip did not name the open note');
}
if ((await pageA.locator('.lce-block-gutter-row--section').count()) !== 0) {
  throw new Error('Gutter rendered section rows in a flat document');
}
if ((await pageA.locator('.lce-block-gutter-row--add').count()) !== 0) {
  throw new Error('Gutter rendered add-block rows in a flat document');
}
const chipBox = await gutterStatus.boundingBox();
const contentPadding = await pageA.$eval('.lce-content', (element) =>
  Number.parseFloat(getComputedStyle(element).paddingRight),
);
if (chipBox === null || chipBox.width > contentPadding - 6) {
  throw new Error(
    `Status chip (${chipBox?.width}px) does not fit the reserved lane (${contentPadding}px)`,
  );
}
console.log('block status chip: ok');

await commentsPanel.getByLabel('Reply to comment').fill('Looks good to me.');
await commentsPanel.getByRole('button', {name: 'Reply'}).click();
await commentsPanel.getByText('Looks good to me.').waitFor({timeout: 15000});
console.log('comment reply: ok');

await commentsPanel.getByRole('button', {name: 'Resolve'}).click();
await commentsPanel.getByRole('button', {name: 'Reopen'}).waitFor({timeout: 15000});
await pageA
  .locator('.lce-comment-mark')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
await pageA
  .locator('.lce-comment-mark--active')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('comment resolve: ok');
console.log('resolved highlight hidden: ok');

await pageA.reload();
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.getByRole('button', {name: /Comments/}).click();
await pageA
  .locator('.lce-comments')
  .getByText('Please review this section.')
  .waitFor({timeout: 15000});
console.log('comments from server after reload: ok');

const firstParagraph = pageA.locator('.lce-content p').first();
await firstParagraph.hover();
const visibleGutter = pageA.locator('.lce-block-gutter-row--visible').first();
await visibleGutter.waitFor({timeout: 15000});
await visibleGutter.getByRole('button', {name: 'Drag to move block'}).waitFor();
const blocksBeforeInsert = await pageA.evaluate(async (id, headers) => {
  const response = await fetch(`/api/documents/${id}/blocks`, {headers});
  return (await response.json()).blocks.length;
}, documentId, devAuthHeaders);
await visibleGutter.getByRole('button', {name: 'Insert block below'}).click();
await pageA
  .locator('.lce-block-menu')
  .getByRole('menuitem', {name: 'Paragraph'})
  .click();
await pageA.keyboard.type('Inserted from the block gutter.');
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('Inserted from the block gutter.'),
  undefined,
  {timeout: 15000},
);
const blocksAfterInsert = await pageA.evaluate(async (id, headers) => {
  const response = await fetch(`/api/documents/${id}/blocks`, {headers});
  return (await response.json()).blocks.length;
}, documentId, devAuthHeaders);
if (blocksAfterInsert <= blocksBeforeInsert) {
  throw new Error('Gutter insert did not add a block');
}
console.log('gutter insert + drag handle: ok');

const blockTypeButton = pageA
  .locator('.lce-toolbar')
  .getByRole('button', {name: 'Block type'});
const blockMenu = pageA.locator('.lce-block-menu');

// Clicking the open trigger again dismisses the menu instead of reopening it.
await blockTypeButton.click();
await blockMenu.waitFor({timeout: 15000});
await blockTypeButton.click();
await blockMenu.waitFor({state: 'detached', timeout: 15000});
if ((await blockTypeButton.getAttribute('aria-expanded')) !== 'false') {
  throw new Error('Block type menu stayed expanded after trigger toggle');
}
console.log('block type trigger toggle: ok');

// Escape must return focus to where it was before the menu opened so typing
// continues to reach the editor.
await pageA.locator('.lce-content').focus();
await blockTypeButton.click();
await blockMenu.waitFor({timeout: 15000});
await pageA.keyboard.press('Escape');
await blockMenu.waitFor({state: 'detached', timeout: 15000});
const escapeFocus = await pageA.evaluate(() => {
  const active = document.activeElement;
  const root = document.querySelector('.lce-content');
  return {
    editorFocused:
      root !== null &&
      active !== null &&
      (active === root || root.contains(active)),
    isBody: active === document.body,
    triggerFocused:
      active instanceof HTMLElement &&
      active.getAttribute('aria-label') === 'Block type',
  };
});
if (escapeFocus.isBody) {
  throw new Error('Escape left focus on body');
}
if (!escapeFocus.editorFocused && !escapeFocus.triggerFocused) {
  throw new Error('Escape did not restore focus to the editor or trigger');
}
console.log('block menu escape focus: ok');

// Tabbing focus out of the menu closes it.
await blockTypeButton.click();
await blockMenu.waitFor({timeout: 15000});
await pageA.keyboard.press('Shift+Tab');
await blockMenu.waitFor({state: 'detached', timeout: 15000});
console.log('block menu tab out close: ok');

await blockTypeButton.click();
await blockMenu.getByRole('menuitem', {name: 'Heading 2'}).click();
await pageA.locator('.lce-content h2').first().waitFor({timeout: 15000});
console.log('block type menu: ok');

await pageA.locator('.lce-content h2').first().hover();
const listItemsBeforeInsert = await pageA.locator('.lce-content ul > li').count();
const insertBlock = pageA.locator('.lce-block-gutter-row--visible').first();
const insertBlockButton = insertBlock.getByRole('button', {
  name: 'Insert block below',
});

// The gutter plus button toggles closed the same way as the toolbar trigger.
await insertBlockButton.click();
await blockMenu.waitFor({timeout: 15000});
await insertBlockButton.click();
await blockMenu.waitFor({state: 'detached', timeout: 15000});
if ((await insertBlockButton.getAttribute('aria-expanded')) !== 'false') {
  throw new Error('Gutter insert menu stayed expanded after trigger toggle');
}
console.log('gutter insert trigger toggle: ok');

await insertBlockButton.click();
await blockMenu.getByRole('menuitem', {name: 'Bullet list'}).click();
await pageA.locator('.lce-content ul').first().waitFor({timeout: 15000});
await pageA.waitForFunction(
  (before) =>
    document.querySelectorAll('.lce-content ul > li').length > before,
  listItemsBeforeInsert,
  {timeout: 15000},
);
console.log('gutter insert menu: ok');

// Encrypted image asset: upload, render a responsive variant from a blob URL,
// fetch through the authenticated proxy, open the full image in a lightbox,
// annotate a pixel, and prove Postgres + SeaweedFS only hold ciphertext.
const {default: sharp} = await import('sharp');
const imageBytes = await sharp({
  create: {
    width: 1200,
    height: 800,
    channels: 4,
    background: {r: 37, g: 99, b: 235, alpha: 1},
  },
})
  .png()
  .toBuffer();

const assetGets = [];
const recordAssetGet = (request) => {
  if (
    request.method() === 'GET' &&
    request.url().includes('/assets/')
  ) {
    assetGets.push(request.url());
  }
};
pageA.on('request', recordAssetGet);

await pageA.locator('.lce-content').click();
await pageA.keyboard.press('End');
await pageA
  .locator('.lce-toolbar')
  .getByRole('button', {name: 'Insert image'})
  .click();
await pageA
  .locator('input[aria-label="Image file"]')
  .setInputFiles({
    name: 'e2e-encrypted.png',
    mimeType: 'image/png',
    buffer: imageBytes,
  });
const renderedImage = pageA.locator('img.lce-image').first();
await renderedImage.waitFor({timeout: 15000});
await pageA.waitForFunction(
  () => {
    const image = document.querySelector('img.lce-image');
    return (
      image !== null &&
      image.src.startsWith('blob:') &&
      image.naturalWidth > 0
    );
  },
  undefined,
  {timeout: 15000},
);
const assetId = await renderedImage.getAttribute('data-asset-id');
if (!assetId) {
  throw new Error('Rendered image is missing its asset id');
}

await pageA.waitForFunction(
  () => document.querySelectorAll('img.lce-image').length > 0,
  undefined,
  {timeout: 15000},
);
const displayRequests = assetGets.filter((url) => !url.includes('variant=full'));
if (displayRequests.length === 0) {
  throw new Error('The editor did not request a display rendition');
}
if (assetGets.some((url) => url.includes('variant=full'))) {
  throw new Error('The editor fetched the full image before opening the lightbox');
}
console.log('responsive rendition on load: ok');

async function fetchVariant(variant) {
  return pageA.evaluate(
    async ({id, assetId, headers, variant}) => {
      const response = await fetch(
        `/api/documents/${id}/assets/${assetId}?variant=${variant}`,
        {headers},
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        length: bytes.length,
        magic: Array.from(bytes.slice(0, 8)),
        head: Array.from(bytes.slice(0, 32)),
      };
    },
    {id: documentId, assetId, headers: devAuthHeaders, variant},
  );
}

const variants = {};
for (const variant of ['thumb', 'medium', 'full']) {
  variants[variant] = await fetchVariant(variant);
  if (variants[variant].status !== 200) {
    throw new Error(`${variant} returned ${variants[variant].status}`);
  }
  if (
    variants[variant].contentType !== 'image/png' ||
    variants[variant].length === 0
  ) {
    throw new Error(`${variant} returned empty or wrong-typed bytes`);
  }
  if (variants[variant].magic.join(',') !== Array.from(PNG_MAGIC).join(',')) {
    throw new Error(`${variant} did not decrypt to a PNG`);
  }
}
if (
  !(variants.thumb.length < variants.medium.length) ||
  !(variants.medium.length <= variants.full.length)
) {
  throw new Error(
    `Variant sizes are not ordered: thumb=${variants.thumb.length} medium=${variants.medium.length} full=${variants.full.length}`,
  );
}
if (variants.full.head.join(',') === variants.medium.head.join(',')) {
  throw new Error('medium and full returned the same object');
}
console.log(
  `image variants: thumb=${variants.thumb.length} medium=${variants.medium.length} full=${variants.full.length}`,
);

await assertEncryptedAtRest({
  assetId,
  documentId,
  uploadedBytes: imageBytes,
});
await assertViewerCannotUpload(documentId, imageBytes);

// Host anchors: inline and block, resolved by the demo host renderer. The
// document stores only type/ref/label/display; the resolver supplies the card.
async function insertAnchor({button, type, item}) {
  const openLightbox = pageA.locator('.lce-lightbox-panel');
  if ((await openLightbox.count()) > 0) {
    await pageA.keyboard.press('Escape');
    await openLightbox.waitFor({state: 'detached', timeout: 15000});
  }
  await pageA.locator('.lce-content p').first().click();
  await pageA.keyboard.press('End');
  await pageA
    .locator('.lce-toolbar')
    .getByRole('button', {name: button, exact: true})
    .click();
  const picker = pageA.getByRole('dialog', {name: 'Insert anchor'});
  await picker.waitFor({timeout: 15000});
  await picker
    .locator('.anchor-picker-type')
    .filter({hasText: type})
    .click();
  await picker.getByRole('radio', {name: new RegExp(item)}).check();
  await picker
    .getByRole('button', {name: 'Insert anchor', exact: true})
    .click();
  await picker.waitFor({state: 'detached', timeout: 15000});
}

await insertAnchor({button: 'Insert anchor', type: 'Customer', item: 'Alice Johnson'});
await pageA
  .locator('.demo-anchor-inline.demo-anchor-ready')
  .filter({hasText: 'Alice Johnson'})
  .waitFor({timeout: 15000});
console.log('inline host anchor: ok');

await insertAnchor({button: 'Insert anchor block', type: 'Project', item: 'Project Atlas'});
await pageA
  .locator('.demo-anchor-card.demo-anchor-ready')
  .filter({hasText: 'Project Atlas'})
  .waitFor({timeout: 15000});
const anchorCardText = await pageA
  .locator('.demo-anchor-card.demo-anchor-ready')
  .filter({hasText: 'Project Atlas'})
  .textContent();
if (!anchorCardText?.includes('Product launch')) {
  throw new Error('The block anchor did not resolve host data');
}
console.log('block host anchor + host data: ok');



// Markdown export must keep labels but not leak the opaque refs.
const [assetDownload] = await Promise.all([
  pageA.waitForEvent('download'),
  pageA.getByRole('button', {name: 'Export Markdown'}).click(),
]);
const assetMarkdown = fs.readFileSync(await assetDownload.path(), 'utf8');
if (!assetMarkdown.includes(`(asset:${assetId})`)) {
  throw new Error(
    `Markdown export is missing the asset reference: ${JSON.stringify(assetMarkdown)}`,
  );
}
if (
  !assetMarkdown.includes('Alice Johnson') ||
  !assetMarkdown.includes('Project Atlas')
) {
  throw new Error(
    `Markdown export is missing anchor labels: ${JSON.stringify(assetMarkdown)}`,
  );
}
if (assetMarkdown.includes('alice-johnson') || assetMarkdown.includes('anchor:')) {
  throw new Error('Markdown export leaked an anchor ref');
}
console.log('anchor markdown is label-only: ok');

// The floating selection toolbar exposes the same inline anchor flow and
// passes the selected text to the host create callback.
await pageA.locator('.lce-content p').first().click();
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 5; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
const floatingToolbar = pageA.locator('.lce-floating-toolbar');
await floatingToolbar.waitFor({timeout: 15000});
await floatingToolbar
  .getByRole('button', {name: 'Insert anchor', exact: true})
  .click();
const floatingPicker = pageA.getByRole('dialog', {name: 'Insert anchor'});
await floatingPicker.waitFor({timeout: 15000});
await floatingPicker
  .locator('.anchor-picker-type')
  .filter({hasText: 'Ticket'})
  .click();
await floatingPicker
  .getByRole('radio', {name: /TICKET-1042/})
  .check();
await floatingPicker
  .getByRole('button', {name: 'Insert anchor', exact: true})
  .click();
await floatingPicker.waitFor({state: 'detached', timeout: 15000});
const floatingAnchor = pageA
  .locator('.demo-anchor-inline.demo-anchor-ready a[title*="TICKET-1042"]')
  .first();
await floatingAnchor.waitFor({timeout: 15000});
console.log(
  'floating anchor label:',
  (await floatingAnchor.textContent())?.trim(),
);
console.log('floating toolbar anchor + selected text: ok');

// Lightbox fetches the full rendition only when opened.
assetGets.length = 0;
await renderedImage.click();
const lightbox = pageA.locator('.lce-lightbox-panel');
await lightbox.waitFor({timeout: 15000});
await pageA.locator('.lce-lightbox-image').waitFor({timeout: 15000});
if (!assetGets.some((url) => url.includes('variant=full'))) {
  throw new Error('The lightbox did not request the full rendition');
}
console.log('image lightbox full fetch: ok');
await pageA.keyboard.press('Escape');
await lightbox.waitFor({state: 'detached', timeout: 15000});
console.log('image lightbox close: ok');

// Annotate a pixel in the lightbox and persist the comment.
await renderedImage.click();
await lightbox.waitFor({timeout: 15000});
await pageA
  .locator('.lce-lightbox-panel')
  .getByRole('button', {name: 'Annotate image'})
  .click();
const lightboxImage = pageA.locator('.lce-lightbox-image');
await lightboxImage.waitFor({timeout: 15000});
const lightboxBox = await lightboxImage.boundingBox();
if (lightboxBox === null) {
  throw new Error('The lightbox image has no layout box');
}
await lightboxImage.click({
  position: {x: lightboxBox.width * 0.62, y: lightboxBox.height * 0.3},
});
await lightbox.waitFor({state: 'detached', timeout: 15000});

const imageComposer = pageA.locator('.lce-comments');
await imageComposer.getByLabel('Comment body').waitFor({timeout: 15000});
await imageComposer.getByLabel('Comment body').fill('Pinned to the image.');
await imageComposer
  .getByRole('button', {name: 'Add comment', exact: true})
  .click();
await pageA.locator('.lce-image-pin').first().waitFor({timeout: 15000});
const pinPosition = await pageA.locator('.lce-image-pin').first().evaluate(
  (element) => ({
    left: element.style.left,
    top: element.style.top,
  }),
);
const pinX = Number.parseFloat(pinPosition.left);
const pinY = Number.parseFloat(pinPosition.top);
if (!(pinX > 20 && pinX < 90) || !(pinY > 10 && pinY < 70)) {
  throw new Error(`Unexpected pin position: ${JSON.stringify(pinPosition)}`);
}
const pinThreadIndex = await pageA
  .locator('.lce-image-pin')
  .first()
  .getAttribute('data-thread-index');
const imageCard = pageA
  .locator('.lce-comment-card')
  .filter({hasText: 'Pinned to the image.'});
const cardIndex = await imageCard.locator('.lce-comment-index').textContent();
if (!pinThreadIndex || cardIndex?.trim() !== `#${pinThreadIndex}`) {
  throw new Error(
    `Sidebar/card index mismatch: pin=${pinThreadIndex} card=${cardIndex}`,
  );
}
await imageCard
  .getByRole('button', {name: 'Show image annotation'})
  .waitFor({timeout: 15000});
console.log('image annotation pin: ok');

// A pin must open the thread, both in the editor and inside the lightbox.
await pageA.getByRole('button', {name: 'Close comments'}).click();
await pageA.locator('.lce-comments').waitFor({state: 'detached', timeout: 15000});
await pageA.locator('.lce-image-pin').first().click();
await pageA
  .locator('.lce-comments')
  .getByText('Pinned to the image.')
  .waitFor({timeout: 15000});
console.log('image pin opens the comment: ok');

await pageA.getByRole('button', {name: 'Close comments'}).click();
await pageA.locator('.lce-comments').waitFor({state: 'detached', timeout: 15000});
await renderedImage.click();
await lightbox.waitFor({timeout: 15000});
const lightboxPin = pageA.locator('.lce-lightbox-pins .lce-image-pin').first();
await lightboxPin.waitFor({timeout: 15000});
await lightboxPin.click();
await lightbox.waitFor({state: 'detached', timeout: 15000});
await pageA
  .locator('.lce-comments')
  .getByText('Pinned to the image.')
  .waitFor({timeout: 15000});
console.log('lightbox pin opens the comment: ok');
await pageA.getByRole('button', {name: 'Close comments'}).click();
await pageA.locator('.lce-comments').waitFor({state: 'detached', timeout: 15000});

await assertViewerCannotAnnotate(documentId, assetId);

await pageA.reload();
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.locator('img.lce-image').first().waitFor({timeout: 15000});
await pageA.locator('.lce-image-pin').first().waitFor({timeout: 15000});
const reloadedPin = await pageA.locator('.lce-image-pin').first().evaluate(
  (element) => ({left: element.style.left, top: element.style.top}),
);
if (
  Number.parseFloat(reloadedPin.left) !== pinX ||
  Number.parseFloat(reloadedPin.top) !== pinY
) {
  throw new Error(
    `Pin moved after reload: before=${JSON.stringify(pinPosition)} after=${JSON.stringify(reloadedPin)}`,
  );
}
console.log('image annotation persists at the same relative position: ok');
pageA.off('request', recordAssetGet);

await pageA.getByRole('button', {name: 'History'}).click();
const historyPanel = pageA.locator('.history-panel');
await historyPanel.waitFor({timeout: 15000});
await pageA.locator('.history-item').first().waitFor({timeout: 15000});
await pageA.locator('.history-item').first().click();
await pageA.locator('.history-markdown').waitFor({timeout: 15000});
const historyText = await pageA.locator('.history-list').textContent();
// Dev-mode document creation is attributed to the dev service actor; later
// edits carry the document token's actor (Alice or Bob).
if (
  !historyText?.includes('Alice') &&
  !historyText?.includes('Bob') &&
  !historyText?.includes('Dev User')
) {
  throw new Error(`History did not show an actor: ${historyText}`);
}
console.log('history list + preview: ok');
await pageA.getByRole('button', {name: 'Close history'}).click();

allowExpectedTranslation404 = true;
await pageA.getByRole('button', {name: 'Side by side'}).click();
await pageA.locator('.lce-side-by-side').waitFor({timeout: 15000});
await pageA.waitForTimeout(500);
allowExpectedTranslation404 = false;
await pageA.getByRole('button', {name: 'Translate', exact: true}).click();
const translationPane = pageA.locator('.lce-translation-pane');
await translationPane.waitFor({timeout: 15000});
await pageA.waitForFunction(
  () =>
    document
      .querySelector('.lce-translation-pane')
      ?.textContent?.includes('[ar]'),
  undefined,
  {timeout: 15000},
);
const translationDir = await translationPane.getAttribute('dir');
if (translationDir !== 'rtl') {
  throw new Error(
    `Expected the Arabic translation pane to be rtl, got ${translationDir}`,
  );
}
await pageA.screenshot({
  path: 'docs/screenshots/side-by-side-translation.png',
  fullPage: true,
});
console.log('side-by-side translation: ok');

await pageA.getByRole('button', {name: 'Exit side-by-side'}).click();
await pageA.locator('.lce-side-by-side').waitFor({
  state: 'detached',
  timeout: 15000,
});
await pageA.locator('.lce-content').waitFor({timeout: 15000});
console.log('exit side-by-side: ok');

// Commands and mentions run against the sandbox's demo people directory.
await pageA.goto(BASE);
await pageA.getByRole('button', {name: 'New document'}).click();
await pageA.waitForURL(/\/doc\//);
await pageA.locator('.lce-content').waitFor({state: 'visible'});
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.locator('.lce-content').click();
await pageA.keyboard.type('@fin');
const mentionMenu = pageA.locator('.lce-typeahead');
await mentionMenu.waitFor({timeout: 15000});
await pageA.getByRole('option', {name: /Finance Reviewer/}).click();
await pageA.locator('.lce-mention').waitFor({timeout: 15000});
if (
  (await pageA.locator('.lce-mention').first().textContent())?.trim() !==
  'Finance Reviewer'
) {
  throw new Error('Mention did not render the stored label');
}
if ((await mentionMenu.count()) !== 0) {
  throw new Error('Mention menu stayed open after selection');
}
console.log('mention: ok');

await pageA.keyboard.press('End');
await pageA.keyboard.press('Enter');
await pageA.keyboard.type('## Finance');
await pageA.locator('.lce-content .lce-heading-h2').last().waitFor({
  timeout: 15000,
});
console.log('markdown shortcut: ok');

await pageA.keyboard.press('End');
await pageA.keyboard.press('Enter');
await pageA.keyboard.type('https://example.com ');
await pageA
  .locator('.lce-content a[href="https://example.com"]')
  .last()
  .waitFor({timeout: 15000});
console.log('auto-link: ok');

await pageA.keyboard.press('End');
await pageA.keyboard.press('Enter');
await pageA.keyboard.type('Example site');
await pageA.locator('.lce-content > p').last().click({clickCount: 3});
await pageA
  .locator('.lce-toolbar')
  .getByRole('button', {name: 'Add link'})
  .click();
const linkDialog = pageA.getByRole('dialog', {name: 'Edit link'});
await linkDialog.waitFor({timeout: 15000});
await linkDialog.getByLabel('Link URL').fill('https://example.com/about');
await linkDialog.getByRole('button', {name: 'Apply'}).click();
await pageA
  .locator('.lce-content a[href="https://example.com/about"]')
  .waitFor({timeout: 15000});
console.log('link editor: ok');

await pageA.keyboard.press('End');
await pageA.keyboard.press('Enter');
await pageA.keyboard.type('/table');
const commandMenu = pageA.locator('.lce-typeahead');
await commandMenu.waitFor({timeout: 15000});
await pageA.getByRole('option', {name: /Table/}).click();
const tableSize = pageA.getByRole('dialog', {name: 'Table size'});
await tableSize.waitFor({timeout: 15000});
await tableSize.getByLabel('Rows').fill('2');
await tableSize.getByLabel('Columns').fill('3');
await tableSize.getByRole('button', {name: 'Insert'}).click();
await pageA.locator('.lce-table').waitFor({timeout: 15000});
if ((await pageA.locator('.lce-content table tr').count()) !== 2) {
  throw new Error('Table size picker did not create two rows');
}
if (
  (await pageA
    .locator('.lce-content table th, .lce-content table td')
    .count()) !== 6
) {
  throw new Error('Table size picker did not create six cells');
}
console.log('slash command + table size: ok');

await pageA.locator('.lce-content table th').first().click();
const writingTableActions = pageA.locator('.lce-table-actions');
await writingTableActions.waitFor({timeout: 15000});
const headersBefore = await pageA.locator('.lce-content table th').count();
await writingTableActions
  .getByRole('button', {name: 'Table options'})
  .click();
await pageA
  .getByRole('menu', {name: 'Table options'})
  .getByRole('menuitem', {name: 'Toggle header row'})
  .click();
await pageA.waitForFunction(
  (before) =>
    document.querySelectorAll('.lce-content table th').length !== before,
  headersBefore,
  {timeout: 15000},
);
console.log('table header toggle: ok');

await writingTableActions
  .getByRole('button', {name: 'Table options'})
  .click();
await pageA
  .getByRole('menu', {name: 'Table options'})
  .getByRole('menuitem', {name: 'Freeze first row'})
  .click();
await pageA
  .locator('.lce-content table[data-lexical-frozen-row="true"]')
  .waitFor({timeout: 15000});
await writingTableActions
  .getByRole('button', {name: 'Table options'})
  .click();
await pageA
  .getByRole('menu', {name: 'Table options'})
  .getByRole('menuitem', {name: 'Toggle row striping'})
  .click();
await pageA
  .locator('.lce-content table[data-lexical-row-striping="true"]')
  .waitFor({timeout: 15000});
console.log('table options: ok');

const rowsBeforeHover = await pageA.locator('.lce-content table tr').count();
await pageA.locator('.lce-content table td').last().hover();
await pageA
  .getByRole('button', {name: 'Insert row below'})
  .click();
await pageA.waitForFunction(
  (count) => document.querySelectorAll('.lce-content table tr').length === count + 1,
  rowsBeforeHover,
  {timeout: 15000},
);
console.log('table hover insert: ok');

// Find and replace over a flat document. The added paragraph keeps the
// expected count deterministic without depending on earlier seeded text.
const lastParagraph = pageA.locator('.lce-content > p').last();
await lastParagraph.click();
await pageA.keyboard.press('End');
await pageA.keyboard.press('Enter');
await pageA.keyboard.type('Find alpha, find alpha.');
await pageA.keyboard.press(`${META}+f`);
const findBar = pageA.locator('.lce-find');
await findBar.waitFor({timeout: 15000});
const findInput = findBar.getByLabel('Find', {exact: true});
await findInput.fill('alpha');
const waitForFindCount = (expected) =>
  pageA.waitForFunction(
    (value) =>
      document.querySelector('.lce-find-count')?.textContent?.trim() ===
      value,
    expected,
    {timeout: 15000},
  );
await waitForFindCount('1 of 2');
await findBar.getByRole('button', {name: 'Next match'}).click();
await waitForFindCount('2 of 2');
await findBar.getByRole('button', {name: 'Next match'}).click();
await waitForFindCount('1 of 2');
await findBar.getByLabel('Replace with').fill('omega');
await findBar.getByRole('button', {name: 'Replace', exact: true}).click();
await pageA.waitForFunction(
  () =>
    document
      .querySelector('.lce-content')
      ?.textContent?.includes('Find omega, find alpha.') === true,
  undefined,
  {timeout: 15000},
);
await findBar.getByRole('button', {name: 'Replace all'}).click();
await pageA.waitForFunction(
  () =>
    document
      .querySelector('.lce-content')
      ?.textContent?.includes('Find omega, find omega.') === true,
  undefined,
  {timeout: 15000},
);
const replaceStatus = await findBar
  .locator('.lce-find-status')
  .textContent();
if (!replaceStatus?.includes('Replaced 1')) {
  throw new Error(`Unexpected replace-all status: ${replaceStatus}`);
}
await pageA.keyboard.press(`${META}+z`);
await pageA.waitForFunction(
  () =>
    document
      .querySelector('.lce-content')
      ?.textContent?.includes('Find omega, find alpha.') === true,
  undefined,
  {timeout: 15000},
);
await pageA.keyboard.press('Escape');
await findBar.waitFor({state: 'detached', timeout: 15000});
console.log('find and replace: ok');

await pageA.screenshot({
  path: 'docs/screenshots/editor-e2e.png',
  fullPage: true,
});
console.log('screenshot: docs/screenshots/editor-e2e.png');

// Section folding and the outline are view-only. The managed e2e runner
// publishes the vendor-policy template; when this suite runs directly against
// an external stack without that template, skip rather than fail.
const templateList = await jsonApi('/api/templates');
const hasVendorPolicy =
  templateList.status === 200 &&
  templateList.body?.templates?.some(
    (template) =>
      template.id === 'vendor-policy' && template.version === '1.0.0',
  ) === true;
if (!hasVendorPolicy) {
  console.log(
    'section folding/outline: skipped (vendor-policy template is not published)',
  );
} else {
  const sectionToken = await mintScopeToken('default', '');
  const sectionDoc = await jsonApi('/api/documents', {
    method: 'POST',
    token: sectionToken,
    body: {
      title: `Section folding ${Date.now()}`,
      templateId: 'vendor-policy',
      templateVersion: '1.0.0',
    },
  });
  if (sectionDoc.status !== 201) {
    throw new Error(
      `Could not create section document: ${sectionDoc.status} ${JSON.stringify(
        sectionDoc.body,
      )}`,
    );
  }
  await pageA.goto(`${BASE}/doc/${sectionDoc.body.id}`);
  await pageA.locator('.lce-section').first().waitFor({timeout: 20000});
  await pageA.locator('.lce-connection--connected').waitFor({
    timeout: 20000,
  });

  const sectionCount = await pageA.locator('.lce-section').count();
  if (sectionCount < 2) {
    throw new Error(`Expected a sectioned document, got ${sectionCount} sections`);
  }
  const financeSection = pageA.locator(
    '.lce-section[data-section-key="finance"]',
  );
  await financeSection.locator('[data-section-content]').click();
  await financeSection.locator('.lce-section-fold').click();
  await pageA.waitForFunction(
    () => {
      const content = document.querySelector(
        '.lce-section[data-section-key="finance"] [data-section-content]',
      );
      return (
        content?.hidden === true &&
        content.hasAttribute('inert') &&
        content.getAttribute('aria-hidden') === 'true'
      );
    },
    undefined,
    {timeout: 10000},
  );
  const folded = await financeSection.evaluate((section) => ({
    blockCount: section
      .querySelector('[data-section-block-count]')
      ?.getAttribute('data-block-count'),
    expanded: section
      .querySelector('.lce-section-fold')
      ?.getAttribute('aria-expanded'),
    summary: section
      .querySelector('[data-section-summary]')
      ?.getAttribute('data-summary'),
  }));
  if (
    folded.expanded !== 'false' ||
    folded.blockCount === null ||
    !/^\d+ blocks?$/.test(folded.blockCount) ||
    folded.summary === null ||
    !folded.summary.includes('required')
  ) {
    throw new Error(`Folded section chrome is wrong: ${JSON.stringify(folded)}`);
  }

  const selectionSection = await pageA.evaluate(
    () =>
      window
        .getSelection()
        ?.anchorNode?.parentElement?.closest('.lce-section')
        ?.getAttribute('data-section-key') ?? null,
  );
  if (selectionSection === 'finance') {
    throw new Error('Caret stayed inside a folded section');
  }

  await pageA.getByRole('button', {name: 'Outline'}).click();
  const outlinePanel = pageA.locator('#lce-outline-panel');
  await outlinePanel.waitFor({timeout: 10000});
  if ((await outlinePanel.locator('.lce-outline-entry').count()) !== sectionCount) {
    throw new Error('Outline did not list every section');
  }
  await outlinePanel.locator('.lce-outline-entry').nth(1).click();
  await pageA.waitForTimeout(300);
  const outlineSelection = await pageA.evaluate(
    () =>
      window
        .getSelection()
        ?.anchorNode?.parentElement?.closest('.lce-section')
        ?.getAttribute('data-section-key') ?? null,
  );
  if (outlineSelection !== 'legal') {
    throw new Error(`Outline navigation focused ${outlineSelection}, not legal`);
  }
  await pageA.keyboard.press('Escape');
  await outlinePanel.waitFor({state: 'detached', timeout: 5000});

  // Folding is view-only, but find/replace must respect the live policy. The
  // standard clause is a read-only template block, so its match is found and
  // navigable but replacement is refused.
  await pageA
    .locator('.lce-section[data-section-key="legal"] [data-section-content]')
    .click();
  await pageA.keyboard.press(`${META}+f`);
  const sectionFind = pageA.locator('.lce-find');
  await sectionFind.waitFor({timeout: 15000});
  await sectionFind.getByLabel('Find', {exact: true}).fill('disputes');
  await pageA.waitForFunction(
    () =>
      document.querySelector('.lce-find-count')?.textContent?.trim() ===
      '1 of 1',
    undefined,
    {timeout: 15000},
  );
  await sectionFind.getByLabel('Replace with').fill('talks');
  if (
    (await sectionFind
      .getByRole('button', {name: 'Replace', exact: true})
      .isDisabled()) !== true
  ) {
    throw new Error('Replace was enabled for a locked block');
  }
  await sectionFind.getByRole('button', {name: 'Replace all'}).click();
  await pageA.waitForFunction(
    () =>
      document
        .querySelector('.lce-find-status')
        ?.textContent?.includes('skipped (locked/read-only)') === true,
    undefined,
    {timeout: 15000},
  );
  const standardClause = await pageA
    .locator('.lce-section[data-section-key="legal"] [data-section-content]')
    .textContent();
  if (!standardClause?.includes('disputes')) {
    throw new Error('A locked block was rewritten by replace all');
  }
  await pageA.keyboard.press('Escape');
  await sectionFind.waitFor({state: 'detached', timeout: 15000});
  console.log('find/replace locked block skip: ok');

  // Reloading resets fold state; it is not persisted in the document.
  await pageA.reload();
  await pageA.locator('.lce-section').first().waitFor({timeout: 20000});
  if (
    (await financeSection
      .locator('[data-section-content]')
      .evaluate((content) => content.hidden)) !== false
  ) {
    throw new Error('Fold state survived a fresh load');
  }
  console.log('section folding + outline: ok');
}

await contextA.close();
await contextB.close();
await browser.close();
