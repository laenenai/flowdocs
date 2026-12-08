import {describe, expect, it} from 'vitest';

import {beginDrain, createInstanceState} from './instance.js';
import {createReadiness} from './readiness.js';

describe('readiness', () => {
  it('is not ready while draining even when all probes pass', async () => {
    const state = createInstanceState({id: 'i-1', dc: 'dc1'});
    const readiness = createReadiness({
      instance: state,
      postgres: async () => true,
      redis: async () => true,
      migrations: async () => true,
    });
    expect((await readiness.api()).ready).toBe(true);
    beginDrain(state);
    expect((await readiness.api()).ready).toBe(false);
    expect((await readiness.websocket()).ready).toBe(false);
  });

  it('keeps API readiness true when Redis is down but WebSocket readiness false', async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => true,
      redis: async () => false,
      migrations: async () => true,
    });
    expect((await readiness.api()).ready).toBe(true);
    expect((await readiness.websocket()).ready).toBe(false);
  });

  it('reports a throwing probe as a failed check with its error', async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => {
        throw new Error('connection refused');
      },
      redis: async () => true,
      migrations: async () => true,
    });
    const result = await readiness.websocket();
    expect(result.ready).toBe(false);
    expect(result.checks.postgres).toEqual({
      ok: false,
      error: 'connection refused',
    });
    expect(result.checks.draining).toEqual({ok: true});
    expect(result.checks.migrations).toEqual({ok: true});
    expect(result.checks.redis).toEqual({ok: true});
  });

  it('includes the default tree template check in both readiness results', async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => true,
      redis: async () => true,
      migrations: async () => true,
      defaultTreeTemplate: async () => true,
    });
    const api = await readiness.api();
    expect(api.ready).toBe(true);
    expect(api.checks.defaultTreeTemplate).toEqual({ok: true});
    const websocket = await readiness.websocket();
    expect(websocket.ready).toBe(true);
    expect(websocket.checks.defaultTreeTemplate).toEqual({ok: true});
  });

  it('fails closed when the configured default tree template is unavailable', async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => true,
      redis: async () => true,
      migrations: async () => true,
      defaultTreeTemplate: async () => false,
    });
    const api = await readiness.api();
    expect(api.ready).toBe(false);
    expect(api.checks.defaultTreeTemplate).toEqual({ok: false});
    const websocket = await readiness.websocket();
    expect(websocket.ready).toBe(false);
    expect(websocket.checks.defaultTreeTemplate).toEqual({ok: false});
  });

  it('reports a throwing default tree template probe as a failed check', async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
      postgres: async () => true,
      redis: async () => true,
      migrations: async () => true,
      defaultTreeTemplate: async () => {
        throw new Error(
          'Default tree template acme/custom-tree@1.2.3 is unavailable: no published deployment-scoped row',
        );
      },
    });
    const result = await readiness.api();
    expect(result.ready).toBe(false);
    expect(result.checks.defaultTreeTemplate).toEqual({
      ok: false,
      error:
        'Default tree template acme/custom-tree@1.2.3 is unavailable: no published deployment-scoped row',
    });
  });

  it('fails API and websocket readiness when the actual database roles are not restricted',async () => {
    const readiness = createReadiness({
      instance: createInstanceState({id: 'i-1',dc: 'dc1'}),
      postgres: async () => true,redis: async () => true,migrations: async () => true,
      databaseRoles: async () => false,
    });
    expect((await readiness.api()).checks.databaseRoles).toEqual({ok: false});
    expect((await readiness.api()).ready).toBe(false);
    expect((await readiness.websocket()).ready).toBe(false);
  });
});
