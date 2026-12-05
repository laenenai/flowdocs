import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createMcpServer } from './server.js';

export type McpToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolManifestEntry = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
};

export type McpToolManifest = {
  generatedFrom: 'tools/list';
  tools: McpToolManifestEntry[];
};

/**
 * Ask a real MCP client what the server exposes. This is the same `tools/list`
 * payload an agent host receives, so the generated reference cannot drift into
 * a hand-maintained description of the tools.
 */
export async function collectToolManifest(): Promise<McpToolManifest> {
  const server = createMcpServer();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({
    name: 'flowdoc-docs-generator',
    version: '0.1.0',
  });

  try {
    await client.connect(clientTransport);

    const tools: Awaited<ReturnType<Client['listTools']>>['tools'] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(
        cursor === undefined ? undefined : { cursor },
      );
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    return {
      generatedFrom: 'tools/list',
      tools: tools
        .map(
          (tool): McpToolManifestEntry => ({
            name: tool.name,
            ...(tool.title === undefined ? {} : { title: tool.title }),
            ...(tool.description === undefined
              ? {}
              : { description: tool.description }),
            inputSchema: tool.inputSchema,
            ...(tool.annotations === undefined
              ? {}
              : { annotations: tool.annotations }),
          }),
        )
        .sort((left, right) => left.name.localeCompare(right.name)),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

export function renderToolManifest(manifest: McpToolManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
