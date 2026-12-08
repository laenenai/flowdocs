import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import type {AddressInfo} from 'node:net';
import type http from 'node:http';

import express from 'express';
import {afterAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {createReadiness, type Readiness} from '../readiness.js';
import {buildCollaborationServerConfiguration} from '../collab.js';
import {createTreeRoomInvalidator} from './connection-invalidator.js';
import {getInstanceState} from '../instance.js';
import {
  actualTreeRouteCoverage,
  assertHocuspocusHookBehavior,
  brandTreeHook,
  probeTreeHook,
  assertRequestTreeCoverage,
  assertRequestTreeAuthorization,
  assertTreeAuthorizerCoverage,
  hocuspocusTreeCoverage,
} from './route-coverage.js';
import {pool} from '../db.js';

describe('actual Express route and hook coverage', () => {
  it('matches the live createApi router rather than a source-string list', () => {
    const app = createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never});
    const actual = [
      ...actualTreeRouteCoverage(app),
      ...hocuspocusTreeCoverage(),
    ];
    expect(actual.some((entry) => entry.path === '/api/documents/:id/move')).toBe(true);
    expect(actual.some((entry) => entry.path === '/api/documents/:id/export')).toBe(true);
    expect(actual.some((entry) => entry.path === '/api/buckets/:bucket/documents/import')).toBe(true);
    expect(() => assertTreeAuthorizerCoverage(actual)).not.toThrow();
  });

  it('fails coverage for every actual route and hook removed in turn', () => {
    const app = createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never});
    const actual = [...actualTreeRouteCoverage(app), ...hocuspocusTreeCoverage()];
    expect(actual.length).toBeGreaterThan(60);
    for (let removed = 0; removed < actual.length; removed += 1) {
      const candidate = actual.filter((_entry, index) => index !== removed);
      expect(
        () => assertTreeAuthorizerCoverage(candidate),
        `removed ${actual[removed]!.method} ${actual[removed]!.path}`,
      ).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
    }
  });

  it('fails readiness when any actual row is removed or changed', async () => {
    const app = createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never});
    const actual = actualTreeRouteCoverage(app).filter(
      (entry) => entry.path !== '/api/documents/:id/move',
    );
    const readiness = createReadiness({
      instance: getInstanceState(),
      postgres: async () => true,
      redis: async () => true,
      migrations: async () => true,
      treeAuthorizerCoverage: async () => {
        assertTreeAuthorizerCoverage([...actual, ...hocuspocusTreeCoverage()]);
        return true;
      },
    });
    const result = await readiness.api();
    expect(result.ready).toBe(false);
    expect(result.checks.treeAuthorizerCoverage).toMatchObject({
      ok: false, error: expect.stringContaining('TreeAuthorizerCoverageIncomplete'),
    });
  });

  it('default-denies a confidential request with no matching inventory row', async () => {
    const app = express();
    app.get('/api/documents/:id/secret', (req, res, next) => {
      assertRequestTreeCoverage(req);
      res.json({secret: true});
      next();
    });
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      const candidate = error as {status?: number; code?: string};
      res.status(candidate.status ?? 500).json({code: candidate.code});
    });
    const server: http.Server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    try {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/documents/learned-id/secret`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({code: 'TreeAuthorizerCoverageIncomplete'});
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('fails a real second server readiness when an actual route wrapper is removed', async () => {
    const collaboration = buildCollaborationServerConfiguration({record: vi.fn()} as never);
    let readiness: Readiness;
    const app = createApi({closeConnections: vi.fn()} as never, {} as never, {
      treeHub: {} as never,
      readiness: {api: () => readiness.api(), websocket: () => readiness.websocket()},
    });
    readiness = createReadiness({
      instance: getInstanceState(), postgres: async () => true, redis: async () => true,
      migrations: async () => true,
      treeAuthorizerCoverage: async () => {
        assertTreeAuthorizerCoverage([
          ...actualTreeRouteCoverage(app),
          ...hocuspocusTreeCoverage(collaboration),
        ]);
        await assertHocuspocusHookBehavior(collaboration);
        return true;
      },
    });
    // Replace the real matched comments handler with an unbranded handler on
    // the production-equivalent router, not an invented route or source scan.
    const root = (app as unknown as {router: {stack: Array<Record<string, any>>}}).router;
    const layer = root.stack.find((candidate) => candidate.route?.path === '/api/documents/:id/comments' && candidate.route.methods.post);
    expect(layer).toBeDefined();
    if (layer === undefined) throw new Error('Real comments route layer missing');
    layer.route.stack[layer.route.stack.length - 1].handle = (
      _req: express.Request, res: express.Response,
    ) => res.status(200).json({unwrapped: true});
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    readiness = readiness!;
    try {
      expect((await readiness.api()).checks.treeAuthorizerCoverage).toMatchObject({
        ok: false, error: expect.stringContaining('TreeAuthorizerCoverageIncomplete'),
      });
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ready`,
      );
      expect(response.status).toBe(503);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('default-denies a real route whose authorization capability was widened', () => {
    const req = {
      method: 'GET', baseUrl: '', params: {id: 'learned-document'},
      route: {path: '/api/documents/:id'},
    } as unknown as express.Request;
    expect(() => assertRequestTreeAuthorization(req, 'learned-document', 'owner')).toThrow(
      expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}),
    );
  });

  it.each([
    'onAuthenticate', 'onLoadDocument', 'onChange', 'onStoreDocument', 'onDisconnect',
    'onStateless', 'onTokenSync', 'beforeHandleMessage',
  ] as const)('fails coverage when %s becomes a no-op', (hook) => {
    const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
    const routes = actualTreeRouteCoverage(
      createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never}),
    );
    const mutated = {...base, [hook]: async () => undefined};
    expect(() => assertTreeAuthorizerCoverage([
      ...routes, ...hocuspocusTreeCoverage(mutated),
    ])).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
  });

  it('fails coverage when the database read hook becomes an unbranded no-op', () => {
    const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
    const database = base.extensions!.find((extension) =>
      typeof extension === 'object' && extension !== null && 'configuration' in extension &&
      typeof (extension as {configuration?: {fetch?: unknown}}).configuration?.fetch === 'function',
    ) as {configuration: {fetch: () => Promise<null>}};
    database.configuration.fetch = async () => null;
    const routes = actualTreeRouteCoverage(
      createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never}),
    );
    expect(() => assertTreeAuthorizerCoverage([
      ...routes, ...hocuspocusTreeCoverage(base),
    ])).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
  });

  it('authorizes inside a branded no-op and behaviorally verifies allowed delegation', async () => {
    const authorize = async (payload: {context?: unknown}) => {
      if (payload.context === null) throw new Error('denied test context');
      return payload.context;
    };
    const hook = brandTreeHook('hocuspocus:store', 'write', authorize, () => undefined);
    await expect(hook({context: null})).rejects.toThrow('denied test context');
    await expect(probeTreeHook(hook)).resolves.toEqual({denied: true, delegated: true});
  });

  it('rejects a branded hook whose declared capability no longer matches inventory', async () => {
    const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
    const authorize = async (payload: {context?: unknown}) => {
      if (payload.context === null) throw new Error('denied test context');
      return payload.context;
    };
    const wrong = brandTreeHook('hocuspocus:store', 'read',
      async (payload: {context?: unknown; lastContext?: unknown}) => authorize(payload),
      () => undefined,
    );
    const routes = actualTreeRouteCoverage(
      createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never}),
    );
    expect(() => assertTreeAuthorizerCoverage([
      ...routes, ...hocuspocusTreeCoverage({...base, onStoreDocument: wrong}),
    ])).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
    await expect(assertHocuspocusHookBehavior({...base, onStoreDocument: wrong})).rejects.toMatchObject({
      code: 'TreeAuthorizerCoverageIncomplete',
    });
  });

  it.each([
    'onStateless', 'onTokenSync', 'beforeHandleMessage',
  ] as const)(
    'fails readiness when %s is missing or unbranded',
    (hook) => {
      const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
      const routes = actualTreeRouteCoverage(
        createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never}),
      );
      const missing = {...base, [hook]: undefined};
      expect(() => assertTreeAuthorizerCoverage([
        ...routes, ...hocuspocusTreeCoverage(missing),
      ])).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
    },
  );

  it.each([
    ['onStateless', 'hocuspocus:stateless', 'read'],
    ['onTokenSync', 'hocuspocus:token-sync', 'write'],
    ['beforeHandleMessage', 'hocuspocus:before-handle-message', 'read'],
  ] as const)(
    'fails readiness when %s declares the wrong capability',
    async (hook, path, wrongCapability) => {
      const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
      const authorize = async (payload: {context?: unknown}) => {
        if (payload.context === null) throw new Error('denied test context');
        return payload.context;
      };
      const wrong = brandTreeHook(path, wrongCapability, authorize, () => undefined);
      const routes = actualTreeRouteCoverage(
        createApi({closeConnections: vi.fn()} as never, {} as never, {treeHub: {} as never}),
      );
      expect(() => assertTreeAuthorizerCoverage([
        ...routes, ...hocuspocusTreeCoverage({...base, [hook]: wrong}),
      ])).toThrow(expect.objectContaining({code: 'TreeAuthorizerCoverageIncomplete'}));
      await expect(assertHocuspocusHookBehavior({...base, [hook]: wrong})).rejects.toMatchObject({
        code: 'TreeAuthorizerCoverageIncomplete',
      });
    },
  );

  it.each([
    ['hocuspocus:stateless', 'write'],
    ['hocuspocus:token-sync', 'read'],
    ['hocuspocus:before-handle-message', 'write'],
  ] as const)(
    'denies a denied context and delegates an allowed context for %s',
    async (path, capability) => {
      let delegated = 0;
      const hook = brandTreeHook(
        path,
        capability,
        async (payload: {context?: unknown}) => {
          if (payload.context === null) throw new Error('denied test context');
          return payload.context;
        },
        () => {
          delegated += 1;
        },
      );
      await expect(hook({context: null})).rejects.toThrow('denied test context');
      expect(delegated).toBe(0);
      // The probe's own allowed-context delegate must run exactly once.
      await expect(probeTreeHook(hook)).resolves.toEqual({denied: true, delegated: true});
    },
  );

  it('behaviorally checks every production hook with denied and allowed contexts', async () => {
    const base = buildCollaborationServerConfiguration({record: vi.fn()} as never);
    await expect(assertHocuspocusHookBehavior(base)).resolves.toBeUndefined();
  });

  it('keeps the production invalidator probes default-deny during revoked-connection cleanup', async () => {
    const invalidator = createTreeRoomInvalidator({
      closeConnections: vi.fn(),
      listTreeContentDocumentIds: async () => [],
      loadTreeEventHead: async () => 0,
      now: Date.now,
      reconciliationMs: 60_000,
    });
    try {
      const base = buildCollaborationServerConfiguration({record: vi.fn()} as never, {
        treeRooms: invalidator,
      });
      await expect(assertHocuspocusHookBehavior(base)).resolves.toBeUndefined();
    } finally {
      invalidator.close();
    }
  });
});

afterAll(async () => {
  if (TEST_DATABASE_URL) await pool.end();
});
