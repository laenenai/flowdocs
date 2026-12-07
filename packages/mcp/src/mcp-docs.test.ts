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

  it('publishes set_block_lock with the exact lock inputs', async () => {
    const manifest = await collectToolManifest();
    const tool = manifest.tools.find(
      (candidate) => candidate.name === 'set_block_lock',
    );
    expect(tool, 'missing tool set_block_lock').toBeDefined();
    expect(tool!.description?.trim().length ?? 0).toBeGreaterThan(0);
    expect(tool!.inputSchema).toMatchObject({
      type: 'object',
      required: ['documentId', 'blockId', 'locked'],
      properties: {
        documentId: { type: 'string' },
        blockId: { type: 'string' },
        locked: { type: 'boolean' },
        reason: { type: 'string' },
      },
    });
    expect(tool!.inputSchema.required as string[]).not.toContain('reason');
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

const TEMPLATE_DOCUMENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TEMPLATE_ID = 'controlled-policy';
const TEMPLATE_VERSION = '1.0.0';
const BLOCK_ID = 'block-purpose';
const THREAD_ID = 'thread_1';

const TEMPLATE_SUMMARY = {
  id: TEMPLATE_ID,
  version: TEMPLATE_VERSION,
  scope: 'bucket',
  label: { en: 'Controlled policy', ar: 'سياسة مضبوطة' },
  requiredCount: 2,
  optionalCount: 1,
};

const TEMPLATE_MANIFEST = {
  schema: 1,
  id: TEMPLATE_ID,
  version: TEMPLATE_VERSION,
  defaultLocale: 'en',
  label: TEMPLATE_SUMMARY.label,
  approval: { mode: 'single', role: 'reviewer' },
  blocks: [
    {
      key: 'purpose',
      type: 'heading',
      level: 1,
      label: { en: 'Purpose' },
      required: true,
    },
  ],
  checks: [],
};

const FLAT_DOCUMENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const REQUIREMENTS = {
  status: 'submitted',
  manifestDigest: 'manifest-digest-1',
  template: { id: TEMPLATE_ID, version: TEMPLATE_VERSION, label: TEMPLATE_SUMMARY.label },
  summary: {
    requiredTotal: 2,
    requiredMet: 2,
    requiredApproved: 0,
    blockingComments: 1,
    submissionMet: true,
  },
  blocks: [
    {
      blockId: BLOCK_ID,
      key: 'purpose',
      label: { en: 'Purpose' },
      blockType: 'heading',
      required: true,
      present: true,
      status: 'draft',
      instructions: { en: 'State why this policy exists.' },
      digest: 'block-digest-1',
      stale: false,
      tracked: true,
      submissionMet: true,
      latestSignoff: {
        blockId: BLOCK_ID,
        decision: 'changes_requested',
        reason: 'Add a source.',
        reviewerName: 'Rita Reviewer',
        createdAt: '2026-12-06T10:00:00.000Z',
      },
      allowedActions: ['approve', 'request_changes'],
      sectionKey: 'finance',
      readonly: true,
      locked: true,
      canUnlock: true,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
  ],
  checks: [
    {
      id: 'purpose_words',
      kind: 'block_min_words',
      blockId: BLOCK_ID,
      status: 'pass',
      message: 'At least 20 words',
      severity: 'blocking',
    },
  ],
  comments: [
    {
      threadId: THREAD_ID,
      blockId: BLOCK_ID,
      blocking: true,
      resolved: false,
      quote: 'Purpose',
      canManageBlocking: true,
    },
  ],
  sections: [
    {
      key: 'finance',
      label: { en: 'Finance' },
      instructions: { en: 'Numbers must reconcile to the ledger.' },
      ordinal: 0,
      status: 'in_review',
      capabilities: { read: true, comment: true, write: true, review: false },
      canUnlock: true,
      requiredTotal: 2,
      requiredMet: 2,
    },
  ],
  workflow: { id: 'flowdoc/single-review', version: 1, state: 'submitted' },
  digestVersion: 2,
  reasons: [
    {
      code: 'ReviewerRequired',
      message: 'Only a reviewer can accept this document.',
      target: 'document',
      remediation: 'Ask a reviewer or an owner.',
    },
  ],
  latestSignoff: {
    blockId: BLOCK_ID,
    decision: 'changes_requested',
    reason: 'Add a source.',
    reviewerName: 'Rita Reviewer',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  latestStatusEvent: {
    event: 'submit',
    reason: null,
    actorName: 'Ada Author',
    createdAt: '2026-12-06T10:00:00.000Z',
  },
  allowedActions: ['accept', 'return'],
  canManageBlockingComments: true,
};

const FLAT_REQUIREMENTS = {
  ...REQUIREMENTS,
  status: 'draft',
  summary: {
    requiredTotal: 1,
    requiredMet: 1,
    requiredApproved: 0,
    blockingComments: 0,
    submissionMet: true,
  },
  blocks: [
    {
      ...REQUIREMENTS.blocks[0],
      status: 'draft',
      latestSignoff: null,
      allowedActions: ['open'],
      sectionKey: null,
      readonly: false,
      locked: false,
      canUnlock: false,
    },
  ],
  comments: [],
  sections: [],
  workflow: null,
  digestVersion: 1,
  reasons: [],
  latestSignoff: null,
  latestStatusEvent: null,
  allowedActions: ['submit'],
};

const SIGNOFF = {
  id: 'signoff-1',
  documentId: TEMPLATE_DOCUMENT_ID,
  blockId: BLOCK_ID,
  stage: 'review',
  decision: 'approved',
  reviewerId: 'reviewer-1',
  reviewerName: 'Rita Reviewer',
  contentDigest: 'block-digest-1',
  templateVersion: TEMPLATE_VERSION,
  reason: null,
  createdAt: '2026-12-06T10:00:00.000Z',
};

function statusEvent(event: string) {
  return {
    id: `event-${event}`,
    documentId: TEMPLATE_DOCUMENT_ID,
    event,
    actorId: 'reviewer-1',
    actorName: 'Rita Reviewer',
    reason: null,
    manifestDigest: 'manifest-digest-1',
    snapshot: null,
    createdAt: '2026-12-06T10:00:00.000Z',
  };
}

type RecordedRequest = {
  method: string;
  url: string;
  authorization: string;
  actorId: string;
  body: Record<string, unknown> | null;
};

type TemplateApiStub = {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
};

async function startTemplateApiStub(): Promise<TemplateApiStub> {
  const stub: TemplateApiStub = {
    baseUrl: '',
    requests: [],
    close: async () => {},
  };

  const json = (
    response: import('node:http').ServerResponse,
    status: number,
    body: unknown,
  ) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '';
      const method = request.method ?? 'GET';
      const rawBody = Buffer.concat(chunks).toString('utf8');
      stub.requests.push({
        method,
        url,
        authorization: headerValue(request.headers, 'authorization'),
        actorId: headerValue(request.headers, 'x-actor-id'),
        body: rawBody === '' ? null : (JSON.parse(rawBody) as Record<string, unknown>),
      });

      if (method === 'GET' && url === '/api/templates') {
        json(response, 200, { templates: [TEMPLATE_SUMMARY] });
        return;
      }

      if (
        method === 'GET' &&
        url === `/api/templates/${TEMPLATE_ID}/versions/${TEMPLATE_VERSION}`
      ) {
        json(response, 200, {
          templateId: TEMPLATE_ID,
          version: TEMPLATE_VERSION,
          scope: 'bucket',
          label: TEMPLATE_SUMMARY.label,
          manifest: TEMPLATE_MANIFEST,
        });
        return;
      }

      if (method === 'POST' && url === '/api/buckets/acme/documents') {
        json(response, 201, {
          id: TEMPLATE_DOCUMENT_ID,
          bucket: 'acme',
          key: 'policies/controlled-policy',
          address: 'acme/policies/controlled-policy',
          title: 'Controlled policy',
          createdAt: '2026-12-06T10:00:00.000Z',
          updatedAt: '2026-12-06T10:00:00.000Z',
        });
        return;
      }

      const flatBase = `/api/documents/${FLAT_DOCUMENT_ID}`;
      if (method === 'GET' && url === `${flatBase}/requirements`) {
        json(response, 200, FLAT_REQUIREMENTS);
        return;
      }

      const documentBase = `/api/documents/${TEMPLATE_DOCUMENT_ID}`;
      if (method === 'GET' && url === `${documentBase}/requirements`) {
        json(response, 200, REQUIREMENTS);
        return;
      }

      if (
        method === 'POST' &&
        url === `${documentBase}/blocks/${BLOCK_ID}/lock`
      ) {
        const body = JSON.parse(rawBody) as {
          locked: boolean;
          reason?: string;
        };
        json(response, 200, {
          blockId: BLOCK_ID,
          locked: body.locked,
          event: {
            action: body.locked ? 'lock' : 'unlock',
            actorId: 'mcp-agent',
            actorName: 'MCP Agent',
            reason: body.reason ?? null,
            createdAt: '2026-12-06T10:00:00.000Z',
          },
        });
        return;
      }

      if (
        method === 'POST' &&
        url === `${documentBase}/blocks/${BLOCK_ID}/approval`
      ) {
        json(response, 200, SIGNOFF);
        return;
      }

      for (const event of ['submit', 'accept', 'return', 'reopen']) {
        if (method === 'POST' && url === `${documentBase}/${event}`) {
          json(response, 200, statusEvent(event));
          return;
        }
      }

      if (
        method === 'POST' &&
        url === `${documentBase}/comments/${THREAD_ID}/blocking`
      ) {
        json(response, 200, {
          thread: {
            id: THREAD_ID,
            documentId: TEMPLATE_DOCUMENT_ID,
            quote: 'Purpose',
            body: 'This needs a source.',
            author: { id: 'reviewer-1', name: 'Rita Reviewer' },
            anchor: { kind: 'text' },
            blockId: BLOCK_ID,
            blocking: true,
            resolved: false,
            createdAt: '2026-12-06T10:00:00.000Z',
            updatedAt: '2026-12-06T10:00:00.000Z',
            replies: [],
          },
        });
        return;
      }

      json(response, 404, { error: 'not found' });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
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

describe('Template and review tools', () => {
  let stub: TemplateApiStub;
  const previousApiUrl = process.env.COLLAB_API_URL;
  const previousToken = process.env.COLLAB_API_TOKEN;

  beforeAll(async () => {
    stub = await startTemplateApiStub();
    process.env.COLLAB_API_URL = stub.baseUrl;
    process.env.COLLAB_API_TOKEN = 'stub-bearer-token';
  });

  afterAll(async () => {
    await stub.close();
    if (previousApiUrl === undefined) {
      delete process.env.COLLAB_API_URL;
    } else {
      process.env.COLLAB_API_URL = previousApiUrl;
    }
    if (previousToken === undefined) {
      delete process.env.COLLAB_API_TOKEN;
    } else {
      process.env.COLLAB_API_TOKEN = previousToken;
    }
  });

  function lastRequest(): RecordedRequest {
    const request = stub.requests.at(-1);
    if (request === undefined) {
      throw new Error('No request was recorded');
    }
    return request;
  }

  it('publishes all template and review tools with required inputs', async () => {
    const { tools } = await collectToolManifest();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const expected: Record<string, string[]> = {
      list_templates: [],
      get_template: ['templateId', 'version'],
      create_document_from_template: ['templateId'],
      get_requirements: ['documentId'],
      approve_block: ['documentId', 'blockId', 'decision', 'expectedDigest'],
      submit_document: ['documentId', 'expectedManifestDigest'],
      accept_document: ['documentId', 'expectedManifestDigest'],
      return_document: [
        'documentId',
        'expectedManifestDigest',
        'reason',
      ],
      reopen_document: ['documentId', 'reason'],
      set_comment_blocking: ['documentId', 'threadId', 'blocking'],
      set_block_lock: ['documentId', 'blockId', 'locked'],
    };

    for (const [name, required] of Object.entries(expected)) {
      const tool = byName.get(name);
      expect(tool, `missing tool ${name}`).toBeDefined();
      expect(tool!.description?.trim().length ?? 0, name).toBeGreaterThan(0);
      expect(tool!.inputSchema.type, name).toBe('object');
      expect(tool!.inputSchema.required ?? [], name).toEqual(
        expect.arrayContaining(required),
      );
    }
  });

  it('lists templates through the bearer-authenticated HTTP API', async () => {
    const result = await callTool('list_templates', {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain(TEMPLATE_ID);
    expect(result.text).toContain('required 2');
    const request = lastRequest();
    expect(request.method).toBe('GET');
    expect(request.url).toBe('/api/templates');
    expect(request.authorization).toBe('Bearer stub-bearer-token');
    expect(request.actorId).toBe('mcp-agent');
  });

  it('fetches one template version', async () => {
    const result = await callTool('get_template', {
      templateId: TEMPLATE_ID,
      version: TEMPLATE_VERSION,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain(TEMPLATE_VERSION);
    expect(result.text).toContain('Purpose');
    expect(lastRequest().url).toBe(
      `/api/templates/${TEMPLATE_ID}/versions/${TEMPLATE_VERSION}`,
    );
  });

  it('creates a document from a template in the resolved bucket', async () => {
    const result = await callTool('create_document_from_template', {
      bucket: 'acme',
      title: 'Controlled policy',
      key: 'policies/controlled-policy',
      templateId: TEMPLATE_ID,
      templateVersion: TEMPLATE_VERSION,
      locale: 'ar',
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain(TEMPLATE_DOCUMENT_ID);
    const request = lastRequest();
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/api/buckets/acme/documents');
    expect(request.body).toEqual({
      title: 'Controlled policy',
      key: 'policies/controlled-policy',
      templateId: TEMPLATE_ID,
      templateVersion: TEMPLATE_VERSION,
      locale: 'ar',
    });
    expect(request.authorization).toBe('Bearer stub-bearer-token');
  });

  it('passes an optional service author through the create tool', async () => {
    const result = await callTool('create_document_from_template', {
      bucket: 'acme',
      title: 'On behalf of Grace',
      templateId: TEMPLATE_ID,
      author: {id: 'user_456', name: 'Grace Hopper'},
    });
    expect(result.isError).toBe(false);
    const request = lastRequest();
    expect(request.url).toBe('/api/buckets/acme/documents');
    expect(request.body).toEqual({
      title: 'On behalf of Grace',
      templateId: TEMPLATE_ID,
      author: {id: 'user_456', name: 'Grace Hopper'},
    });
  });

  it('reads the requirements projection', async () => {
    const result = await callTool('get_requirements', {
      documentId: TEMPLATE_DOCUMENT_ID,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('status: submitted');
    expect(result.text).toContain('manifest digest: manifest-digest-1');
    expect(result.text).toContain('block-purpose');
    expect(result.text).toContain('latest signoff:');
    expect(result.text).toContain('Add a source.');
    expect(result.text).toContain('2026-12-06T10:00:00.000Z');
    expect(result.text).toContain('latest status event: submit');
    expect(lastRequest().url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/requirements`,
    );
  });

  it('renders sections, locked blocks, and unlock hints', async () => {
    const result = await callTool('get_requirements', {
      documentId: TEMPLATE_DOCUMENT_ID,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('digest version: 2');
    expect(result.text).toContain(
      'workflow: flowdoc/single-review@1 (submitted)',
    );
    expect(result.text).toContain('Finance');
    expect(result.text).toContain('section finance');
    expect(result.text).toContain('status=in_review');
    expect(result.text).toContain('progress=2/2 required');
    expect(result.text).toContain('Numbers must reconcile to the ledger.');
    expect(result.text).toContain('readonly=true');
    expect(result.text).toContain('locked=true');
    expect(result.text).toContain('unlock available');
    expect(result.text).toContain('ReviewerRequired');
    expect(result.text).toContain('Ask a reviewer or an owner.');
  });

  it('keeps the flat block list for a document with no sections', async () => {
    const result = await callTool('get_requirements', {
      documentId: FLAT_DOCUMENT_ID,
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('digest version: 1');
    expect(result.text).toContain('workflow: (none)');
    expect(result.text).toContain(`blocks:\n- ${BLOCK_ID}`);
    expect(result.text).not.toContain('sections:');
    expect(result.text).not.toContain('section finance');
  });

  it('sets a block lock with an optional reason', async () => {
    const locked = await callTool('set_block_lock', {
      documentId: TEMPLATE_DOCUMENT_ID,
      blockId: BLOCK_ID,
      locked: false,
      reason: 'Finance approved the clause',
    });
    expect(locked.isError).toBe(false);
    expect(locked.text).toContain(`Block ${BLOCK_ID}`);
    expect(locked.text).toContain('unlocked');
    expect(locked.text).toContain('Finance approved the clause');
    let request = lastRequest();
    expect(request.method).toBe('POST');
    expect(request.url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/blocks/${BLOCK_ID}/lock`,
    );
    expect(request.body).toEqual({
      locked: false,
      reason: 'Finance approved the clause',
    });
    expect(request.authorization).toBe('Bearer stub-bearer-token');

    const relocked = await callTool('set_block_lock', {
      documentId: TEMPLATE_DOCUMENT_ID,
      blockId: BLOCK_ID,
      locked: true,
    });
    expect(relocked.isError).toBe(false);
    expect(relocked.text).toContain('locked');
    request = lastRequest();
    expect(request.url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/blocks/${BLOCK_ID}/lock`,
    );
    expect(request.body).toEqual({ locked: true });
  });

  it('posts block lock changes through the client with and without a reason', async () => {
    const client = new CollabApiClient({
      baseUrl: stub.baseUrl,
      token: 'stub-bearer-token',
    });

    const unlocked = await client.setBlockLock(
      TEMPLATE_DOCUMENT_ID,
      BLOCK_ID,
      false,
      'Finance approved the clause',
    );
    expect(unlocked).toMatchObject({
      blockId: BLOCK_ID,
      locked: false,
      event: { action: 'unlock', reason: 'Finance approved the clause' },
    });
    let request = lastRequest();
    expect(request.method).toBe('POST');
    expect(request.url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/blocks/${BLOCK_ID}/lock`,
    );
    expect(request.body).toEqual({
      locked: false,
      reason: 'Finance approved the clause',
    });
    expect(request.authorization).toBe('Bearer stub-bearer-token');
    expect(request.actorId).toBe('mcp-agent');

    const relocked = await client.setBlockLock(
      TEMPLATE_DOCUMENT_ID,
      BLOCK_ID,
      true,
    );
    expect(relocked.locked).toBe(true);
    request = lastRequest();
    expect(request.body).toEqual({ locked: true });
  });

  it('approves a block with the expected digest', async () => {
    const result = await callTool('approve_block', {
      documentId: TEMPLATE_DOCUMENT_ID,
      blockId: BLOCK_ID,
      decision: 'approved',
      expectedDigest: 'block-digest-1',
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('approved');
    const request = lastRequest();
    expect(request.url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/blocks/${BLOCK_ID}/approval`,
    );
    expect(request.body).toEqual({
      decision: 'approved',
      expectedDigest: 'block-digest-1',
    });
  });

  it('drives submit, accept, return, and reopen through their routes', async () => {
    const submit = await callTool('submit_document', {
      documentId: TEMPLATE_DOCUMENT_ID,
      expectedManifestDigest: 'manifest-digest-1',
    });
    expect(submit.isError).toBe(false);
    expect(lastRequest().url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/submit`,
    );
    expect(lastRequest().body).toEqual({
      expectedManifestDigest: 'manifest-digest-1',
    });

    const accept = await callTool('accept_document', {
      documentId: TEMPLATE_DOCUMENT_ID,
      expectedManifestDigest: 'manifest-digest-1',
      reason: 'Looks good',
    });
    expect(accept.isError).toBe(false);
    expect(lastRequest().body).toEqual({
      expectedManifestDigest: 'manifest-digest-1',
      reason: 'Looks good',
    });

    const returned = await callTool('return_document', {
      documentId: TEMPLATE_DOCUMENT_ID,
      expectedManifestDigest: 'manifest-digest-1',
      reason: 'Please add sources',
    });
    expect(returned.isError).toBe(false);
    expect(lastRequest().url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/return`,
    );
    expect(lastRequest().body).toEqual({
      expectedManifestDigest: 'manifest-digest-1',
      reason: 'Please add sources',
    });

    const reopened = await callTool('reopen_document', {
      documentId: TEMPLATE_DOCUMENT_ID,
      reason: 'New evidence',
    });
    expect(reopened.isError).toBe(false);
    expect(lastRequest().url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/reopen`,
    );
    expect(lastRequest().body).toEqual({ reason: 'New evidence' });
  });

  it('sets comment blocking with an optional reason', async () => {
    const result = await callTool('set_comment_blocking', {
      documentId: TEMPLATE_DOCUMENT_ID,
      threadId: THREAD_ID,
      blocking: true,
      reason: 'Unresolved objection',
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('blocking: true');
    const request = lastRequest();
    expect(request.url).toBe(
      `/api/documents/${TEMPLATE_DOCUMENT_ID}/comments/${THREAD_ID}/blocking`,
    );
    expect(request.body).toEqual({
      blocking: true,
      reason: 'Unresolved objection',
    });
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
