/**
 * Destructive local FlowDoc smoke checks. These consume per-actor quotas and
 * leave audit rows even after document cleanup; use a disposable database.
 * `--drill` exports a real source, deletes it, and verifies archive restoration.
 */
import {randomBytes, randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const serverRequire = createRequire(
  path.join(ROOT, 'packages/server/package.json'),
);
const yauzl = serverRequire('yauzl');
const {ZipFile} = serverRequire('yazl');

const API_URL = process.env.COLLAB_API_URL ?? 'http://localhost:3000';
const TOKEN = process.env.COLLAB_API_TOKEN?.trim() ?? '';
const MAX_ZIP_ENTRIES = 600;
const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 250 * 1024 * 1024;
const MAX_EXPORT_BYTES = 1024 * 1024 * 1024;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const createdDocuments = new Set();
const DRILL = process.argv.includes('--drill');

class SmokeError extends Error {}

function assert(condition, message) {
  if (!condition) {
    throw new SmokeError(message);
  }
}

function check(message) {
  console.log(`ok - ${message}`);
}

function validateTarget() {
  let url;
  try {
    url = new URL(API_URL);
  } catch {
    throw new SmokeError('COLLAB_API_URL must be a valid absolute URL');
  }
  assert(
    url.protocol === 'http:' || url.protocol === 'https:',
    'COLLAB_API_URL must use http or https',
  );
  const local =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]';
  assert(
    local || process.env.FLOWDOC_SMOKE_ALLOW_REMOTE === '1',
    'Refusing destructive FlowDoc smoke checks against a non-local URL; set FLOWDOC_SMOKE_ALLOW_REMOTE=1 only for a disposable remote environment',
  );
  assert(
    TOKEN !== '' || process.env.AUTH_MODE === 'dev',
    'COLLAB_API_TOKEN is empty: run the server and smoke client with AUTH_MODE=dev, or provide a token',
  );
}

async function request(method, route, options = {}) {
  const headers = {...options.headers};
  if (TOKEN !== '') {
    headers.Authorization = `Bearer ${TOKEN}`;
  }
  let response;
  try {
    response = await fetch(new URL(route, API_URL), {
      method,
      ...options,
      headers,
    });
  } catch {
    throw new SmokeError(`${method} ${route} could not reach the API`);
  }
  if (!options.allowFailure && !response.ok) {
    throw new SmokeError(`${method} ${route} failed with HTTP ${response.status}`);
  }
  return response;
}

async function jsonRequest(method, route, body, options = {}) {
  const response = await request(method, route, {
    ...options,
    headers: {'Content-Type': 'application/json', ...options.headers},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
  if (response.status === 204) {
    return null;
  }
  return response.json();
}

async function exportArchive(documentId, profile) {
  const response = await request(
    'GET',
    `/api/documents/${documentId}/export?profile=${profile}&includeHistory=false`,
  );
  const length = Number(response.headers.get('content-length') ?? 0);
  assert(length <= MAX_EXPORT_BYTES, `${profile} export exceeds the smoke byte cap`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(bytes.length <= MAX_EXPORT_BYTES, `${profile} export exceeds the smoke byte cap`);
  assert(response.headers.get('x-flowdoc-profile') === profile, `${profile} profile header is missing`);
  assert(response.headers.get('cache-control') === 'no-store', `${profile} export is not no-store`);
  return bytes;
}

async function readEntry(zipfile, entry, totalBefore) {
  assert(entry.uncompressedSize <= MAX_ZIP_ENTRY_BYTES, 'ZIP entry exceeds the smoke byte cap');
  assert(totalBefore + entry.uncompressedSize <= MAX_ZIP_TOTAL_BYTES, 'ZIP contents exceed the smoke total byte cap');
  const stream = await zipfile.openReadStreamPromise(entry);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    assert(size <= MAX_ZIP_ENTRY_BYTES, 'Inflated ZIP entry exceeds the smoke byte cap');
    assert(totalBefore + size <= MAX_ZIP_TOTAL_BYTES, 'Inflated ZIP exceeds the smoke total byte cap');
    chunks.push(chunk);
  }
  assert(size === entry.uncompressedSize, 'ZIP entry size does not match its central directory');
  return Buffer.concat(chunks, size);
}

async function readZip(bytes) {
  const zipfile = await yauzl.fromBufferPromise(bytes, {
    autoClose: false,
    lazyEntries: true,
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const files = new Map();
  let total = 0;
  try {
    assert(zipfile.entryCount <= MAX_ZIP_ENTRIES, 'ZIP has too many entries');
    for await (const entry of zipfile.eachEntry()) {
      assert(files.size + 1 <= MAX_ZIP_ENTRIES, 'ZIP has too many entries');
      assert(!files.has(entry.fileName), 'ZIP contains a duplicate entry');
      const contents = await readEntry(zipfile, entry, total);
      total += contents.length;
      files.set(entry.fileName, contents);
    }
    return files;
  } finally {
    zipfile.close();
  }
}

async function patchZip(files, name, replacement) {
  assert(files.has(name), `Cannot patch missing ZIP entry ${name}`);
  const patched = new Map(files);
  patched.set(name, replacement);
  const zip = new ZipFile();
  const output = [];
  const complete = new Promise((resolve, reject) => {
    zip.outputStream.on('data', (chunk) => output.push(chunk));
    zip.outputStream.once('end', () => resolve(Buffer.concat(output)));
    zip.outputStream.once('error', reject);
  });
  for (const [entryName, contents] of patched) {
    zip.addBuffer(contents, entryName, {
      compress: entryName.endsWith('.json'),
      mtime: new Date(1980, 0, 1),
      mode: 0o100644,
    });
  }
  zip.end();
  return complete;
}

function documentFrom(files) {
  assert(files.has('document.json'), 'Archive has no document.json');
  return JSON.parse(files.get('document.json').toString('utf8'));
}

function walkNodes(document) {
  const nodes = [];
  const pending = [document.root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') {
      continue;
    }
    nodes.push(node);
    if (Array.isArray(node.children)) {
      pending.push(...node.children);
    }
  }
  return nodes;
}

function blockIds(document) {
  return walkNodes(document)
    .map((node) => node.$?.blockId)
    .filter((id) => typeof id === 'string')
    .sort();
}

async function importArchive(bytes, key, title) {
  const form = new FormData();
  form.append('file', new Blob([bytes], {type: 'application/zip'}), 'smoke.flowdoc');
  form.append('mode', 'new');
  form.append('includeHistory', 'false');
  form.append('key', key);
  form.append('title', title);
  const response = await request('POST', '/api/buckets/default/documents/import', {
    body: form,
    allowFailure: true,
  });
  const result = await response.json();
  if (response.status === 201) {
    createdDocuments.add(result.document.id);
  }
  return {response, result};
}

async function comments(documentId) {
  const result = await jsonRequest('GET', `/api/documents/${documentId}/comments`);
  return result.threads;
}

async function deleteCreatedDocuments() {
  const failures = [];
  for (const id of createdDocuments) {
    try {
      const response = await request('DELETE', `/api/documents/${id}`, {allowFailure: true});
      if (response.status !== 204 && response.status !== 404) {
        failures.push(`${id}: HTTP ${response.status}`);
      }
    } catch {
      failures.push(`${id}: cleanup request failed`);
    }
  }
  assert(failures.length === 0, `Document cleanup failed (${failures.join(', ')})`);
  if (createdDocuments.size > 0) {
    check('created documents deleted');
  }
}

async function verifyImportedArchive(sourceDocumentId, sourceArchive, imported) {
  assert(imported.id !== sourceDocumentId, 'Archive import reused the source document id');
  const importedArchive = await exportArchive(imported.id, 'archive');
  const importedFiles = await readZip(importedArchive);
  const sourceDocument = documentFrom(sourceArchive);
  const sourceImage = walkNodes(sourceDocument).find((node) => node.type === 'lce-image');
  assert(sourceImage?.assetId, 'Source archive has no image node');
  const sourceManifest = JSON.parse(sourceArchive.get('manifest.json').toString('utf8'));
  const sourceAsset = sourceManifest.assets.find((candidate) => candidate.id === sourceImage.assetId);
  assert(sourceAsset, 'Source image is absent from the archive manifest');
  const importedDocument = documentFrom(importedFiles);
  assert(
    JSON.stringify(blockIds(sourceDocument)) === JSON.stringify(blockIds(importedDocument)),
    'Archive import did not preserve block ids',
  );
  assert((await comments(imported.id)).length > 0, 'Archive import has no comments');

  const importedImage = walkNodes(importedDocument).find((node) => node.type === 'lce-image');
  assert(importedImage?.assetId, 'Archive import has no image node');
  const manifest = JSON.parse(importedFiles.get('manifest.json').toString('utf8'));
  const asset = manifest.assets.find((candidate) => candidate.id === importedImage.assetId);
  assert(asset, 'Imported image is absent from the archive manifest');
  const response = await request('GET', `/api/documents/${imported.id}/assets/${importedImage.assetId}?variant=full`);
  const fetched = Buffer.from(await response.arrayBuffer());
  assert(fetched.equals(importedFiles.get(asset.path)), 'Imported image bytes differ from the archived bytes');
  assert(fetched.equals(sourceArchive.get(sourceAsset.path)), 'Restored image bytes differ from the source archive bytes');
  check('archive import rotates document id and preserves block ids, comments, and source image bytes');
}

async function runRestoreDrill() {
  const suffix = randomUUID();
  const sourceKey = `flowdoc-restore-drill/${suffix}/source`;
  const restoredKey = `flowdoc-restore-drill/${suffix}/restored`;
  const commentBody = 'Restore drill comment body';
  const commentQuote = 'Restore drill text.';

  const source = await jsonRequest('POST', '/api/buckets/default/documents', {
    key: sourceKey,
    title: 'FlowDoc restore drill source',
  });
  createdDocuments.add(source.id);
  const uploaded = await (
    await request('POST', `/api/documents/${source.id}/assets`, {
      headers: {'Content-Type': 'image/png'},
      body: PNG,
    })
  ).json();
  await jsonRequest('PUT', `/api/documents/${source.id}/markdown`, {
    markdown: [
      '# FlowDoc restore drill',
      '',
      commentQuote,
      '',
      `![Restore drill pixel](asset:${uploaded.asset.id})`,
    ].join('\n'),
  });
  await jsonRequest('POST', `/api/documents/${source.id}/comments`, {
    id: randomUUID(),
    quote: commentQuote,
    body: commentBody,
    author: {id: 'flowdoc-restore-drill', name: 'FlowDoc restore drill'},
  });
  const sourceComments = await comments(source.id);
  assert(sourceComments.length === 1, 'Restore drill source comment was not created');
  const sourceArchive = await exportArchive(source.id, 'archive');
  const sourceFiles = await readZip(sourceArchive);
  check('drill source with content, comment, and image exported');

  const deleted = await request('DELETE', `/api/documents/${source.id}`, {
    allowFailure: true,
  });
  assert(deleted.status === 204, `Source deletion returned HTTP ${deleted.status}, expected 204`);
  createdDocuments.delete(source.id);
  const missing = await request('GET', `/api/documents/${source.id}`, {allowFailure: true});
  assert(missing.status === 404, `Deleted source lookup returned HTTP ${missing.status}, expected 404`);
  check('drill source deleted and confirmed absent before restore');

  const restored = await importArchive(sourceArchive, restoredKey, 'FlowDoc restore drill restored');
  assert(restored.response.status === 201, `Restore import failed with HTTP ${restored.response.status}`);
  await verifyImportedArchive(source.id, sourceFiles, restored.result.document);
  const restoredComments = await comments(restored.result.document.id);
  assert(
    JSON.stringify(restoredComments.map(({quote, body}) => ({quote, body}))) ===
      JSON.stringify(sourceComments.map(({quote, body}) => ({quote, body}))),
    'Restored comment quote/body differs from the source',
  );
  check('restore drill recovered exact comment quote and body');
}

async function run() {
  const suffix = randomUUID();
  const sourceKey = `flowdoc-smoke/${suffix}/source`;
  const archiveKey = `flowdoc-smoke/${suffix}/archive`;
  const contentKey = `flowdoc-smoke/${suffix}/content`;
  const tamperedKey = `flowdoc-smoke/${suffix}/tampered`;

  const source = await jsonRequest('POST', '/api/buckets/default/documents', {
    key: sourceKey,
    title: 'FlowDoc smoke source',
  });
  createdDocuments.add(source.id);
  check('source document created');

  const uploadResponse = await request('POST', `/api/documents/${source.id}/assets`, {
    headers: {'Content-Type': 'image/png'},
    body: PNG,
  });
  const uploaded = await uploadResponse.json();
  const assetId = uploaded.asset.id;
  // Host anchors accept only opaque 16–48 byte base64url references; a
  // human-readable ref is deliberately rendered as inert text.
  const hostAnchorRef = randomBytes(16).toString('base64url');
  await jsonRequest('PUT', `/api/documents/${source.id}/markdown`, {
    markdown: [
      '# FlowDoc smoke',
      '',
      'Smoke text for a comment.',
      '',
      `![Smoke pixel](asset:${assetId})`,
      '',
      `[Opaque host reference](anchor:smoke:${hostAnchorRef})`,
    ].join('\n'),
  });
  await jsonRequest('POST', `/api/documents/${source.id}/comments`, {
    id: randomUUID(),
    quote: 'Smoke text for a comment.',
    body: 'Smoke comment body',
    author: {id: 'flowdoc-smoke', name: 'FlowDoc smoke'},
  });
  check('real PNG, image node, host anchor, and text comment created');

  const archiveBytes = await exportArchive(source.id, 'archive');
  const contentBytes = await exportArchive(source.id, 'content');
  const archiveFiles = await readZip(archiveBytes);
  const contentFiles = await readZip(contentBytes);
  const sourceNodes = walkNodes(documentFrom(archiveFiles));
  assert(sourceNodes.some((node) => node.type === 'lce-image'), 'Archive export has no image node');
  assert(sourceNodes.some((node) => node.type === 'host-anchor'), 'Archive export has no host anchor');
  assert(!JSON.stringify(documentFrom(contentFiles)).includes('markIds'), 'Content document.json contains markIds');
  check('archive and content profiles exported; content has no markIds');

  const archiveImport = await importArchive(archiveBytes, archiveKey, 'FlowDoc smoke archive');
  assert(archiveImport.response.status === 201, `Archive import failed with HTTP ${archiveImport.response.status}`);
  await verifyImportedArchive(source.id, archiveFiles, archiveImport.result.document);

  const contentImport = await importArchive(contentBytes, contentKey, 'FlowDoc smoke content');
  assert(contentImport.response.status === 201, `Content import failed with HTTP ${contentImport.response.status}`);
  assert((await comments(contentImport.result.document.id)).length === 0, 'Content import contains comments');
  check('content import contains documents and images without comments');

  const originalDocument = documentFrom(archiveFiles);
  const textNode = walkNodes(originalDocument).find(
    (node) => node.type === 'text' && typeof node.text === 'string',
  );
  assert(textNode, 'Archive has no text node to tamper');
  textNode.text += ' tampered';
  const tamperedBytes = await patchZip(
    archiveFiles,
    'document.json',
    Buffer.from(`${JSON.stringify(originalDocument, null, 2)}\n`),
  );
  const tampered = await importArchive(tamperedBytes, tamperedKey, 'FlowDoc smoke tampered');
  assert(tampered.response.status === 422, `Tampered archive returned HTTP ${tampered.response.status}, expected 422`);
  const lookup = await request(
    'GET',
    `/api/buckets/default/documents/lookup?key=${encodeURIComponent(tamperedKey)}`,
    {allowFailure: true},
  );
  assert(lookup.status === 404, `Tampered import created a document (lookup returned HTTP ${lookup.status})`);
  check('tampered document.json rejected with 422 and no destination document');
}

function reportFailure(error) {
  failed = true;
  console.error(
    `FlowDoc smoke: FAILED - ${
      error instanceof SmokeError
        ? error.message
        : 'internal error (response and document contents suppressed)'
    }`,
  );
}

let failed = false;
try {
  validateTarget();
  if (DRILL) {
    await runRestoreDrill();
  } else {
    await run();
  }
} catch (error) {
  reportFailure(error);
} finally {
  try {
    await deleteCreatedDocuments();
  } catch (error) {
    reportFailure(error);
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  console.log(`FlowDoc ${DRILL ? 'restore drill' : 'smoke'}: all checks passed`);
}
