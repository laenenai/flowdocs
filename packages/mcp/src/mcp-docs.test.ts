import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  TreeRequirements,
  TreeSectionRequirement,
} from './api.js';
import { createMcpServer } from './server.js';
import { collectToolManifest } from './tool-manifest.js';

const MANIFEST_PATH = new URL('../../../docs/mcp-tools.json', import.meta.url);
const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const NODE_ID = '22222222-2222-4222-8222-222222222222';
const BLOCK_ID = '33333333-3333-4333-8333-333333333333';

let cachedManifest: ReturnType<typeof collectToolManifest> | null = null;

function manifest(): ReturnType<typeof collectToolManifest> {
  cachedManifest ??= collectToolManifest();
  return cachedManifest;
}

const requirements: TreeRequirements = {
  documentId: DOCUMENT_ID,
  treeVersion: 4,
  state: 'in_review',
  template: {id: 'flowdoc/default-tree', version: '1.0.0', label: 'Default'},
  sections: [
    {
      nodeId: NODE_ID,
      label: {en: 'Overview'},
      sectionTypeKey: 'overview',
      review: 'required',
      state: 'submitted',
      digest: 'a'.repeat(64),
      blocks: [
        {
          blockId: BLOCK_ID,
          blockKey: 'summary',
          label: {en: 'Summary'},
          blockType: 'paragraph',
          required: true,
          present: true,
          readonly: false,
          locked: false,
          canUnlock: false,
          digest: 'b'.repeat(64),
          checks: [],
        },
      ],
      checks: [
        {
          id: 'summary_filled',
          kind: 'block_filled',
          blockId: BLOCK_ID,
          status: 'pass',
          message: 'The summary is filled in.',
          severity: 'blocking',
          checkVersion: 1,
          evaluatedAt: '2026-12-09T00:00:00.000Z',
        },
      ],
      latestSignoff: null,
      allowedActions: ['accept', 'return'],
      requiredMet: true,
      blockingChecksPass: true,
    },
  ],
  summary: {
    requiredTotal: 1,
    requiredAccepted: 0,
    blockingFailures: 0,
    submissionMet: true,
    acceptanceMet: false,
  },
  allowedActions: ['accept', 'return'],
  latestEvent: null,
};

const section: TreeSectionRequirement = requirements.sections[0]!;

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

  it('exposes exactly the tree template and review tools', async () => {
    const { tools } = await manifest();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      'list_templates', 'create_tree', 'get_tree_requirements',
      'submit_tree_section', 'accept_tree_section', 'return_tree_section',
      'reopen_tree_section', 'set_tree_block_lock',
    ]));
    for (const removed of [
      'get_template', 'create_document_from_template', 'get_requirements',
      'approve_block', 'submit_document', 'accept_document', 'return_document',
      'reopen_document', 'set_comment_blocking', 'set_block_lock',
      'export_flowdoc', 'import_flowdoc',
    ]) {
      expect(names, removed).not.toContain(removed);
    }
  });

  it('describes create_document as default blank-tree creation', async () => {
    const { tools } = await manifest();
    const tool = tools.find((entry) => entry.name === 'create_document');
    expect(tool, 'missing tool create_document').toBeDefined();
    const description = tool!.description ?? '';
    expect(description).toContain('blank tree');
    expect(description).toContain('flowdoc/blank-tree');
    expect(description).not.toContain('untemplated');
    expect(description).not.toContain('empty document');
  });

  it('publishes the tree tools with their required inputs', async () => {
    const { tools } = await manifest();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const expected: Record<string, string[]> = {
      list_templates: [],
      create_tree: ['title'],
      get_tree_requirements: ['documentId'],
      submit_tree_section: ['documentId', 'nodeId', 'expectedDigest'],
      accept_tree_section: ['documentId', 'nodeId', 'expectedDigest'],
      return_tree_section: ['documentId', 'nodeId', 'expectedDigest', 'reason'],
      reopen_tree_section: ['documentId', 'nodeId', 'reason'],
      set_tree_block_lock: ['documentId', 'nodeId', 'blockId', 'locked'],
    };
    for (const [name, required] of Object.entries(expected)) {
      const tool = byName.get(name);
      expect(tool, `missing tool ${name}`).toBeDefined();
      expect(tool!.inputSchema.required ?? [], name).toEqual(
        expect.arrayContaining(required),
      );
    }
  });
});

type RecordedRequest = {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: unknown;
};

type TreeApiStub = {
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
};

async function startTreeApiStub(): Promise<TreeApiStub> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body: unknown = raw === '' ? undefined : JSON.parse(raw);
      requests.push({
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body,
      });

      const json = (status: number, payload: unknown) => {
        response.writeHead(status, {'content-type': 'application/json'});
        response.end(JSON.stringify(payload));
      };

      const path = request.url ?? '';
      if (request.method === 'GET' && path === '/api/templates') {
        json(200, {
          templates: [{
            id: 'flowdoc/default-tree',
            version: '1.0.0',
            scope: 'deployment',
            label: 'Default tree',
            kind: 'tree',
            requiredCount: 2,
            optionalCount: 1,
          }],
        });
        return;
      }
      if (request.method === 'POST' && path === '/api/buckets/default/documents') {
        json(201, {
          id: DOCUMENT_ID,
          bucket: 'default',
          key: 'trees/new-tree',
          address: 'default/trees/new-tree',
          title: 'New tree',
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        });
        return;
      }
      if (
        request.method === 'GET' &&
        path === `/api/documents/${DOCUMENT_ID}/tree/requirements`
      ) {
        json(200, requirements);
        return;
      }
      if (
        request.method === 'POST' &&
        path === `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/submit`
      ) {
        json(200, section);
        return;
      }
      if (
        request.method === 'POST' &&
        path === `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/accept`
      ) {
        json(200, section);
        return;
      }
      if (
        request.method === 'POST' &&
        path === `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/return`
      ) {
        json(200, section);
        return;
      }
      if (
        request.method === 'POST' &&
        path === `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/reopen`
      ) {
        json(200, section);
        return;
      }
      if (
        request.method === 'POST' &&
        path ===
          `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/blocks/${BLOCK_ID}/lock`
      ) {
        json(200, section);
        return;
      }
      json(404, {error: 'not found'});
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}

describe('tree tools', () => {
  let stub: TreeApiStub;
  let client: Client;
  const previousApiUrl = process.env.COLLAB_API_URL;
  const previousToken = process.env.COLLAB_API_TOKEN;

  beforeAll(async () => {
    stub = await startTreeApiStub();
    process.env.COLLAB_API_URL = stub.baseUrl;
    process.env.COLLAB_API_TOKEN = 'stub-bearer-token';
    const server = createMcpServer();
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({name: 'mcp-tree-test', version: '0.1.0'});
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await stub.close();
    if (previousApiUrl === undefined) delete process.env.COLLAB_API_URL;
    else process.env.COLLAB_API_URL = previousApiUrl;
    if (previousToken === undefined) delete process.env.COLLAB_API_TOKEN;
    else process.env.COLLAB_API_TOKEN = previousToken;
  });

  async function callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{result: CallToolResult; text: string; request: RecordedRequest}> {
    const result = (await client.callTool({
      name,
      arguments: args,
    })) as CallToolResult;
    const request = stub.requests.at(-1);
    if (request === undefined) throw new Error('No request was recorded');
    const text = result.content
      .filter((item) => item.type === 'text')
      .map((item) => (item as {text: string}).text)
      .join('\n');
    return {result, text, request};
  }

  it('lists tree templates through the bearer-authenticated API', async () => {
    const { result, text, request } = await callTool('list_templates', {});
    expect(result.isError).toBeFalsy();
    expect(text).toContain('flowdoc/default-tree');
    expect(text).toContain('required 2');
    expect(request.method).toBe('GET');
    expect(request.path).toBe('/api/templates');
    expect(request.headers.authorization).toBe('Bearer stub-bearer-token');
  });

  it('creates a tree with kind and the default blank-tree pin', async () => {
    const { result, text, request } = await callTool('create_tree', {
      bucket: 'default',
      title: 'New tree',
    });
    expect(result.isError).toBeFalsy();
    expect(text).toContain(DOCUMENT_ID);
    expect(request.method).toBe('POST');
    expect(request.path).toBe('/api/buckets/default/documents');
    expect(request.body).toMatchObject({
      kind: 'tree',
      templateId: 'flowdoc/blank-tree',
      templateVersion: '1.0.0',
      title: 'New tree',
    });
  });

  it('reads requirements with section state, block count, and checks', async () => {
    const { result, text, request } = await callTool('get_tree_requirements', {
      documentId: DOCUMENT_ID,
    });
    expect(result.isError).toBeFalsy();
    expect(text).toContain('state: in_review');
    expect(text).toContain(NODE_ID);
    expect(text).toContain('blocks=1');
    expect(text).toContain('check summary_filled pass');
    expect(request.method).toBe('GET');
    expect(request.path).toBe(
      `/api/documents/${DOCUMENT_ID}/tree/requirements`,
    );
  });

  it('drives section submit, accept, return, and reopen routes', async () => {
    const digest = 'c'.repeat(64);
    for (const [name, expectedPath, expectedBody] of [
      [
        'submit_tree_section',
        `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/submit`,
        {expectedDigest: digest},
      ],
      [
        'accept_tree_section',
        `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/accept`,
        {expectedDigest: digest, reason: 'Looks good'},
      ],
      [
        'return_tree_section',
        `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/return`,
        {expectedDigest: digest, reason: 'Needs work'},
      ],
      [
        'reopen_tree_section',
        `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/reopen`,
        {reason: 'New round'},
      ],
    ] as const) {
      const args: Record<string, unknown> = {
        documentId: DOCUMENT_ID,
        nodeId: NODE_ID,
      };
      if (name !== 'reopen_tree_section') args.expectedDigest = digest;
      if (name === 'accept_tree_section') args.reason = 'Looks good';
      if (name === 'return_tree_section') args.reason = 'Needs work';
      if (name === 'reopen_tree_section') args.reason = 'New round';
      const { result, text, request } = await callTool(name, args);
      expect(result.isError, name).toBeFalsy();
      expect(text, name).toContain('state=submitted');
      expect(request.method, name).toBe('POST');
      expect(request.path, name).toBe(expectedPath);
      expect(request.body, name).toEqual(expectedBody);
    }
  });

  it('sets a tree block lock with node, block, state, and reason', async () => {
    const { result, request } = await callTool('set_tree_block_lock', {
      documentId: DOCUMENT_ID,
      nodeId: NODE_ID,
      blockId: BLOCK_ID,
      locked: true,
      reason: 'Freeze the clause',
    });
    expect(result.isError).toBeFalsy();
    expect(request.method).toBe('POST');
    expect(request.path).toBe(
      `/api/documents/${DOCUMENT_ID}/tree/sections/${NODE_ID}/blocks/${BLOCK_ID}/lock`,
    );
    expect(request.body).toEqual({locked: true, reason: 'Freeze the clause'});
  });
});
