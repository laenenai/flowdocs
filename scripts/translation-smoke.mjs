import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {mintFromEnvironment} from './lib/token-issuer.mjs';

const BASE = process.env.API_URL ?? 'http://localhost:3000';

// The integration checks below expect the deterministic mock provider. Start
// the API server with TRANSLATION_PROVIDER=mock (the default when no
// TRANSLATION_API_URL is configured) before running this script.

let authHeader = {};

async function smokeToken(documentId) {
  return mintFromEnvironment({
    actor: {id: 'Translation smoke', name: 'Translation smoke'},
    bucket: 'default',
    documentId,
    role: 'owner',
  });
}

function jsonRequest(method, body) {
  return {
    method,
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body ?? {}),
  };
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {...authHeader, ...(options.headers ?? {})},
  });
  const text = await response.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return {status: response.status, body};
}

async function ok(path, options) {
  const result = await request(path, options);
  if (result.status < 200 || result.status >= 300) {
    throw new Error(
      `${options.method ?? 'GET'} ${path} -> ${result.status} ${JSON.stringify(result.body)}`,
    );
  }
  return result.body;
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertSnapshotMatchesBlocks(label, translation, blocks) {
  assert(
    translation.segments.length === blocks.length,
    `${label}: expected ${blocks.length} segments, got ${translation.segments.length}`,
  );
  const segmentIds = new Set(translation.segments.map((segment) => segment.blockId));
  for (const block of blocks) {
    assert(
      segmentIds.has(block.id),
      `${label}: missing segment for current block ${block.id}`,
    );
  }
  assert(
    segmentIds.size === translation.segments.length,
    `${label}: duplicate block ids in snapshot`,
  );
}

const setupToken = await mintFromEnvironment({
  actor: {id: 'Translation smoke', name: 'Translation smoke'},
  bucket: 'default',
  role: 'owner',
});
authHeader = {authorization: `Bearer ${setupToken}`};
const created = await ok('/api/documents', jsonRequest('POST', {title: 'Translation smoke'}));
const id = unwrapCreatedDocument(created).id;
authHeader = {authorization: `Bearer ${await smokeToken(id)}`};

try {
  await ok(
    `/api/documents/${id}/markdown`,
    jsonRequest('PUT', {markdown: '# Hello\n\nFirst paragraph.'}),
  );

  const blocks = (await ok(`/api/documents/${id}/blocks`)).blocks;
  assert(blocks.length >= 2, `expected at least 2 blocks, got ${blocks.length}`);
  const heading = blocks[0];
  const paragraph = blocks.find((block) => block.type === 'paragraph');
  assert(paragraph, 'expected a paragraph block');

  const first = (
    await ok(
      `/api/documents/${id}/translations/ar`,
      jsonRequest('POST', {}),
    )
  ).translation;
  assert(first.documentId === id, 'snapshot documentId mismatch');
  assert(first.language === 'ar', 'snapshot language mismatch');
  assert(first.provider === 'mock', `unexpected provider ${first.provider}`);
  assert(typeof first.sourceHash === 'string' && first.sourceHash.length === 64, 'missing sourceHash');
  assertSnapshotMatchesBlocks('initial translation', first, blocks);
  assert(
    first.segments.every((segment) => segment.markdown.includes('[ar] ')),
    'mock provider did not prefix every segment with [ar]',
  );
  console.log('POST translation + mock prefix: ok');

  const fetched = (
    await ok(`/api/documents/${id}/translations/ar`)
  ).translation;
  assert(
    JSON.stringify(fetched) === JSON.stringify(first),
    'GET did not return the same snapshot as POST',
  );
  console.log('GET cached snapshot: ok');

  const second = (
    await ok(
      `/api/documents/${id}/translations/ar`,
      jsonRequest('POST', {}),
    )
  ).translation;
  assert(
    JSON.stringify(second) === JSON.stringify(first),
    'unchanged source hash re-ran instead of returning the cache',
  );
  console.log('same source hash returns cache: ok');

  await ok(
    `/api/documents/${id}/blocks/${paragraph.id}/markdown`,
    jsonRequest('PUT', {markdown: 'First paragraph changed.'}),
  );

  const blocksAfterEdit = (await ok(`/api/documents/${id}/blocks`)).blocks;
  const edited = (
    await ok(
      `/api/documents/${id}/translations/ar`,
      jsonRequest('POST', {}),
    )
  ).translation;
  assertSnapshotMatchesBlocks('edited translation', edited, blocksAfterEdit);

  const headingBefore = first.segments.find(
    (segment) => segment.blockId === heading.id,
  );
  const headingAfter = edited.segments.find(
    (segment) => segment.blockId === heading.id,
  );
  assert(headingBefore && headingAfter, 'heading segment disappeared after edit');
  assert(
    headingAfter.markdown === headingBefore.markdown,
    'unchanged heading was re-translated instead of reused',
  );

  const changedSegment = edited.segments.find((segment) =>
    segment.markdown.includes('First paragraph changed.'),
  );
  assert(changedSegment, 'edited paragraph was not re-translated');
  assert(
    changedSegment.markdown.includes('[ar] '),
    'edited paragraph lost the mock prefix',
  );
  console.log('incremental re-translation + reuse: ok');

  const inserted = await ok(
    `/api/documents/${id}/blocks`,
    jsonRequest('POST', {
      markdown: 'Temporary block.',
      afterBlockId: paragraph.id,
    }),
  );
  assert(inserted.blockIds.length === 1, 'temporary block was not inserted');
  const temporaryId = inserted.blockIds[0];

  const withTemporary = (
    await ok(
      `/api/documents/${id}/translations/ar`,
      jsonRequest('POST', {}),
    )
  ).translation;
  assert(
    withTemporary.segments.some((segment) => segment.blockId === temporaryId),
    'new block was not translated',
  );

  await ok(`/api/documents/${id}/blocks/${temporaryId}`, {
    method: 'DELETE',
  });
  const blocksAfterDelete = (await ok(`/api/documents/${id}/blocks`)).blocks;
  const withoutTemporary = (
    await ok(
      `/api/documents/${id}/translations/ar`,
      jsonRequest('POST', {}),
    )
  ).translation;
  assertSnapshotMatchesBlocks(
    'translation after block removal',
    withoutTemporary,
    blocksAfterDelete,
  );
  assert(
    !withoutTemporary.segments.some(
      (segment) => segment.blockId === temporaryId,
    ),
    'removed block remained in the translated snapshot',
  );
  console.log('removed block dropped from snapshot: ok');

  await ok(`/api/documents/${id}/translations/ar`, {method: 'DELETE'});
  const afterDelete = await request(`/api/documents/${id}/translations/ar`);
  assert(
    afterDelete.status === 404,
    `expected 404 after DELETE, got ${afterDelete.status}`,
  );
  console.log('DELETE + 404: ok');
} finally {
  await request(`/api/documents/${id}`, {method: 'DELETE'});
}

console.log('translation smoke: all checks passed');
