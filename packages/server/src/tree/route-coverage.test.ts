import {readdir, readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

import {
  assertTreeAuthorizerCoverage,
  hocuspocusTreeCoverage,
  TREE_ROUTE_COVERAGE,
  TreeAuthorizerCoverageIncomplete,
  type TreeRouteCoverageEntry,
} from './route-coverage.js';

describe('versioned tree authorizer coverage', () => {
  it('accepts the complete versioned actual-route and hook inventory', () => {
    expect(() => assertTreeAuthorizerCoverage([
      ...TREE_ROUTE_COVERAGE,
      ...hocuspocusTreeCoverage(),
    ])).not.toThrow();
    expect(TREE_ROUTE_COVERAGE).toContainEqual(expect.objectContaining({
      method: 'POST', path: '/api/documents/:id/move', capability: 'tree-control',
    }));
    expect(TREE_ROUTE_COVERAGE).toContainEqual({
      method: 'GET',
      path: '/api/documents/:id/comments/events',
      documentIdFrom: 'id',
      capability: 'read',
    });
    for (const [method, path] of [
      ['POST', '/api/documents/:id/tree/nodes'],
      ['PATCH', '/api/documents/:id/tree/nodes/:nodeId'],
      ['DELETE', '/api/documents/:id/tree/nodes/:nodeId'],
      ['POST', '/api/documents/:id/tree/move'],
    ] as const) {
      expect(TREE_ROUTE_COVERAGE).toContainEqual({
        method, path, documentIdFrom: 'id', capability: 'tree-control',
      });
    }
    for (const action of ['preview', 'apply']) {
      expect(TREE_ROUTE_COVERAGE).toContainEqual({
        method: 'POST',
        path: `/api/documents/:id/tree/template/${action}`,
        documentIdFrom: 'id',
        capability: 'tree-control',
      });
    }
    for (const [method, path] of [
      ['POST', '/api/privacy/erasures'],
      ['POST', '/api/privacy/erasures/:erasureId/approve'],
      ['POST', '/api/privacy/holds'],
      ['DELETE', '/api/privacy/holds/:holdId'],
    ] as const) {
      expect(TREE_ROUTE_COVERAGE).toContainEqual({
        method, path, documentIdFrom: 'body', capability: 'tree-control',
      });
    }
    expect(hocuspocusTreeCoverage().map((entry) => entry.path)).toEqual([
      'hocuspocus:authenticate', 'hocuspocus:load', 'hocuspocus:update',
      'hocuspocus:store', 'hocuspocus:disconnect', 'hocuspocus:read',
      'hocuspocus:stateless', 'hocuspocus:token-sync', 'hocuspocus:before-handle-message',
    ]);
    for (const [path, capability] of [
      ['hocuspocus:stateless', 'write'],
      ['hocuspocus:token-sync', 'read'],
      ['hocuspocus:before-handle-message', 'write'],
    ] as const) {
      expect(hocuspocusTreeCoverage()).toContainEqual({
        method: 'HOOK', path, documentIdFrom: 'room', capability,
      });
    }
  });

  it('detects a wrapper removed from the actual collaboration configuration', () => {
    expect(() => assertTreeAuthorizerCoverage([
      ...TREE_ROUTE_COVERAGE,
      ...hocuspocusTreeCoverage({}),
    ])).toThrow(TreeAuthorizerCoverageIncomplete);
  });

  it('fails closed for an omitted or wrongly wrapped confidential entry', () => {
    const actual: TreeRouteCoverageEntry[] = [
      ...TREE_ROUTE_COVERAGE,
      ...hocuspocusTreeCoverage(),
    ];
    for (const candidate of [
      actual.filter((entry) => entry.path !== '/api/documents/:id/comments'),
      actual.map((entry) => entry.path === '/api/documents/:id/move'
        ? {...entry, capability: 'collection' as const}
        : entry),
      [...actual, {method: 'GET', path: '/api/documents/:id/debug/state', documentIdFrom: 'id' as const, capability: 'read' as const}],
    ]) {
      expect(() => assertTreeAuthorizerCoverage(candidate)).toThrow(TreeAuthorizerCoverageIncomplete);
      expect(() => assertTreeAuthorizerCoverage(candidate)).toThrow(
        expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}),
      );
    }
  });
  it('rejects every deleted document-template, migration, and schema-3 symbol', async () => {
    const srcRoot = fileURLToPath(new URL('..', import.meta.url));
    const files = (await readdir(srcRoot, {recursive: true}))
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .map((file) => path.join(srcRoot, file));
    const source = (await Promise.all(files.map((file) => readFile(file, 'utf8')))).join('\n');
    for (const legacy of [
      /templateRoles/,
      /document_block_signoffs/,
      /document_status_events/,
      /document_blocks/,
      /document_sections/,
      /migration_state/,
      /template_schema_version/,
      /owner-only-migration/,
      /OWNER_ONLY_MIGRATION/,
      /tree\.migration\.applied/,
      /tree\.migration\.grants\.approved/,
      /loadPinnedTemplate/,
      /closeTreeRoomsForMigration/,
      /\bschema:\s*3\b/,
    ]) {
      expect(source, `legacy symbol ${legacy}`).not.toMatch(legacy);
    }
    for (const route of [
      '/api/documents/:id/requirements',
      '/api/documents/:id/tree/migration/grants/',
      '/api/documents/:id/comments/:threadId/blocking',
      '/api/documents/:id/submit',
      '/api/documents/:id/accept',
      '/api/documents/:id/return',
      '/api/documents/:id/reopen',
    ]) {
      expect(source, `legacy route ${route}`).not.toContain(route);
    }
    const api = await readFile(path.join(srcRoot, 'api.ts'), 'utf8');
    expect(api).not.toContain('mountFlowdocRoutes');
    expect(api).not.toContain('/api/documents/:id/export');
    expect(api).not.toContain('/api/buckets/:bucket/documents/import');
  });

});
