import {hostname} from 'node:os';

export type DependencyName = 'postgres' | 'redis' | 'openbao' | 's3';

export type DependencyHealth = {ok: boolean; checkedAt: number; error?: string};

export type InstanceState = {
  readonly id: string;
  readonly dc: string;
  draining: boolean;
  dependencies: Partial<Record<DependencyName, DependencyHealth>>;
};

let current: InstanceState | undefined;

/**
 * Identity fallback matching the deployment contract: `INSTANCE_ID` or the
 * hostname, plus the `INSTANCE_DC` label (empty when unset).
 */
function defaultIdentity(): {id: string; dc: string} {
  return {
    id: process.env.INSTANCE_ID?.trim() || hostname(),
    dc: process.env.INSTANCE_DC?.trim() ?? '',
  };
}

/**
 * Creates a fresh instance state and registers it as the process-wide
 * instance returned by `getInstanceState()`.
 */
export function createInstanceState(input: {
  id: string;
  dc: string;
}): InstanceState {
  const state: InstanceState = {
    id: input.id,
    dc: input.dc,
    draining: false,
    dependencies: {},
  };
  current = state;
  return state;
}

/**
 * Returns the process-wide instance state. Derives the identity from
 * `INSTANCE_ID`/`INSTANCE_DC` (or the hostname) if no instance was created.
 */
export function getInstanceState(): InstanceState {
  current ??= createInstanceState(defaultIdentity());
  return current;
}

/**
 * Flips the instance into drain mode. Every readiness probe fails from this
 * point on, so the ingress removes the instance before shutdown.
 */
export function beginDrain(state: InstanceState): void {
  state.draining = true;
}
