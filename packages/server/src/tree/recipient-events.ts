import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';

import type {AccessClaims} from '../auth-types.js';
import type {ScopedTreeSnapshot, TreeClaims, TreeSnapshot} from './types.js';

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
  | {type: 'tree.invalidated'; cursor: string}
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
}): string {
  const binding = {
    actor: input.access?.actor.id ?? 'anonymous',
    role: input.access?.role ?? 'viewer',
    documents: [...input.documents].sort(),
    expiresAt: input.access?.expiresAt ?? null,
    grants: input.access?.treeGrants?.map((grant) => ({
      treeId: grant.treeId, role: grant.role,
      nodeId: grant.nodeId ?? null, documentId: grant.documentId ?? null,
      nodeRoles: grant.nodeRoles ?? null,
    })) ?? null,
  };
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
