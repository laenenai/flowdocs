import {randomUUID,timingSafeEqual} from 'node:crypto';

import type {AccessClaims,Actor} from '../auth-types.js';
import {pool,retentionPool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {toTreeClaims,isReservedTreeOwner} from './claims.js';
import {invalidateTreeAfterCommit} from './connection-invalidator.js';
import {loadTreeRoomEventHead} from './tree-db.js';
import {appendSecurityLedgerEntry,privacyHmac,verifiedTombstoneLedgerHead} from './activity-store.js';

export type ErasureResourceKind = 'tree-content' | 'comment' | 'asset' | 'export' | 'support-bundle';
const KINDS = new Set<ErasureResourceKind>(['tree-content','comment','asset','export','support-bundle']);
const REASONS = new Set(['owner-request','privacy-request','retention-expiry','legal-erasure']);
const HOLD_REASONS = new Set(['litigation','regulatory-investigation','preservation-order']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function bad(message = 'Invalid privacy request',status = 422,code = 'PrivacyRequestInvalid'): never {
  throw new HttpError(status,message,code);
}
function locator(kind: ErasureResourceKind,value: string): string {
  if (typeof value !== 'string' || value.length > 300 || value.length === 0) bad('Invalid resource locator',400,'InvalidResourceLocator');
  if (kind === 'tree-content' && !UUID.test(value)) bad('Invalid resource locator',400,'InvalidResourceLocator');
  if ((kind === 'comment' || kind === 'asset')) {
    const [documentId,resourceId,extra] = value.split('/');
    if (extra !== undefined || !UUID.test(documentId!) || !SAFE_ID.test(resourceId ?? '')) bad('Invalid resource locator',400,'InvalidResourceLocator');
  }
  if ((kind === 'export' || kind === 'support-bundle') && !SAFE_ID.test(value)) bad('Invalid resource locator',400,'InvalidResourceLocator');
  return value;
}
function hashEqual(left: string,right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left,'hex'),Buffer.from(right,'hex'));
}

async function assertOwner(claims: AccessClaims,kind: ErasureResourceKind,resourceLocator: string): Promise<void> {
  let documentId: string | null = null;
  if (kind === 'tree-content') documentId = resourceLocator;
  else if (kind === 'comment' || kind === 'asset') documentId = resourceLocator.split('/')[0]!;
  else {
    const artifact = await pool.query<{target_document_id: string | null}>(
      'SELECT target_document_id FROM tree_artifact_copies WHERE id=$1 AND available', [resourceLocator],
    );
    documentId = artifact.rows[0]?.target_document_id ?? null;
  }
  if (documentId === null) throw new HttpError(403,'Tree access denied','TreeForbidden');
  const resource = await pool.query<{
    tree_id: string; bucket: string; key: string;
  }>(
    `SELECT t.document_id AS tree_id,d.bucket,d.key
       FROM document_tree_content c JOIN document_trees t ON t.document_id=c.tree_document_id
       JOIN documents d ON d.id=t.document_id WHERE c.content_document_id=$1`,
    [documentId],
  );
  const row = resource.rows[0];
  if (row === undefined) throw new HttpError(403,'Tree access denied','TreeForbidden');
  const selected = toTreeClaims(claims,{treeId: row.tree_id,bucket: row.bucket,key: row.key});
  if (selected === null || !isReservedTreeOwner(selected) || claims.role !== 'owner') {
    throw new HttpError(403,'Tree access denied','TreeForbidden');
  }
}

export async function requestErasure(input: {
  resourceKind: ErasureResourceKind;
  resourceLocator: string;
  idempotencyKey: string;
  reasonCode: string;
  claims: AccessClaims;
}): Promise<{erasureId: string; status: 'pending' | 'complete'}> {
  if (!KINDS.has(input.resourceKind)) bad();
  const resourceLocator = locator(input.resourceKind,input.resourceLocator);
  if (!SAFE_ID.test(input.idempotencyKey) || !REASONS.has(input.reasonCode)) bad();
  if (!input.claims.actor.id || input.claims.expiresAt !== undefined && input.claims.expiresAt <= Date.now()) {
    throw new HttpError(401,'Invalid or expired access token');
  }
  const locatorHash = privacyHmac(`locator\0${input.resourceKind}\0${resourceLocator}`);
  const requestHash = privacyHmac(`request\0${input.resourceKind}\0${locatorHash}\0${input.reasonCode}\0${input.claims.actor.id}`);
  // A completed resource is intentionally gone, so an idempotent replay must
  // be answered before trying to re-resolve ownership of that resource.
  const replay = await pool.query<{id: string;request_hash: string;status: 'pending' | 'complete'}>(
    'SELECT id,request_hash,status FROM tree_erasure_requests WHERE requested_by=$1 AND idempotency_key=$2',
    [input.claims.actor.id,input.idempotencyKey],
  );
  if (replay.rows[0] !== undefined) {
    if (!hashEqual(replay.rows[0].request_hash,requestHash)) throw new HttpError(409,'Idempotency replay conflicts with the original request','ErasureReplayConflict');
    return {erasureId: replay.rows[0].id,status: replay.rows[0].status};
  }
  await assertOwner(input.claims,input.resourceKind,resourceLocator);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`${input.claims.actor.id.length}:${input.claims.actor.id}${input.idempotencyKey}`]);
    const previous = await client.query<{id: string;request_hash: string;status: 'pending' | 'complete'}>(
      'SELECT id,request_hash,status FROM tree_erasure_requests WHERE requested_by=$1 AND idempotency_key=$2 FOR UPDATE',
      [input.claims.actor.id,input.idempotencyKey],
    );
    if (previous.rows[0] !== undefined) {
      if (!hashEqual(previous.rows[0].request_hash,requestHash)) throw new HttpError(409,'Idempotency replay conflicts with the original request','ErasureReplayConflict');
      await client.query('COMMIT');
      return {erasureId: previous.rows[0].id,status: previous.rows[0].status};
    }
    const erasureId = randomUUID();
    await client.query(
      `INSERT INTO tree_erasure_requests(id,resource_kind,resource_locator,locator_hash,request_hash,idempotency_key,reason_code,requested_by)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [erasureId,input.resourceKind,resourceLocator,locatorHash,requestHash,input.idempotencyKey,input.reasonCode,input.claims.actor.id],
    );
    await appendSecurityLedgerEntry({
      eventType: 'erasure.requested',treeDocumentId: null,documentId: input.resourceKind === 'tree-content' ? resourceLocator : null,
      actorId: input.claims.actor.id,payload: {erasureId,requestHash,resourceHmac: locatorHash,status: 'pending'},
    },client);
    await client.query('COMMIT');
    return {erasureId,status: 'pending'};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

export async function loadErasureRequestHash(erasureId: string): Promise<string> {
  if (!UUID.test(erasureId)) bad('Invalid erasure request',400);
  const result = await pool.query<{request_hash: string}>(
    'SELECT request_hash FROM tree_erasure_requests WHERE id=$1',[erasureId],
  );
  if (result.rows[0] === undefined) throw new HttpError(404,'Erasure request not found','ErasureRequestNotFound');
  return result.rows[0].request_hash;
}

export async function approveErasure(input: {
  erasureId: string; administrator: Actor; expectedRequestHash: string;
}): Promise<{receiptHash: string}> {
  if (!UUID.test(input.erasureId) || !input.administrator.id || !hashEqual(input.expectedRequestHash,input.expectedRequestHash)) {
    bad('Invalid erasure approval',400);
  }
  const locator = await pool.query<{locator_hash: string;requested_by: string;request_hash: string;resource_locator: string | null;resource_kind: ErasureResourceKind}>(
    'SELECT locator_hash,requested_by,request_hash,resource_locator,resource_kind FROM tree_erasure_requests WHERE id=$1',[input.erasureId],
  );
  const row = locator.rows[0];
  if (row === undefined) throw new HttpError(404,'Erasure request not found','ErasureRequestNotFound');
  if (row.requested_by === input.administrator.id) throw new HttpError(403,'An independent privacy administrator is required','IndependentApprovalRequired');
  if (!hashEqual(row.request_hash,input.expectedRequestHash)) throw new HttpError(409,'The reviewed erasure request has changed','ErasureRequestHashConflict');
  const receiptHash = privacyHmac(`erasure-receipt\0${input.erasureId}\0${input.expectedRequestHash}\0${input.administrator.id}`);
  const client = await retentionPool.connect();
  let treeId: string | null = null;
  try {
    await client.query('BEGIN');
    await verifiedTombstoneLedgerHead(client);
    if (row.resource_kind === 'tree-content' && row.resource_locator !== null) {
      const ownership = await client.query<{tree_document_id: string}>(
        'SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1',
        [row.resource_locator],
      );
      treeId = ownership.rows[0]?.tree_document_id ?? null;
    }
    await client.query('SELECT tree_privacy_approve_erasure($1,$2,$3,$4,$5)',
      [input.erasureId,input.administrator.id,input.expectedRequestHash,row.locator_hash,receiptHash]);
    await client.query('COMMIT');
    // The erasure approval writes no tree event, so the room-fence head is the
    // correct invalidation hint. The full SSE head may lead it after a
    // label-only title edit, and invalidateTree rejects a hint it cannot verify.
    if (treeId !== null) await invalidateTreeAfterCommit(treeId,await loadTreeRoomEventHead([treeId]));
    return {receiptHash};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const message = error instanceof Error ? error.message : '';
    if (/ownership mismatch/.test(message)) throw new HttpError(409,'The resource does not belong to the locator document','ErasureResourceOwnershipMismatch');
    if (/approval conflict/.test(message)) throw new HttpError(409,'The completed erasure was approved by another administrator','ErasureApprovalReplayConflict');
    if (/independent approval|request hash/.test(message)) throw new HttpError(409,'The reviewed erasure request has changed','ErasureRequestHashConflict');
    if (/legal hold/.test(message)) throw new HttpError(409,'A legal hold blocks erasure','PrivacyLegalHold');
    throw error;
  } finally { client.release(); }
}

export async function createLegalHold(input: {
  scopeKind: 'tree' | 'document' | 'backup' | 'log';
  scopeId: string;
  reasonCode: string;
  authority: string;
  creator: Actor;
  reviewAfter: Date;
}): Promise<{holdId: string}> {
  const now = Date.now();
  if (!['tree','document','backup','log'].includes(input.scopeKind) || !SAFE_ID.test(input.scopeId) && !UUID.test(input.scopeId) ||
    !HOLD_REASONS.has(input.reasonCode) || !/^[A-Za-z0-9 .:_-]{1,128}$/.test(input.authority) ||
    !input.creator.id || !Number.isFinite(input.reviewAfter.getTime()) ||
    input.reviewAfter.getTime() <= now || input.reviewAfter.getTime() > now + 90 * 86_400_000) bad();
  const holdId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (input.scopeKind === 'tree' || input.scopeKind === 'document') {
      const resource = await client.query(
        input.scopeKind === 'tree'
          ? 'SELECT document_id AS id FROM document_trees WHERE document_id=$1 FOR SHARE'
          : 'SELECT id FROM documents WHERE id=$1 FOR SHARE',
        [input.scopeId],
      );
      if (resource.rows[0] === undefined) bad('Legal hold scope is unavailable',404,'LegalHoldScopeNotFound');
    }
    await client.query(
      `INSERT INTO tree_legal_holds(id,scope_kind,scope_id,reason_code,authority,creator_id,review_after)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [holdId,input.scopeKind,input.scopeId,input.reasonCode,input.authority,input.creator.id,input.reviewAfter],
    );
    await appendSecurityLedgerEntry({eventType: 'privacy.hold.created',treeDocumentId: input.scopeKind === 'tree' ? input.scopeId : null,
      documentId: input.scopeKind === 'document' ? input.scopeId : null,actorId: input.creator.id,
      payload: {holdId,status: 'active'}},client);
    await client.query('COMMIT');
    return {holdId};
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { client.release(); }
}

export async function releaseLegalHold(input: {holdId: string; administrator: Actor}): Promise<void> {
  if (!UUID.test(input.holdId) || !input.administrator.id) bad('Invalid hold release',400);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE tree_legal_holds SET released_at=now() WHERE id=$1 AND released_at IS NULL RETURNING scope_kind,scope_id`,
      [input.holdId],
    );
    if (result.rows[0] === undefined) throw new HttpError(404,'Legal hold not found or already released','LegalHoldNotFound');
    await appendSecurityLedgerEntry({eventType: 'privacy.hold.released',
      treeDocumentId: result.rows[0].scope_kind === 'tree' ? result.rows[0].scope_id : null,
      documentId: result.rows[0].scope_kind === 'document' ? result.rows[0].scope_id : null,
      actorId: input.administrator.id,payload: {holdId: input.holdId,status: 'released'}},client);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { client.release(); }
}
