import {Database} from '@hocuspocus/extension-database';
import type {ServerConfiguration} from '@hocuspocus/server';
import type {Express, NextFunction, Request, RequestHandler, Response} from 'express';

import type {Capability} from '../auth-types.js';
import {internalOperationContext} from '../auth-request.js';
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
    super(403, `${detail} (coverage v${TREE_ROUTE_COVERAGE_VERSION})`, 'TreeAuthorizerCoverageIncomplete');
    this.name = 'TreeAuthorizerCoverageIncomplete';
  }
}

const WRAPPER_BRAND = Symbol('flowdoc.tree-authorizer.wrapper');
type HookPayload = {
  documentName: string;
  context?: unknown;
  lastContext?: unknown;
  token?: string;
  connectionConfig?: {readOnly: boolean};
  connection?: {context?: unknown};
  update?: Uint8Array;
  payload?: unknown;
};
type HookBrand = {
  kind: 'hook';
  version: number;
  path: string;
  capability: Capability;
  probe(): Promise<{denied: true; delegated: true}>;
};
type WrapperBrand =
  | {kind: 'rest'; version: number; guard: typeof assertRequestTreeCoverage}
  | HookBrand;

function brandOf(value: unknown): WrapperBrand | null {
  if (typeof value !== 'function') return null;
  return (value as {[WRAPPER_BRAND]?: WrapperBrand})[WRAPPER_BRAND] ?? null;
}

/** Couples runtime default-deny to the exact branded wrapper readiness inspects. */
export function brandTreeRouteHandler(handler: RequestHandler): RequestHandler {
  const wrapped: RequestHandler = (req, res, next) => {
    try {
      assertRequestTreeCoverage(req);
    } catch (error) {
      next(error);
      return;
    }
    handler(req, res, next);
  };
  Object.defineProperty(wrapped, WRAPPER_BRAND, {
    value: {kind: 'rest', version: TREE_ROUTE_COVERAGE_VERSION, guard: assertRequestTreeCoverage},
  });
  return wrapped;
}

const DENIED_HOOK_PAYLOAD: HookPayload = {
  documentName: 'tree-hook-coverage-denied',
  context: null,
  lastContext: null,
  token: 'invalid-tree-coverage-token',
  connectionConfig: {readOnly: false},
};
const ALLOWED_HOOK_PAYLOAD: HookPayload = {
  documentName: 'tree-hook-coverage-internal',
  context: internalOperationContext({id: 'coverage', name: 'Coverage'}),
  lastContext: internalOperationContext({id: 'coverage', name: 'Coverage'}),
  connectionConfig: {readOnly: false},
  // Stateless/token-sync hooks authorize the connection context rather than the
  // top-level document context; the internal marker keeps the probe claim-free.
  connection: {context: internalOperationContext({id: 'coverage', name: 'Coverage'})},
};

/**
 * Authorization always runs before delegation. A branded no-op therefore still
 * rejects denied calls, while the probe proves allowed calls reach the handler.
 */
export function brandTreeHook<Payload, Authorized, Result>(
  path: string,
  capability: Capability,
  authorize: (payload: Payload) => Promise<Authorized>,
  handler: (payload: Payload, authorization: Authorized) => Result | Promise<Result>,
): (payload: Payload) => Promise<Result> {
  const wrap = (delegate: typeof handler) => async (payload: Payload): Promise<Result> => {
    const authorization = await authorize(payload);
    return delegate(payload, authorization);
  };
  const wrapped = wrap(handler);
  const probe = async (): Promise<{denied: true; delegated: true}> => {
    const delegated = {count: 0};
    try {
      await wrapped(DENIED_HOOK_PAYLOAD as Payload);
    } catch {
      if (delegated.count !== 0) throw new TreeAuthorizerCoverageIncomplete();
      try {
        await wrap(() => {
          delegated.count += 1;
          return undefined as Result;
        })(ALLOWED_HOOK_PAYLOAD as Payload);
      } catch {
        throw new TreeAuthorizerCoverageIncomplete();
      }
      if ((delegated.count as number) !== 1) throw new TreeAuthorizerCoverageIncomplete();
      return {denied: true, delegated: true};
    }
    throw new TreeAuthorizerCoverageIncomplete();
  };
  Object.defineProperty(wrapped, WRAPPER_BRAND, {
    value: {kind: 'hook', version: TREE_ROUTE_COVERAGE_VERSION, path, capability, probe},
  });
  return wrapped;
}

export async function probeTreeHook(
  handler: unknown,
): Promise<{denied: true; delegated: true}> {
  const brand = brandOf(handler);
  if (brand?.kind !== 'hook') throw new TreeAuthorizerCoverageIncomplete();
  return brand.probe();
}

function validHookBrand(handler: unknown, path: string, capability: Capability): boolean {
  const brand = brandOf(handler);
  return brand?.kind === 'hook' &&
    brand.version === TREE_ROUTE_COVERAGE_VERSION &&
    brand.path === path &&
    brand.capability === capability;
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
  document('GET', '/api/documents/:id/assets', 'read'),
  document('GET', '/api/documents/:id/assets/:assetId', 'read'),
  document('DELETE', '/api/documents/:id/assets/:assetId', 'write'),
  document('GET', '/api/documents/:id/assets/:assetId/annotations', 'read'),
  document('POST', '/api/documents/:id/assets/:assetId/annotations', 'comment'),
  document('PATCH', '/api/documents/:id/assets/:assetId/annotations/:annotationId', 'comment'),
  document('DELETE', '/api/documents/:id/assets/:assetId/annotations/:annotationId', 'comment'),
  document('GET', '/api/documents/:id/markdown', 'read'),
  document('PUT', '/api/documents/:id/markdown', 'write'),
  document('GET', '/api/documents/:id/blocks', 'read'),
  document('GET', '/api/documents/:id/blocks/:blockId', 'read'),
  document('GET', '/api/documents/:id/blocks/:blockId/markdown', 'read'),
  document('PUT', '/api/documents/:id/blocks/:blockId/markdown', 'write'),
  document('POST', '/api/documents/:id/blocks', 'write'),
  document('DELETE', '/api/documents/:id/blocks/:blockId', 'write'),
  document('GET', '/api/documents/:id/canonical', 'read'),
  document('GET', '/api/documents/:id/translations', 'read'),
  document('GET', '/api/documents/:id/translations/:language', 'read'),
  document('POST', '/api/documents/:id/translations/:language', 'write'),
  document('DELETE', '/api/documents/:id/translations/:language', 'write'),
  document('GET', '/api/documents/:id/search', 'read'),
  document('GET', '/api/documents/:id/comments', 'read'),
  document('GET', '/api/documents/:id/comments/events', 'read'),
  document('POST', '/api/documents/:id/comments', 'comment'),
  document('GET', '/api/documents/:id/comments/:threadId/replies', 'read'),
  document('POST', '/api/documents/:id/comments/:threadId/replies', 'comment'),
  document('PATCH', '/api/documents/:id/comments/:threadId', 'comment'),
  document('DELETE', '/api/documents/:id/comments/:threadId', 'comment'),
  document('GET', '/api/documents/:id/history', 'read'),
  document('GET', '/api/documents/:id/history/:versionId', 'read'),
  document('POST', '/api/documents/:id/history/:versionId/restore', 'write'),
  document('GET', '/api/documents/:id/tree', 'read'),
  document('POST', '/api/documents/:id/tree/nodes', 'tree-control'),
  document('PATCH', '/api/documents/:id/tree/nodes/:nodeId', 'tree-control'),
  document('DELETE', '/api/documents/:id/tree/nodes/:nodeId', 'tree-control'),
  document('POST', '/api/documents/:id/tree/move', 'tree-control'),
  document('PATCH', '/api/documents/:id/section-title', 'write'),
  document('GET', '/api/documents/:id/tree/history', 'owner'),
  document('GET', '/api/documents/:id/tree/versions/:version', 'owner'),
  document('POST', '/api/documents/:id/tree/restore', 'owner'),
  document('POST', '/api/documents/:id/tree/template/preview', 'tree-control'),
  document('POST', '/api/documents/:id/tree/template/apply', 'tree-control'),
  document('GET', '/api/documents/:id/tree/metadata', 'read'),
  document('GET', '/api/documents/:id/tree/requirements', 'read'),
  document('POST', '/api/documents/:id/tree/sections/:nodeId/submit', 'read'),
  document('POST', '/api/documents/:id/tree/sections/:nodeId/accept', 'read'),
  document('POST', '/api/documents/:id/tree/sections/:nodeId/return', 'read'),
  document('POST', '/api/documents/:id/tree/sections/:nodeId/reopen', 'read'),
  document('POST', '/api/documents/:id/tree/sections/:nodeId/blocks/:blockId/lock', 'read'),
  document('POST', '/api/documents/:id/tree/accept', 'read'),
  document('POST', '/api/documents/:id/tree/return', 'read'),
  document('POST', '/api/documents/:id/tree/reopen', 'read'),
  document('GET', '/api/events', 'read'),
  document('GET', '/api/content-events', 'read'),
];

const ALWAYS_COLLECTION_ROUTES: TreeRouteCoverageEntry[] = [
  {method: 'POST', path: '/api/pdf-documents', documentIdFrom: 'body', capability: 'write'},
  {method: 'POST', path: '/api/privacy/erasures', documentIdFrom: 'body', capability: 'tree-control'},
  {method: 'POST', path: '/api/privacy/erasures/:erasureId/approve', documentIdFrom: 'body', capability: 'tree-control'},
  {method: 'POST', path: '/api/privacy/holds', documentIdFrom: 'body', capability: 'tree-control'},
  {method: 'DELETE', path: '/api/privacy/holds/:holdId', documentIdFrom: 'body', capability: 'tree-control'},
  collection('GET', '/api/buckets'),
  collection('POST', '/api/buckets'),
  collection('GET', '/api/buckets/:bucket/documents/lookup'),
  collection('GET', '/api/buckets/:bucket/documents'),
  collection('POST', '/api/buckets/:bucket/documents'),
  collection('GET', '/api/buckets/:bucket'),
  collection('DELETE', '/api/buckets/:bucket'),
  collection('GET', '/api/templates'),
  collection('POST', '/api/templates'),
  collection('GET', '/api/templates/:id/versions/:version'),
  collection('POST', '/api/templates/validate'),
  publicRoute('GET', '/metrics'),
  publicRoute('GET', '/api/health'),
  publicRoute('GET', '/api/ready'),
  publicRoute('POST', '/api/csp-report'),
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
  ['stateless', 'write'],
  ['token-sync', 'read'],
  ['before-handle-message', 'write'],
] as const;

export function hocuspocusTreeCoverage(
  actual?: Partial<ServerConfiguration>,
): TreeRouteCoverageEntry[] {
  const hasDatabaseRead = actual === undefined
    ? true
    : actual.extensions?.some(
        (extension) => extension instanceof Database &&
          validHookBrand(extension.configuration.fetch, 'hocuspocus:read', 'read'),
      ) === true;
  const present = (hook: (typeof HOOK_PATHS)[number][0]): boolean => {
    if (actual === undefined) return true;
    switch (hook) {
      case 'authenticate': return validHookBrand(actual.onAuthenticate, 'hocuspocus:authenticate', 'read');
      case 'load': return validHookBrand(actual.onLoadDocument, 'hocuspocus:load', 'read');
      case 'update': return validHookBrand(actual.onChange, 'hocuspocus:update', 'write');
      case 'store': return validHookBrand(actual.onStoreDocument, 'hocuspocus:store', 'write');
      case 'disconnect': return validHookBrand(actual.onDisconnect, 'hocuspocus:disconnect', 'read');
      case 'read': return hasDatabaseRead;
      case 'stateless': return validHookBrand(actual.onStateless, 'hocuspocus:stateless', 'write');
      case 'token-sync': return validHookBrand(actual.onTokenSync, 'hocuspocus:token-sync', 'read');
      case 'before-handle-message': return validHookBrand(actual.beforeHandleMessage, 'hocuspocus:before-handle-message', 'write');
    }
  };
  return HOOK_PATHS.filter(([hook]) => present(hook)).map(([hook, capability]) => ({
    method: 'HOOK',
    path: `hocuspocus:${hook}`,
    documentIdFrom: 'room',
    capability,
  }));
}

/** Behaviorally proves every live hook's wrapper before readiness certifies it. */
export async function assertHocuspocusHookBehavior(
  actual: Partial<ServerConfiguration>,
): Promise<void> {
  const databaseRead = actual.extensions?.find(
    (extension) => extension instanceof Database,
  )?.configuration.fetch;
  const handlers: Record<(typeof HOOK_PATHS)[number][0], unknown> = {
    authenticate: actual.onAuthenticate,
    load: actual.onLoadDocument,
    update: actual.onChange,
    store: actual.onStoreDocument,
    disconnect: actual.onDisconnect,
    read: databaseRead,
    stateless: actual.onStateless,
    'token-sync': actual.onTokenSync,
    'before-handle-message': actual.beforeHandleMessage,
  };
  for (const [hook, capability] of HOOK_PATHS) {
    const path = `hocuspocus:${hook}`;
    if (!validHookBrand(handlers[hook], path, capability)) {
      throw new TreeAuthorizerCoverageIncomplete(
        `TreeAuthorizerCoverageIncomplete: wrapper/capability ${path}`,
      );
    }
    await probeTreeHook(handlers[hook]);
  }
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
  route?: {
    path?: unknown;
    methods?: Record<string, boolean>;
    stack?: Array<{handle?: unknown}>;
  };
  handle?: {stack?: RouteLayer[]} | RequestHandler;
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
            if (entry !== undefined && entry.capability !== 'public') {
              const valid = layer.route.stack?.some((handler) => {
                const brand = brandOf(handler.handle);
                return brand?.kind === 'rest' &&
                  brand.version === TREE_ROUTE_COVERAGE_VERSION &&
                  brand.guard === assertRequestTreeCoverage;
              }) === true;
              if (!valid) {
                throw new TreeAuthorizerCoverageIncomplete(
                  `TreeAuthorizerCoverageIncomplete: unbranded ${route}`,
                );
              }
            }
            // Preserve an unlisted row so readiness fails closed instead of
            // silently dropping it from the actual inventory.
            found.set(route, entry ?? {
              method: method.toUpperCase(), path: String(path),
              documentIdFrom: 'body', capability: 'public',
            });
          }
        }
      }
      walk(layer.stack ?? (layer.handle as {stack?: RouteLayer[]} | undefined)?.stack);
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

/** Binds the route's actual document id and capability to its inventory row. */
export function assertRequestTreeAuthorization(
  req: Request,
  documentId: string,
  capability: Capability,
): void {
  assertRequestTreeCoverage(req);
  const path = `${req.baseUrl}${String((req as {route?: {path?: unknown}}).route?.path)}`;
  const entry = TREE_ROUTE_COVERAGE.find(
    (candidate) => candidate.method === req.method.toUpperCase() && candidate.path === path,
  )!;
  if (
    entry.path !== '/api/events' &&
    entry.path !== '/api/content-events' &&
    entry.documentIdFrom === 'id' &&
    req.params.id !== documentId
  ) {
    throw new TreeAuthorizerCoverageIncomplete();
  }
  const nestedPolicyPaths = new Set([
    'PUT /api/documents/:id/blocks/:blockId/markdown',
    'DELETE /api/documents/:id/blocks/:blockId',
    'POST /api/documents/:id/comments/:threadId/replies',
    'PATCH /api/documents/:id/comments/:threadId',
    'DELETE /api/documents/:id/comments/:threadId',
  ]);
  const nestedAssociation =
    (req.method === 'POST' && path === '/api/documents/:id/blocks' && req.body?.afterBlockId) ||
    (req.method === 'POST' && path === '/api/documents/:id/comments' && req.body?.blockId);
  const baseReadForNamedPolicy =
    capability === 'read' &&
    (nestedPolicyPaths.has(`${req.method.toUpperCase()} ${path}`) || nestedAssociation);
  const allowed =
    entry.capability === 'tree-control' ||
    entry.capability === capability ||
    baseReadForNamedPolicy ||
    false;
  if (!allowed) throw new TreeAuthorizerCoverageIncomplete();
}
