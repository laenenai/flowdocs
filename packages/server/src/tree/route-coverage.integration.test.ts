import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import type {AddressInfo} from 'node:net';
import type http from 'node:http';

import express from 'express';
import {afterAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {createReadiness} from '../readiness.js';
import {getInstanceState} from '../instance.js';
import {
  actualTreeRouteCoverage,
  assertRequestTreeCoverage,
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
});

afterAll(async () => {
  if (TEST_DATABASE_URL) await pool.end();
});
