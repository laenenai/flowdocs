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
});
