import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';

import type {AccessClaims} from '../auth-types.js';
import type {ScopedTreeSnapshot, TreeClaims, TreeSnapshot} from './types.js';

export type RecipientCursorProjection = {
  documentId: string;
  subscriptionId: string;
  hash: string;
  expiresAt: number;
};

export type RecipientCursorStore = {
  readonly size: number;
  get(cursor: string): RecipientCursorProjection | undefined;
  set(cursor: string, projection: RecipientCursorProjection): void;
  delete(cursor: string): void;
  deleteForSubscription(subscriptionId: string): void;
  deleteForDocument(documentId: string): void;
  oldestCursor(): string | undefined;
  clear(): void;
};

/** Process-local replay evidence with actual expiry timers, including after disconnect. */
export function createRecipientCursorStore(): RecipientCursorStore {
  const states = new Map<string, RecipientCursorProjection>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const remove = (cursor: string): void => {
    const timer = timers.get(cursor);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(cursor);
    states.delete(cursor);
  };
  return {
    get size() { return states.size; },
    get(cursor) {
      const state = states.get(cursor);
      if (state !== undefined && state.expiresAt <= Date.now()) {
        remove(cursor);
        return undefined;
      }
      return state;
    },
    set(cursor, projection) {
      remove(cursor);
      if (projection.expiresAt <= Date.now()) return;
      states.set(cursor, projection);
      const timer = setTimeout(() => remove(cursor), Math.max(0, projection.expiresAt - Date.now()));
      timer.unref();
      timers.set(cursor, timer);
    },
    delete: remove,
    deleteForSubscription(subscriptionId) {
      for (const [cursor, state] of states) {
        if (state.subscriptionId === subscriptionId) remove(cursor);
      }
    },
    deleteForDocument(documentId) {
      for (const [cursor, state] of states) {
        if (state.documentId === documentId) remove(cursor);
      }
    },
    oldestCursor() { return states.keys().next().value; },
    clear() {
      for (const cursor of [...states.keys()]) remove(cursor);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      states.clear();
    },
  };
}

export type RecipientTreeSnapshot =
  | {
      target: {treeId: string};
      rootId: string | null;
      nodes: TreeSnapshot['nodes'];
    }
  | {
      scope: 'section';
      target: {treeId: string; nodeId: string; documentId: string};
      rootId: null;
      nodes: ScopedTreeSnapshot['nodes'];
    };

export type RecipientTreeDelivery =
  | {
      type: 'tree.invalidated';
      cursor: string;
      /** Set only when every newly observed event was a label-only rename. */
      labelOnly?: boolean;
    }
  | {type: 'tree.snapshot'; cursor: string; snapshot: RecipientTreeSnapshot};

// Cursors are process-local bearer references, not a portable event log API. A
// restart or a different process therefore fails closed to a fresh projection.
const CURSOR_KEY = randomBytes(32);
const CURSOR_VERSION = 1;
const DEFAULT_CURSOR_TTL_MS = 15 * 60 * 1000;

export function recipientCursorExpiry(access: AccessClaims | undefined, now = Date.now()): number {
  return access?.expiresAt ?? now + DEFAULT_CURSOR_TTL_MS;
}

export function recipientSubscriptionId(input: {
  documents: readonly string[];
  access?: AccessClaims;
  accessByDocument?: ReadonlyMap<string, AccessClaims>;
}): string {
  const bindingByDocument = (access: AccessClaims | undefined) => ({
    actor: access?.actor.id ?? 'anonymous',
    role: access?.role ?? 'viewer',
    expiresAt: access?.expiresAt ?? null,
    grants: access?.treeGrants?.map((grant) => ({
      treeId: grant.treeId, role: grant.role,
      nodeId: grant.nodeId ?? null, documentId: grant.documentId ?? null,
      nodeRoles: grant.nodeRoles ?? null,
    })) ?? null,
  });
  const binding = input.accessByDocument === undefined
    ? {...bindingByDocument(input.access), documents: [...input.documents].sort()}
    : [...input.documents].sort().map((documentId) => ({
        documentId,
        ...bindingByDocument(input.accessByDocument?.get(documentId)),
      }));
  return createHash('sha256').update(JSON.stringify(binding)).digest('base64url');
}

export function issueOpaqueSubscriptionCursor(input: {
  subscriptionId: string;
  eventSeq: number;
  expiresAt: number;
}): string {
  if (!Number.isSafeInteger(input.eventSeq) || input.eventSeq < 0 || !Number.isSafeInteger(input.expiresAt)) {
    throw new Error('Invalid recipient cursor payload');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', CURSOR_KEY, iv);
  const payload = Buffer.from(JSON.stringify({
    v: CURSOR_VERSION,
    subscriptionId: input.subscriptionId,
    eventSeq: input.eventSeq,
    expiresAt: input.expiresAt,
  }));
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from([CURSOR_VERSION]), iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

export function parseOpaqueSubscriptionCursor(
  cursor: string,
  input: {subscriptionId: string; now?: number},
): {eventSeq: number; expiresAt: number} | null {
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
    const packed = Buffer.from(cursor, 'base64url');
    if (packed.length < 1 + 12 + 16 + 1 || packed[0] !== CURSOR_VERSION) return null;
    const decipher = createDecipheriv('aes-256-gcm', CURSOR_KEY, packed.subarray(1, 13));
    decipher.setAuthTag(packed.subarray(13, 29));
    const parsed = JSON.parse(Buffer.concat([
      decipher.update(packed.subarray(29)), decipher.final(),
    ]).toString('utf8')) as {
      v?: unknown; subscriptionId?: unknown; eventSeq?: unknown; expiresAt?: unknown;
    };
    if (
      parsed.v !== CURSOR_VERSION || parsed.subscriptionId !== input.subscriptionId ||
      typeof parsed.eventSeq !== 'number' || !Number.isSafeInteger(parsed.eventSeq) || parsed.eventSeq < 0 ||
      typeof parsed.expiresAt !== 'number' || !Number.isSafeInteger(parsed.expiresAt) ||
      parsed.expiresAt <= (input.now ?? Date.now())
    ) return null;
    return {eventSeq: parsed.eventSeq, expiresAt: parsed.expiresAt};
  } catch {
    return null;
  }
}

/** Removes every global version while preserving exactly the filtered graph. */
export function toRecipientTreeSnapshot(
  snapshot: TreeSnapshot,
  claims: TreeClaims,
): RecipientTreeSnapshot {
  if (snapshot.scope === 'section') {
    if (claims.scope !== 'section' || claims.binding?.nodeId === undefined || claims.binding.documentId === undefined) {
      throw new Error('Scoped recipient delivery requires its exact bound target');
    }
    return {
      scope: 'section',
      target: {
        treeId: snapshot.documentId,
        nodeId: claims.binding.nodeId,
        documentId: claims.binding.documentId,
      },
      rootId: null,
      nodes: structuredClone(snapshot.nodes),
    };
  }
  return {
    target: {treeId: snapshot.documentId},
    rootId: snapshot.rootId,
    nodes: structuredClone(snapshot.nodes),
  };
}

export function recipientProjectionHash(snapshot: RecipientTreeSnapshot): string {
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('base64url');
}
