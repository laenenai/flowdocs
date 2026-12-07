import {hostname} from 'node:os';

import {describe, expect, it, vi} from 'vitest';

import {beginDrain, createInstanceState, getInstanceState} from './instance.js';

describe('instance state', () => {
  it('defaults to not draining and records dependency health', () => {
    const state = createInstanceState({id: 'i-1', dc: 'dc1'});
    expect(state.draining).toBe(false);
    state.dependencies.postgres = {ok: true, checkedAt: 1};
    expect(state.dependencies.postgres?.ok).toBe(true);
    beginDrain(state);
    expect(state.draining).toBe(true);
  });

  it('exposes the most recently created instance', () => {
    const state = createInstanceState({id: 'i-2', dc: 'dc2'});
    expect(getInstanceState()).toBe(state);
  });

  it('derives identity from INSTANCE_ID and INSTANCE_DC when unset', async () => {
    vi.resetModules();
    const previousId = process.env.INSTANCE_ID;
    const previousDc = process.env.INSTANCE_DC;
    process.env.INSTANCE_ID = 'from-env';
    process.env.INSTANCE_DC = 'dc-env';
    try {
      const fresh = await import('./instance.js');
      const state = fresh.getInstanceState();
      expect(state.id).toBe('from-env');
      expect(state.dc).toBe('dc-env');
      expect(state).toBe(fresh.getInstanceState());
    } finally {
      if (previousId === undefined) {
        delete process.env.INSTANCE_ID;
      } else {
        process.env.INSTANCE_ID = previousId;
      }
      if (previousDc === undefined) {
        delete process.env.INSTANCE_DC;
      } else {
        process.env.INSTANCE_DC = previousDc;
      }
      vi.resetModules();
    }
  });

  it('falls back to the hostname when INSTANCE_ID is unset', async () => {
    vi.resetModules();
    const previousId = process.env.INSTANCE_ID;
    delete process.env.INSTANCE_ID;
    try {
      const fresh = await import('./instance.js');
      expect(fresh.getInstanceState().id).toBe(hostname());
    } finally {
      if (previousId !== undefined) {
        process.env.INSTANCE_ID = previousId;
      }
      vi.resetModules();
    }
  });
});
