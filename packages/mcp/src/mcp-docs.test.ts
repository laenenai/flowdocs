import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  CollabApiClient,
  parseContentDisposition,
} from './api.js';
import { createMcpServer } from './server.js';
import { collectToolManifest } from './tool-manifest.js';

const MANIFEST_PATH = new URL('../../../docs/mcp-tools.json', import.meta.url);

let cachedManifest: ReturnType<typeof collectToolManifest> | null = null;

function manifest(): ReturnType<typeof collectToolManifest> {
  cachedManifest ??= collectToolManifest();
  return cachedManifest;
}

describe('MCP tool reference', () => {
  it('matches the generated docs/mcp-tools.json', async () => {
    const actual = await manifest();
    const expected = JSON.parse(
      await readFile(MANIFEST_PATH, 'utf8'),
    ) as unknown;

    expect(actual).toEqual(expected);
  });

  it('describes every tool with a unique name and object input schema', async () => {
    const { tools } = await manifest();
    expect(tools.length).toBeGreaterThan(0);

    const names = new Set<string>();
    for (const tool of tools) {
      expect(tool.name, 'tool name').toMatch(/^[a-z][a-z0-9_]*$/);
      expect(names.has(tool.name), `duplicate tool ${tool.name}`).toBe(false);
      names.add(tool.name);
      expect(
        tool.description?.trim().length ?? 0,
        `missing description for ${tool.name}`,
      ).toBeGreaterThan(0);
      expect(tool.inputSchema.type, `input schema for ${tool.name}`).toBe(
        'object',
      );
    }
  });

  it('publishes the FlowDoc tools with their required inputs', async () => {
    const manifest = await collectToolManifest();
    const names = manifest.tools.map((tool) => tool.name);
    expect(names).toContain('export_flowdoc');
    expect(names).toContain('import_flowdoc');
    const exportTool = manifest.tools.find(
      (tool) => tool.name === 'export_flowdoc',
    )!;
    expect(exportTool.inputSchema).toMatchObject({ required: ['documentId'] });
    const importTool = manifest.tools.find(
      (tool) => tool.name === 'import_flowdoc',
    )!;
    expect(importTool.inputSchema).toMatchObject({ required: ['filePath'] });
  });
});

const EXPORT_DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const IMPORT_DOCUMENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

type ZipEntry = {
  name: string;
  data: Buffer;
  deflate: boolean;
  /**
   * Optional lie: write this value into the headers' uncompressed-size field
   * instead of the real length, to model a crafted archive.
   */
  declaredUncompressedSize?: number;
};

/**
 * Minimal ZIP writer (store + raw deflate) so the MCP package tests never
 * depend on the server's zip tooling. CRCs are zeroed: the summary reader
 * only walks the central directory and inflates manifest.json.
 */
function makeZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const stored = Buffer.from(entry.data);
    const data = entry.deflate ? deflateRawSync(stored) : stored;
    const method = entry.deflate ? 8 : 0;
    const uncompressed = entry.declaredUncompressedSize ?? stored.length;

    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(uncompressed, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    localParts.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(uncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centralParts.push(central);

    offset += local.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

const FLOWDOC_MANIFEST = {
  format: 'flowdoc',
  formatVersion: 1,
  profile: 'archive',
  source: {
    documentId: EXPORT_DOCUMENT_ID,
    bucket: 'acme',
    key: 'contracts/2026/msa',
    title: 'Master services agreement',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T01:00:00.000Z',
    exportedAt: '2026-12-05T02:00:00.000Z',
    revision: 42,
    revisionSource: 'history',
    exportedBy: { id: 'user_123', name: 'Ada Lovelace' },
  },
  lexicalVersion: '0.54.0',
  nodeTypes: [{ type: 'root', version: 1 }],
  features: { images: true, comments: true, history: false },
  requiredFeatures: ['images'],
  assets: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      path: 'assets/33333333-3333-4333-8333-333333333333.png',
      mimeType: 'image/png',
      byteSize: 15,
      width: 1,
      height: 1,
      sha256: 'f'.repeat(64),
    },
  ],
  comments: { included: true, file: 'comments.json', count: 2 },
  history: { included: false, file: null, versions: 0 },
  checksumAlgorithm: 'sha256',
  checksums: {},
  warnings: [],
};

const FLOWDOC_ZIP = makeZip([
  {
    name: 'manifest.json',
    data: Buffer.from(`${JSON.stringify(FLOWDOC_MANIFEST, null, 2)}\n`),
    deflate: true,
  },
  {
    name: 'document.json',
    data: Buffer.from('{"root":{"type":"root","children":[]}}\n'),
    deflate: true,
  },
  {
    name: 'comments.json',
    data: Buffer.from('{"threads":[]}\n'),
    deflate: true,
  },
  {
    name: 'assets/33333333-3333-4333-8333-333333333333.png',
    data: Buffer.from('not-really-png'),
    deflate: false,
  },
]);

const MANIFESTLESS_ZIP = makeZip([
  {
    name: 'document.json',
    data: Buffer.from('{"root":{"type":"root","children":[]}}\n'),
    deflate: true,
  },
]);

const IMPORT_RESULT = {
  document: {
    id: IMPORT_DOCUMENT_ID,
    bucket: 'acme',
    key: 'contracts/imported',
    address: 'acme/contracts/imported',
    title: 'Imported smoke',
    createdAt: '2026-12-05T02:10:00.000Z',
    updatedAt: '2026-12-05T02:10:00.000Z',
  },
  manifest: {
    formatVersion: 1,
    profile: 'archive',
    sourceDocumentId: EXPORT_DOCUMENT_ID,
    sourceRevision: 42,
    comments: 2,
    historyVersions: 0,
    assets: 1,
  },
  warnings: ['orphan comment thread without a mark'],
};

type FlowdocApiStub = {
  baseUrl: string;
  exportZip: Buffer;
  exportRequests: Array<{ url: string; accept: string; actorId: string }>;
  uploads: Array<{
    url: string;
    contentType: string;
    idempotencyKey: string;
    body: Buffer;
  }>;
  close(): Promise<void>;
};

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name];
  return typeof value === 'string' ? value : '';
}

async function startFlowdocApiStub(): Promise<FlowdocApiStub> {
  const stub: FlowdocApiStub = {
    baseUrl: '',
    exportZip: FLOWDOC_ZIP,
    exportRequests: [],
    uploads: [],
    close: async () => {},
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = request.url ?? '';
      const headers = request.headers;

      const exportMatch = url.match(/^\/api\/documents\/([^/?]+)\/export/);
      if (request.method === 'GET' && exportMatch !== null) {
        stub.exportRequests.push({
          url,
          accept: headerValue(headers, 'accept'),
          actorId: headerValue(headers, 'x-actor-id'),
        });
        if (exportMatch[1] === EXPORT_DOCUMENT_ID) {
          response.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition':
              'attachment; filename="fallback.flowdoc"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.flowdoc',
            'x-flowdoc-profile': 'archive',
            'x-flowdoc-revision': '42',
          });
          response.end(stub.exportZip);
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'No such document' }));
        return;
      }

      if (
        request.method === 'POST' &&
        /^\/api\/buckets\/([^/]+)\/documents\/import$/.test(url)
      ) {
        stub.uploads.push({
          url,
          contentType: headerValue(headers, 'content-type'),
          idempotencyKey: headerValue(headers, 'idempotency-key'),
          body,
        });
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify(IMPORT_RESULT));
        return;
      }

      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  stub.baseUrl = `http://127.0.0.1:${address.port}`;
  stub.close = async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  };
  return stub;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({
    name: 'flowdoc-tool-tests',
    version: '0.0.0',
  });

  try {
    await client.connect(clientTransport);
    const result = (await client.callTool({
      name,
      arguments: args,
    })) as CallToolResult;
    const text = (result.content ?? [])
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    return { isError: result.isError === true, text };
  } finally {
    await client.close();
    await server.close();
  }
}

describe('FlowDoc export and import tools', () => {
  let stub: FlowdocApiStub;
  let tempRoot: string;
  const previousApiUrl = process.env.COLLAB_API_URL;
  const previousBucket = process.env.COLLAB_BUCKET;

  beforeAll(async () => {
    stub = await startFlowdocApiStub();
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'flowdoc-mcp-test-'));
    process.env.COLLAB_API_URL = stub.baseUrl;
    delete process.env.COLLAB_BUCKET;
  });

  afterAll(async () => {
    await rm(tempRoot, { recursive: true, force: true });
    await stub.close();
    if (previousApiUrl === undefined) {
      delete process.env.COLLAB_API_URL;
    } else {
      process.env.COLLAB_API_URL = previousApiUrl;
    }
    if (previousBucket === undefined) {
      delete process.env.COLLAB_BUCKET;
    } else {
      process.env.COLLAB_BUCKET = previousBucket;
    }
  });

  async function tempDir(name: string): Promise<string> {
    const dir = path.join(tempRoot, name);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  it('exports a document to a caller-supplied path', async () => {
    const dir = await tempDir('export-target');
    const target = path.join(dir, 'msa.flowdoc');
    const result = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
      outputPath: target,
    });

    expect(result.isError).toBe(false);
    expect(result.text).toContain(target);
    expect(result.text).toContain('profile: archive');
    expect(result.text).toContain('revision: 42');
    expect(result.text).toContain(`size: ${FLOWDOC_ZIP.length} bytes`);
    expect(result.text).toContain(
      `sha256: ${createHash('sha256').update(FLOWDOC_ZIP).digest('hex')}`,
    );
    expect(result.text).toContain('assets: 1');
    expect(result.text).toContain('comment threads: 2');
    expect(result.text).toContain('history versions: 0');
    expect(result.text).toContain('résumé.flowdoc');

    const written = await readFile(target);
    expect(written.equals(FLOWDOC_ZIP)).toBe(true);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).sort()).toEqual(['msa.flowdoc']);

    const request = stub.exportRequests.at(-1)!;
    expect(request.url).toContain(`documents/${EXPORT_DOCUMENT_ID}/export`);
    expect(request.url).toContain('profile=archive');
    expect(request.accept).toBe('application/zip');
    expect(request.actorId).toBe('mcp-agent');
  });

  it('exports to a private temp directory when outputPath is omitted', async () => {
    const result = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
    });

    expect(result.isError).toBe(false);
    const exportedPath = result.text.match(/^path: (.+)$/m)?.[1];
    expect(exportedPath).toBeDefined();
    expect(exportedPath!.startsWith(path.join(os.tmpdir(), 'flowdoc-'))).toBe(
      true,
    );
    expect((await readFile(exportedPath!)).equals(FLOWDOC_ZIP)).toBe(true);
    expect((await stat(exportedPath!)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(exportedPath!))).mode & 0o777).toBe(0o700);

    await rm(path.dirname(exportedPath!), { recursive: true, force: true });
  });

  it('refuses to clobber an existing file unless overwrite is set', async () => {
    const dir = await tempDir('overwrite');
    const target = path.join(dir, 'existing.flowdoc');
    await writeFile(target, 'previous bytes');

    const refused = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
      outputPath: target,
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('already exists');
    expect(await readFile(target, 'utf8')).toBe('previous bytes');

    const replaced = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
      outputPath: target,
      overwrite: true,
    });
    expect(replaced.isError).toBe(false);
    expect((await readFile(target)).equals(FLOWDOC_ZIP)).toBe(true);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).sort()).toEqual(['existing.flowdoc']);
  });

  it('rejects symlink targets and missing parent directories', async () => {
    const dir = await tempDir('safety');
    const real = path.join(dir, 'real.flowdoc');
    await writeFile(real, 'real');
    const link = path.join(dir, 'link.flowdoc');
    await symlink(real, link);

    const symlinkResult = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
      outputPath: link,
      overwrite: true,
    });
    expect(symlinkResult.isError).toBe(true);
    expect(symlinkResult.text).toContain('non-regular file');
    expect(await readFile(real, 'utf8')).toBe('real');

    const parentResult = await callTool('export_flowdoc', {
      documentId: EXPORT_DOCUMENT_ID,
      outputPath: path.join(dir, 'missing-parent', 'x.flowdoc'),
    });
    expect(parentResult.isError).toBe(true);
    expect(parentResult.text).toContain('parent directory');
  });

  it('fails without writing when the export response has no manifest', async () => {
    const previous = stub.exportZip;
    stub.exportZip = MANIFESTLESS_ZIP;
    try {
      const dir = await tempDir('manifestless');
      const target = path.join(dir, 'broken.flowdoc');
      const result = await callTool('export_flowdoc', {
        documentId: EXPORT_DOCUMENT_ID,
        outputPath: target,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('manifest');
      await expect(readFile(target)).rejects.toThrow();
    } finally {
      stub.exportZip = previous;
    }
  });

  it('rejects a manifest whose declared size does not match the inflated bytes', async () => {
    const previous = stub.exportZip;
    // The deflate stream expands to a perfectly valid manifest, but the
    // header declares a different (tiny) uncompressed size. A lying size
    // field must fail the export before anything is written.
    stub.exportZip = makeZip([
      {
        name: 'manifest.json',
        data: Buffer.from(`${JSON.stringify(FLOWDOC_MANIFEST, null, 2)}\n`),
        deflate: true,
        declaredUncompressedSize: 64,
      },
    ]);
    try {
      const dir = await tempDir('size-lie');
      const target = path.join(dir, 'lie.flowdoc');
      const result = await callTool('export_flowdoc', {
        documentId: EXPORT_DOCUMENT_ID,
        outputPath: target,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('manifest');
      await expect(readFile(target)).rejects.toThrow();
    } finally {
      stub.exportZip = previous;
    }
  });

  it('rejects a manifest bomb that inflates beyond the 256 KiB cap', async () => {
    const previous = stub.exportZip;
    // ~1 KiB of deflate that would expand to 1 MiB, with a tiny declared
    // size: a modest bomb that still exceeds the manifest cap, so only the
    // output bound can stop the inflation before a huge allocation.
    stub.exportZip = makeZip([
      {
        name: 'manifest.json',
        data: Buffer.alloc(1024 * 1024, 0x41),
        deflate: true,
        declaredUncompressedSize: 64,
      },
    ]);
    try {
      const dir = await tempDir('bomb');
      const target = path.join(dir, 'bomb.flowdoc');
      const result = await callTool('export_flowdoc', {
        documentId: EXPORT_DOCUMENT_ID,
        outputPath: target,
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('manifest');
      await expect(readFile(target)).rejects.toThrow();
    } finally {
      stub.exportZip = previous;
    }
  });

  it('surfaces API errors from export', async () => {
    const result = await callTool('export_flowdoc', {
      documentId: '99999999-9999-4999-8999-999999999999',
      outputPath: path.join(await tempDir('http-error'), 'x.flowdoc'),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('HTTP 404');
    expect(result.text).toContain('No such document');
  });

  it('imports a local .flowdoc into a bucket', async () => {
    const dir = await tempDir('import');
    const source = path.join(dir, 'archive.flowdoc');
    await writeFile(source, FLOWDOC_ZIP);
    const uploadsBefore = stub.uploads.length;

    const result = await callTool('import_flowdoc', {
      filePath: source,
      bucket: 'acme',
      key: 'contracts/imported',
      title: 'Imported smoke',
    });

    expect(result.isError).toBe(false);
    expect(result.text).toContain(IMPORT_DOCUMENT_ID);
    expect(result.text).toContain('address: acme/contracts/imported');
    expect(result.text).toContain('profile=archive');
    expect(result.text).toContain('assets=1');
    expect(result.text).toContain('comment threads=2');
    expect(result.text).toContain('history versions=0');
    expect(result.text).toContain('orphan comment thread without a mark');

    expect(stub.uploads.length).toBe(uploadsBefore + 1);
    const upload = stub.uploads.at(-1)!;
    expect(upload.url).toBe('/api/buckets/acme/documents/import');
    expect(upload.contentType.startsWith('multipart/form-data')).toBe(true);
    expect(upload.body.includes(FLOWDOC_ZIP)).toBe(true);
    expect(upload.body.includes(Buffer.from('name="key"'))).toBe(true);
    expect(upload.body.includes(Buffer.from('contracts/imported'))).toBe(true);
    expect(upload.body.includes(Buffer.from('name="mode"'))).toBe(true);
  });

  it('rejects oversized, symlinked, and missing import files', async () => {
    const dir = await tempDir('import-safety');
    const uploadsBefore = stub.uploads.length;

    const oversized = path.join(dir, 'oversized.flowdoc');
    await writeFile(oversized, '');
    await truncate(oversized, 100 * 1024 * 1024 + 1);
    const oversizedResult = await callTool('import_flowdoc', {
      filePath: oversized,
      bucket: 'acme',
    });
    expect(oversizedResult.isError).toBe(true);
    expect(oversizedResult.text).toContain('100 MiB');
    expect(stub.uploads.length).toBe(uploadsBefore);

    const real = path.join(dir, 'real.flowdoc');
    await writeFile(real, FLOWDOC_ZIP);
    const link = path.join(dir, 'link.flowdoc');
    await symlink(real, link);
    const symlinkResult = await callTool('import_flowdoc', {
      filePath: link,
      bucket: 'acme',
    });
    expect(symlinkResult.isError).toBe(true);
    expect(symlinkResult.text).toContain('symbolic link');
    expect(stub.uploads.length).toBe(uploadsBefore);

    const missingResult = await callTool('import_flowdoc', {
      filePath: path.join(dir, 'nope.flowdoc'),
      bucket: 'acme',
    });
    expect(missingResult.isError).toBe(true);
    expect(missingResult.text).toContain('does not exist');
    expect(stub.uploads.length).toBe(uploadsBefore);
  });

  it('requires a bucket before making an import request', async () => {
    const uploadsBefore = stub.uploads.length;
    const client = new CollabApiClient({ baseUrl: stub.baseUrl });
    await expect(
      client.importFlowdoc({ bytes: new Uint8Array([0x50, 0x4b]) }),
    ).rejects.toThrow(/bucket/i);
    expect(stub.uploads.length).toBe(uploadsBefore);
  });

  it('sends Idempotency-Key on imports only when provided', async () => {
    const uploadsBefore = stub.uploads.length;
    const client = new CollabApiClient({ baseUrl: stub.baseUrl });
    const bytes = new Uint8Array(FLOWDOC_ZIP);

    await client.importFlowdoc({
      bytes,
      bucket: 'acme',
      idempotencyKey: 'retry-2026-12-05.msa:1',
    });
    let upload = stub.uploads.at(-1)!;
    expect(stub.uploads.length).toBe(uploadsBefore + 1);
    expect(upload.url).toBe('/api/buckets/acme/documents/import');
    expect(upload.contentType.startsWith('multipart/form-data')).toBe(true);
    expect(upload.idempotencyKey).toBe('retry-2026-12-05.msa:1');

    await client.importFlowdoc({ bytes, bucket: 'acme' });
    upload = stub.uploads.at(-1)!;
    expect(stub.uploads.length).toBe(uploadsBefore + 2);
    expect(upload.url).toBe('/api/buckets/acme/documents/import');
    expect(upload.idempotencyKey).toBe('');
  });

  it('passes idempotencyKey through the import tool', async () => {
    const dir = await tempDir('idempotency-tool');
    const source = path.join(dir, 'archive.flowdoc');
    await writeFile(source, FLOWDOC_ZIP);
    const uploadsBefore = stub.uploads.length;

    const result = await callTool('import_flowdoc', {
      filePath: source,
      bucket: 'acme',
      idempotencyKey: 'retry-2026-12-05.msa:1',
    });

    expect(result.isError).toBe(false);
    expect(stub.uploads.length).toBe(uploadsBefore + 1);
    const upload = stub.uploads.at(-1)!;
    expect(upload.url).toBe('/api/buckets/acme/documents/import');
    expect(upload.idempotencyKey).toBe('retry-2026-12-05.msa:1');
  });
});

describe('Content-Disposition filename parsing', () => {
  it('prefers the RFC 5987 filename* value over the plain filename', () => {
    expect(
      parseContentDisposition(
        'attachment; filename="fallback.flowdoc"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.flowdoc',
      ),
    ).toBe('résumé.flowdoc');
  });

  it('falls back to the plain filename when filename* is undecodable', () => {
    expect(
      parseContentDisposition(
        'attachment; filename="ok.flowdoc"; filename*=UTF-8\'\'%ZZbroken',
      ),
    ).toBe('ok.flowdoc');
  });

  it('accepts quoted and unquoted plain filenames', () => {
    expect(parseContentDisposition('attachment; filename="a.flowdoc"')).toBe(
      'a.flowdoc',
    );
    expect(parseContentDisposition('attachment; filename=b.flowdoc')).toBe(
      'b.flowdoc',
    );
  });

  it('strips path components and control characters', () => {
    expect(
      parseContentDisposition(
        'attachment; filename="plans/..\\..\\evil.flowdoc"',
      ),
    ).toBe('evil.flowdoc');
    expect(
      parseContentDisposition('attachment; filename="bad\x01\x02name.flowdoc"'),
    ).toBe('badname.flowdoc');
    expect(
      parseContentDisposition('attachment; filename*=UTF-8\'\'%2Fetc%2Fpasswd'),
    ).toBe('passwd');
  });

  it('returns null when there is no usable filename', () => {
    expect(parseContentDisposition(null)).toBeNull();
    expect(parseContentDisposition('attachment')).toBeNull();
    expect(parseContentDisposition('attachment; filename=".."')).toBeNull();
    expect(parseContentDisposition('attachment; filename="."')).toBeNull();
  });
});
