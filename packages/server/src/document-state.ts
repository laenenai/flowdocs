import {createHash} from 'node:crypto';

import * as Y from 'yjs';

export type StateRelation =
  | 'equal'
  | 'stored-dominates'
  | 'incoming-dominates'
  | 'concurrent';

type Clocks = Map<number, number>;

function decodeClocks(state: Uint8Array): Clocks {
  return Y.decodeStateVector(stateVectorOf(state));
}

/**
 * Returns the encoded state vector for an update, i.e. the highest clock seen
 * per client. Useful for cheaply comparing or logging document versions.
 */
export function stateVectorOf(state: Uint8Array): Uint8Array {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return Y.encodeStateVector(doc);
  } finally {
    doc.destroy();
  }
}

/**
 * Classifies how two encoded document states relate.
 *
 * A state dominates another when it contains at least every struct the other
 * has: for every client, its clock is at least as high, and strictly higher for
 * at least one client. Clients missing from a state count as clock zero, so a
 * state holding unknown clients is never dominated by one that lacks them.
 */
export function compareStates(
  stored: Uint8Array,
  incoming: Uint8Array,
): StateRelation {
  const storedClocks = decodeClocks(stored);
  const incomingClocks = decodeClocks(incoming);

  let storedGreater = false;
  let incomingGreater = false;
  const clients = new Set([
    ...storedClocks.keys(),
    ...incomingClocks.keys(),
  ]);
  for (const client of clients) {
    const storedClock = storedClocks.get(client) ?? 0;
    const incomingClock = incomingClocks.get(client) ?? 0;
    if (storedClock > incomingClock) {
      storedGreater = true;
    } else if (incomingClock > storedClock) {
      incomingGreater = true;
    }
  }

  if (!storedGreater && !incomingGreater) {
    return 'equal';
  }
  if (storedGreater && !incomingGreater) {
    return 'stored-dominates';
  }
  if (incomingGreater && !storedGreater) {
    return 'incoming-dominates';
  }
  return 'concurrent';
}

/** Merges two encoded document states without losing either history. */
export function mergeStates(
  stored: Uint8Array,
  incoming: Uint8Array,
): Uint8Array {
  return Y.mergeUpdates([stored, incoming]);
}

/** Returns the hex sha256 digest of an encoded document state. */
export function hashState(state: Uint8Array): string {
  return createHash('sha256').update(state).digest('hex');
}
