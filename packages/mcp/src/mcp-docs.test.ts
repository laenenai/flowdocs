import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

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
});
