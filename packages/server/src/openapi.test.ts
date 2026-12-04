import {readFile} from 'node:fs/promises';

import {describe, expect, it} from 'vitest';

type OpenApiDocument = {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
};

function openApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

describe('OpenAPI document', () => {
  it('documents every /api route exposed by api.ts', async () => {
    const document = JSON.parse(
      await readFile(new URL('../../../docs/openapi.json', import.meta.url), 'utf8'),
    ) as OpenApiDocument;

    expect(document.openapi).toBe('3.1.0');

    const source = await readFile(new URL('./api.ts', import.meta.url), 'utf8');
    const routes = [
      ...source.matchAll(
        /app\.(get|post|put|patch|delete)\(\s*'(\/api\/[^']*)'/g,
      ),
    ].map((match) => ({
      method: match[1]!.toLowerCase(),
      path: openApiPath(match[2]!),
    }));

    expect(routes.length).toBeGreaterThan(20);
    for (const route of routes) {
      expect(
        document.paths[route.path]?.[route.method],
        `missing OpenAPI operation ${route.method.toUpperCase()} ${route.path}`,
      ).toBeDefined();
    }
  });
});
