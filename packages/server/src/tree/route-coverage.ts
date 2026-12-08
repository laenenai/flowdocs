import {Database} from '@hocuspocus/extension-database';
import type {ServerConfiguration} from '@hocuspocus/server';
import type {Express, Request} from 'express';

import type {Capability} from '../auth-types.js';
import {env} from '../env.js';
import {HttpError} from '../types.js';

export const TREE_ROUTE_COVERAGE_VERSION = 1 as const;

export type TreeRouteCoverageEntry = {
  method: string;
  path: string;
  documentIdFrom: 'id' | 'body' | 'room';
  capability: Capability | 'public' | 'collection' | 'tree-control';
};

export class TreeAuthorizerCoverageIncomplete extends HttpError {
  constructor(detail = 'Tree authorizer route coverage is incomplete') {
    super(403, detail, 'TreeAuthorizerCoverageIncomplete');
    this.name = 'TreeAuthorizerCoverageIncomplete';
  }
}

function document(
  method: string,
  path: string,
  capability: Capability | 'tree-control',
): TreeRouteCoverageEntry {
  return {method, path, documentIdFrom: 'id', capability};
}
function collection(method: string, path: string): TreeRouteCoverageEntry {
  return {method, path, documentIdFrom: 'body', capability: 'collection'};
}
function publicRoute(method: string, path: string): TreeRouteCoverageEntry {
  return {method, path, documentIdFrom: 'body', capability: 'public'};
}

const ALWAYS_DOCUMENT_ROUTES: TreeRouteCoverageEntry[] = [
  document('POST', '/api/documents/:id/move', 'tree-control'),
  document('GET', '/api/documents/:id', 'read'),
  document('GET', '/api/documents/:id/access', 'read'),
  document('PATCH', '/api/documents/:id', 'owner'),
  document('DELETE', '/api/documents/:id', 'owner'),
  document('POST', '/api/documents/:id/assets', 'write'),
  document('GET', '/api/documents/:id/assets/:assetId', 'read'),
  document('DELETE', '/api/documents/:id/assets/:assetId', 'write'),
  document('GET', '/api/documents/:id/markdown', 'read'),
  document('PUT', '/api/documents/:id/markdown', 'write'),
  document('GET', '/api/documents/:id/blocks', 'read'),
  document('GET', '/api/documents/:id/blocks/:blockId', 'read'),
  document('GET', '/api/documents/:id/blocks/:blockId/markdown', 'read'),
  document('PUT', '/api/documents/:id/blocks/:blockId/markdown', 'write'),
  document('POST', '/api/documents/:id/blocks', 'write'),
  document('DELETE', '/api/documents/:id/blocks/:blockId', 'write'),
  document('GET', '/api/documents/:id/translations', 'read'),
  document('GET', '/api/documents/:id/translations/:language', 'read'),
  document('POST', '/api/documents/:id/translations/:language', 'write'),
  document('DELETE', '/api/documents/:id/translations/:language', 'write'),
  document('GET', '/api/documents/:id/comments', 'read'),
  document('POST', '/api/documents/:id/comments', 'comment'),
  document('POST', '/api/documents/:id/comments/:threadId/replies', 'comment'),
  document('PATCH', '/api/documents/:id/comments/:threadId', 'comment'),
  document('DELETE', '/api/documents/:id/comments/:threadId', 'comment'),
  document('GET', '/api/documents/:id/history', 'read'),
  document('GET', '/api/documents/:id/history/:versionId', 'read'),
  document('POST', '/api/documents/:id/history/:versionId/restore', 'write'),
  document('GET', '/api/documents/:id/export', 'read'),
  document('GET', '/api/documents/:id/requirements', 'read'),
  document('POST', '/api/documents/:id/blocks/:blockId/lock', 'write'),
  document('POST', '/api/documents/:id/blocks/:blockId/approval', 'review'),
  document('POST', '/api/documents/:id/blocks/:blockId/restore', 'write'),
  document('POST', '/api/documents/:id/submit', 'write'),
  document('POST', '/api/documents/:id/accept', 'review'),
  document('POST', '/api/documents/:id/return', 'review'),
  document('POST', '/api/documents/:id/reopen', 'review'),
  document('POST', '/api/documents/:id/comments/:threadId/blocking', 'review'),
  document('GET', '/api/documents/:id/tree', 'read'),
  document('POST', '/api/documents/:id/tree/move', 'tree-control'),
  document('GET', '/api/documents/:id/tree/history', 'owner'),
  document('GET', '/api/documents/:id/tree/versions/:version', 'owner'),
  document('POST', '/api/documents/:id/tree/restore', 'owner'),
  document('GET', '/api/events', 'read'),
];

const ALWAYS_COLLECTION_ROUTES: TreeRouteCoverageEntry[] = [
  collection('GET', '/api/buckets'),
  collection('POST', '/api/buckets'),
  collection('GET', '/api/buckets/:bucket/documents/lookup'),
  collection('GET', '/api/buckets/:bucket/documents'),
  collection('POST', '/api/buckets/:bucket/documents'),
  collection('GET', '/api/buckets/:bucket'),
  collection('DELETE', '/api/buckets/:bucket'),
  collection('POST', '/api/buckets/:bucket/documents/import'),
  collection('GET', '/api/templates'),
  collection('GET', '/api/templates/:id/versions/:version'),
  publicRoute('GET', '/metrics'),
  publicRoute('GET', '/api/health'),
  publicRoute('GET', '/api/ready'),
  publicRoute('GET', '/api/auth/config'),
];

const DOC_ROUTES = [
  '/openapi.json', '/api/openapi.json', '/docs/openapi.json', '/api/docs/openapi.json',
  '/docs', '/api/docs', '/mcp-tools.json', '/api/mcp-tools.json',
  '/docs/mcp-tools.json', '/docs/mcp', '/api/docs/mcp', '/api',
].map((path) => publicRoute('GET', path));

/** All routes in the current build configuration, including every alias. */
export const TREE_ROUTE_COVERAGE: readonly TreeRouteCoverageEntry[] = [
  ...ALWAYS_DOCUMENT_ROUTES,
  ...ALWAYS_COLLECTION_ROUTES,
  ...(env.API_DOCS_ENABLED ? DOC_ROUTES : []),
  ...(env.AUTH_MODE === 'dev'
    ? [{method: 'POST', path: '/api/dev/token', documentIdFrom: 'body', capability: 'tree-control'} as const]
    : []),
  ...(!env.AUTH_DISABLE_COLLECTION_ROUTES
    ? [collection('GET', '/api/documents'), collection('POST', '/api/documents')]
    : []),
];

const HOOK_PATHS = [
  ['authenticate', 'read'],
  ['load', 'read'],
  ['update', 'write'],
  ['store', 'write'],
  ['disconnect', 'read'],
  ['read', 'read'],
] as const;

export function hocuspocusTreeCoverage(
  actual?: Partial<ServerConfiguration>,
): TreeRouteCoverageEntry[] {
  const hasDatabaseRead = actual === undefined
    ? true
    : actual.extensions?.some(
        (extension) => extension instanceof Database &&
          typeof extension.configuration.fetch === 'function',
      ) === true;
  const present = (hook: (typeof HOOK_PATHS)[number][0]): boolean => {
    if (actual === undefined) return true;
    switch (hook) {
      case 'authenticate': return typeof actual.onAuthenticate === 'function';
      case 'load': return typeof actual.onLoadDocument === 'function';
      case 'update': return typeof actual.onChange === 'function';
      case 'store': return typeof actual.onStoreDocument === 'function';
      case 'disconnect': return typeof actual.onDisconnect === 'function';
      case 'read': return hasDatabaseRead;
    }
  };
  return HOOK_PATHS.filter(([hook]) => present(hook)).map(([hook, capability]) => ({
    method: 'HOOK',
    path: `hocuspocus:${hook}`,
    documentIdFrom: 'room',
    capability,
  }));
}

function key(entry: Pick<TreeRouteCoverageEntry, 'method' | 'path'>): string {
  return `${entry.method.toUpperCase()} ${entry.path}`;
}
function same(left: TreeRouteCoverageEntry, right: TreeRouteCoverageEntry): boolean {
  return left.documentIdFrom === right.documentIdFrom && left.capability === right.capability;
}

export function assertTreeAuthorizerCoverage(
  actual: readonly TreeRouteCoverageEntry[],
): void {
  const byRoute = new Map<string, TreeRouteCoverageEntry>();
  for (const entry of actual) {
    const route = key(entry);
    if (byRoute.has(route)) throw new TreeAuthorizerCoverageIncomplete();
    byRoute.set(route, entry);
  }
  const expected = [...TREE_ROUTE_COVERAGE, ...hocuspocusTreeCoverage()];
  for (const entry of expected) {
    const found = byRoute.get(key(entry));
    if (found === undefined || !same(found, entry)) {
      throw new TreeAuthorizerCoverageIncomplete(
        `TreeAuthorizerCoverageIncomplete: ${key(entry)}`,
      );
    }
    byRoute.delete(key(entry));
  }
  if (byRoute.size > 0) {
    throw new TreeAuthorizerCoverageIncomplete(
      `TreeAuthorizerCoverageIncomplete: unlisted ${[...byRoute.keys()].join(', ')}`,
    );
  }
}

type RouteLayer = {
  route?: {path?: unknown; methods?: Record<string, boolean>};
  handle?: {stack?: RouteLayer[]};
  stack?: RouteLayer[];
};

/** Reads the real Express 5 router; no source-code approximation is involved. */
export function actualTreeRouteCoverage(app: Express): TreeRouteCoverageEntry[] {
  const expected = new Map(TREE_ROUTE_COVERAGE.map((entry) => [key(entry), entry]));
  const found = new Map<string, TreeRouteCoverageEntry>();
  const root = (app as unknown as {router?: RouteLayer; _router?: RouteLayer}).router ??
    (app as unknown as {_router?: RouteLayer})._router;
  const walk = (stack: readonly RouteLayer[] | undefined): void => {
    for (const layer of stack ?? []) {
      if (layer.route?.path !== undefined) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const method of Object.keys(layer.route.methods ?? {})) {
          if (layer.route.methods?.[method] !== true || method === '_all') continue;
          for (const path of paths) {
            const route = key({method, path: String(path)});
            const entry = expected.get(route);
            // Preserve an unlisted row so readiness fails closed instead of
            // silently dropping it from the actual inventory.
            found.set(route, entry ?? {
              method: method.toUpperCase(), path: String(path),
              documentIdFrom: 'body', capability: 'public',
            });
          }
        }
      }
      walk(layer.stack ?? layer.handle?.stack);
    }
  };
  walk(root?.stack);
  return [...found.values()];
}

/** Called from each confidential route wrapper before any document work. */
export function assertRequestTreeCoverage(req: Request): void {
  const route = (req as {route?: {path?: unknown}}).route?.path;
  const path = `${req.baseUrl}${String(route)}`;
  const entry = TREE_ROUTE_COVERAGE.find(
    (candidate) => candidate.method === req.method.toUpperCase() && candidate.path === path,
  );
  if (entry === undefined) throw new TreeAuthorizerCoverageIncomplete();
}
