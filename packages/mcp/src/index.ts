#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { assertMcpToken } from './config.js';
import { createMcpServer } from './server.js';

const DEFAULT_API_URL = 'http://localhost:3000';

async function main(): Promise<void> {
  assertMcpToken(process.env);
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  const apiUrl = process.env.COLLAB_API_URL?.trim() || DEFAULT_API_URL;
  console.error(
    `[lexical-collab-mcp] Listening on stdio. Collab API: ${apiUrl}`,
  );
}

main().catch((error: unknown) => {
  console.error('[lexical-collab-mcp] Fatal error:', error);
  process.exitCode = 1;
});
