// Regression coverage for a live failure found by the Task 16
// postgres-failover chaos mode (scripts/chaos-multi-instance.mjs):
//
// When Patroni stops the Postgres primary, the server terminates its
// open connections with FATAL 57P01 ("terminating connection due to
// administrator command"). pg-pool re-emits that error for an IDLE
// client on the pool object itself, and Node treats an 'error' event
// with no listener as fatal: every instance exited mid-failover
// ("Unhandled 'error' event ... Emitted on BoundPool"), relied on the
// container restart policy to come back, and lost all in-memory state
// (rooms, and the dev-mode signing keypair, invalidating every issued
// token). A database failover must fail closed in-process: the dead
// client is discarded, the next checkout opens a fresh connection.
import {describe, expect, it} from 'vitest';

import {pool} from './db-pool.js';

describe('shared Postgres pool', () => {
  it('absorbs idle client errors re-emitted by pg-pool instead of crashing', () => {
    // An 'error' event with no listener would throw here — reproducing
    // the process exit without needing a real Postgres shutdown.
    expect(() =>
      pool.emit('error', new Error('terminating connection due to administrator command')),
    ).not.toThrow();
  });
});
