#!/usr/bin/env node
/**
 * Destructive quota load check for a disposable local AUTH_MODE=dev server.
 * Makes 30 successful exports and 10 successful imports, then requires the next
 * request of each kind to return 429. Created documents are deleted, but this
 * consumes the test actor's hourly quotas and leaves transfer/import audit rows.
 * Run against a disposable database; audit rows are intentionally not removed.
 */
import {randomUUID} from 'node:crypto';

const API_URL = process.env.COLLAB_API_URL ?? 'http://localhost:3000';
const createdDocuments = new Set();
let token;
let failed = false;

class QuotaError extends Error {}

function assert(condition, message) {
  if (!condition) {
    throw new QuotaError(message);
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
    throw new QuotaError('COLLAB_API_URL must be a valid absolute URL');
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
    'Refusing quota smoke against a non-local URL; set FLOWDOC_SMOKE_ALLOW_REMOTE=1 only for a disposable remote environment',
  );
  assert(
    process.env.AUTH_MODE === 'dev',
    'Run both the server and quota smoke with AUTH_MODE=dev',
  );
}

async function request(method, route, options = {}) {
  const headers = {...options.headers};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let response;
  try {
    response = await fetch(new URL(route, API_URL), {
      method,
      ...options,
      headers,
    });
  } catch {
    throw new QuotaError(`${method} ${route} could not reach the API`);
  }
  if (!options.allowFailure && !response.ok) {
    throw new QuotaError(`${method} ${route} failed with HTTP ${response.status}`);
  }
  return response;
}

async function jsonRequest(method, route, body, options = {}) {
  const multipart = body instanceof FormData;
  const response = await request(method, route, {
    ...options,
    headers: multipart
      ? {...options.headers}
      : {'Content-Type': 'application/json', ...options.headers},
    ...(body === undefined ? {} : {body: multipart ? body : JSON.stringify(body)}),
  });
  return response.status === 204 ? null : response.json();
}

async function exportContent(documentId, allowFailure = false) {
  return request(
    'GET',
    `/api/documents/${documentId}/export?profile=content&includeHistory=false`,
    {allowFailure},
  );
}

function assertQuotaDenied(response, body, direction) {
  assert(response.status === 429, `${direction} quota returned HTTP ${response.status}, expected 429`);
  assert(body.code === 'RateLimited', `${direction} quota returned code ${body.code}, expected RateLimited`);
  const retryAfter = Number(response.headers.get('retry-after'));
  assert(
    Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 3600,
    `${direction} quota has no valid Retry-After header`,
  );
  check(`${direction} quota returns 429 RateLimited with Retry-After ${retryAfter}s`);
}

async function deleteDocument(id) {
  const response = await request('DELETE', `/api/documents/${id}`, {allowFailure: true});
  assert(
    response.status === 204 || response.status === 404,
    `Cleanup for ${id} returned HTTP ${response.status}`,
  );
}

async function run() {
  const suffix = randomUUID();
  const prefix = `flowdoc-quota-smoke/${suffix}/`;
  const auth = await jsonRequest('GET', '/api/auth/config');
  assert(auth.mode === 'dev', `Server auth mode is ${auth.mode}, expected dev`);
  const issued = await jsonRequest('POST', '/api/dev/token', {
    bucket: 'default',
    prefix,
    role: 'owner',
    name: `flowdoc-quota-${suffix}`,
  });
  token = issued.token;
  check('isolated named dev actor and prefix-scoped owner token created');

  const source = await jsonRequest('POST', '/api/buckets/default/documents', {
    key: `${prefix}source`,
    title: 'FlowDoc quota smoke source',
  });
  createdDocuments.add(source.id);

  const firstExport = await exportContent(source.id);
  const archive = Buffer.from(await firstExport.arrayBuffer());
  assert(archive.length > 0, 'First content export was empty');
  for (let count = 2; count <= 30; count += 1) {
    const response = await exportContent(source.id);
    await response.arrayBuffer();
  }
  check('first 30 exports succeed');

  const deniedExport = await exportContent(source.id, true);
  assertQuotaDenied(deniedExport, await deniedExport.json(), '31st export');

  for (let count = 1; count <= 10; count += 1) {
    const form = new FormData();
    form.append('file', new Blob([archive], {type: 'application/zip'}), 'quota.flowdoc');
    form.append('mode', 'new');
    form.append('includeHistory', 'false');
    form.append('key', `${prefix}import-${count}`);
    form.append('title', `FlowDoc quota smoke import ${count}`);
    const imported = await jsonRequest('POST', '/api/buckets/default/documents/import', form);
    assert(imported.document?.id, `Import ${count} returned no document id`);
    createdDocuments.add(imported.document.id);
  }
  check('first 10 imports succeed');

  const form = new FormData();
  form.append('file', new Blob([archive], {type: 'application/zip'}), 'quota.flowdoc');
  form.append('mode', 'new');
  form.append('includeHistory', 'false');
  form.append('key', `${prefix}import-11`);
  form.append('title', 'FlowDoc quota smoke import 11');
  const deniedImport = await request('POST', '/api/buckets/default/documents/import', {
    body: form,
    allowFailure: true,
  });
  assertQuotaDenied(deniedImport, await deniedImport.json(), '11th import');
}

try {
  validateTarget();
  await run();
} catch (error) {
  failed = true;
  console.error(
    `FlowDoc quota smoke: FAILED - ${
      error instanceof QuotaError ? error.message : 'internal error (response contents suppressed)'
    }`,
  );
} finally {
  for (const id of createdDocuments) {
    try {
      await deleteDocument(id);
    } catch (error) {
      failed = true;
      console.error(
        `FlowDoc quota smoke cleanup failed for ${id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

if (failed) {
  process.exitCode = 1;
} else {
  console.log('FlowDoc quota smoke: all checks passed; created documents deleted');
}
