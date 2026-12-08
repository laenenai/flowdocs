import {randomUUID} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';
import {$getBlockId} from '@lexical/extension';
import type {PoolClient} from 'pg';

import type {Actor} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {withLiveDocument} from '../live-document.js';
import {withDocumentLock} from '../locks.js';
import {$walkDocumentBlocks} from '../section-walk.js';
import {HttpError} from '../types.js';
import {
  decideAction,
  type PolicyDecision,
  type PolicyTarget,
} from './policy.js';
import {assertDocumentTemplateManifest, type DocumentTemplateManifest} from './types.js';
import {parsePinnedTemplateManifest} from './manifest.js';

/**
 * The write side of the block lock. `document_blocks.locked` is the
 * latest-value cache; `document_block_lock_events` is the append-only audit.
 * Every change takes the document row lock first, then re-reads the block, and
 * writes the cache and the event in the same transaction.
 */

type DocumentRow = {
  template_id: string | null;
  template_version: string | null;
  created_by: string | null;
};

type TemplateRow = {
  manifest: unknown;
};

type RegistryRow = {
  block_id: string;
  position_key: string;
  section_key: string | null;
  readonly: boolean;
  locked: boolean;
};

type SectionRow = {
  section_key: string;
  lock_override_roles: unknown | null;
};

type LockEventRow = {
  id: string;
  document_id: string;
  block_id: string;
  action: string;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date | string;
};

export type BlockLockAction = 'unlock' | 'lock';

export type BlockLockEvent = {
  action: BlockLockAction;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type BlockLockResult = {
  blockId: string;
  locked: boolean;
  /** Absent when the requested state already held (a no-op). */
  event?: BlockLockEvent;
};

export type SetBlockLockInput = {
  documentId: string;
  blockId: string;
  locked: boolean;
  actor: Actor;
  claims: AccessClaims;
  /** Optional audit text recorded with a real state change. */
  reason?: string;
};

let activeHocuspocus: Hocuspocus | null = null;

/**
 * Bind the live collaboration server once at mount time. The service stays a
 * set of plain functions so tests can bind their own headless instance.
 */
export function setLockHocuspocus(instance: Hocuspocus): void {
  activeHocuspocus = instance;
}

function hocuspocus(): Hocuspocus {
  if (activeHocuspocus === null) {
    throw new Error('Lock service has not been bound to Hocuspocus');
  }
  return activeHocuspocus;
}

function toIsoString(value: Date | string): string {
  return new Date(value).toISOString();
}

function normalizedReason(reason: string | undefined): string | null {
  if (reason === undefined) {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

function denyWith(decision: PolicyDecision): HttpError {
  const reason = decision.reasons[0];
  return new HttpError(
    403,
    reason?.message ?? 'You are not allowed to change this block lock',
    reason?.code ?? 'AccessDenied',
    {reasons: decision.reasons},
  );
}

function toEvent(row: LockEventRow): BlockLockEvent {
  return {
    action: row.action as BlockLockAction,
    actorId: row.actor_id,
    actorName: row.actor_name,
    reason: row.reason,
    createdAt: toIsoString(row.created_at),
  };
}

async function loadDocument(documentId: string): Promise<DocumentRow> {
  const result = await pool.query<DocumentRow>(
    `SELECT template_id, template_version, created_by
       FROM documents
      WHERE id = $1`,
    [documentId],
  );
  const document = result.rows[0];
  if (document === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }
  return document;
}

async function loadManifest(
  templateId: string,
  templateVersion: string,
): Promise<DocumentTemplateManifest> {
  const result = await pool.query<TemplateRow>(
    `SELECT manifest
       FROM templates
      WHERE template_id = $1 AND version = $2`,
    [templateId, templateVersion],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(
      409,
      `Pinned template ${templateId}@${templateVersion} is no longer available`,
      'TemplateUnavailable',
    );
  }
  return assertDocumentTemplateManifest(parsePinnedTemplateManifest(row.manifest));
}

async function loadRegistryRow(
  documentId: string,
  blockId: string,
): Promise<RegistryRow> {
  const result = await pool.query<RegistryRow>(
    `SELECT block_id, position_key, section_key, readonly, locked
       FROM document_blocks
      WHERE document_id = $1 AND block_id = $2`,
    [documentId, blockId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(
      404,
      `Block not found: ${blockId}`,
      'BlockNotFound',
    );
  }
  return row;
}

async function loadSectionOverrides(
  documentId: string,
): Promise<Map<string, string[] | null>> {
  const result = await pool.query<SectionRow>(
    `SELECT section_key, lock_override_roles
       FROM document_sections
      WHERE document_id = $1
      ORDER BY ordinal ASC`,
    [documentId],
  );
  const overrides = new Map<string, string[] | null>();
  for (const row of result.rows) {
    overrides.set(
      row.section_key,
      Array.isArray(row.lock_override_roles)
        ? (row.lock_override_roles as string[])
        : null,
    );
  }
  return overrides;
}

/**
 * The live section is authoritative for membership. A tracked block that is
 * currently missing from the live tree falls back to its registry section so
 * an authorised reviewer can still unlock it before restoring it.
 */
async function liveSectionKey(
  documentId: string,
  blockId: string,
): Promise<string | null | undefined> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus(), documentId, ({editor}) =>
      editor.read('latest', () => {
        for (const {sectionKey, node} of $walkDocumentBlocks()) {
          if ($getBlockId(node) === blockId) {
            return sectionKey;
          }
        }
        return undefined;
      }),
    ),
  );
}

function overrideRolesFor(
  manifest: DocumentTemplateManifest,
  sectionKey: string | null,
  overrides: Map<string, string[] | null>,
): string[] | null {
  if (sectionKey === null) {
    return null;
  }
  if (overrides.has(sectionKey)) {
    return overrides.get(sectionKey) ?? null;
  }
  return (
    manifest.sections?.find((section) => section.key === sectionKey)
      ?.lockOverrideRoles ?? null
  );
}

async function withDocumentTransaction<T>(
  documentId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock order: documents -> document_blocks/lock events.
    await client.query(
      'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
      [documentId],
    );
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Unlock or re-lock one readonly block. Unlocking needs effective `write` on
 * the live section plus the owner/override rule; re-locking needs effective
 * `write` only. A request that matches the current state writes no event.
 */
export async function setBlockLock({
  documentId,
  blockId,
  locked,
  actor,
  claims,
  reason,
}: SetBlockLockInput): Promise<BlockLockResult> {
  const requested: unknown = locked;
  if (typeof requested !== 'boolean') {
    throw new HttpError(422, 'locked must be a boolean', 'InvalidLock');
  }

  const document = await loadDocument(documentId);
  const templateId = document.template_id;
  const templateVersion = document.template_version;
  if (templateId === null || templateVersion === null) {
    throw new HttpError(
      409,
      'Document is not template-controlled',
      'NotTemplateControlled',
    );
  }

  const manifest = await loadManifest(templateId, templateVersion);
  const registry = await loadRegistryRow(documentId, blockId);
  if (!registry.readonly) {
    throw new HttpError(409, 'Block is not readonly', 'NotReadonly');
  }

  const liveSection = await liveSectionKey(documentId, blockId);
  // `undefined` means the block is not in the live tree; `null` means it is
  // root-level (flat documents). Only the former borrows the registry hint.
  const sectionKey =
    liveSection === undefined ? registry.section_key : liveSection;
  const overrides = await loadSectionOverrides(documentId);
  const target: PolicyTarget = {
    kind: 'block',
    blockId,
    sectionKey,
    readonly: true,
    locked: registry.locked,
    lockOverrideRoles: overrideRolesFor(manifest, sectionKey, overrides),
  };

  if (locked) {
    // Re-locking closes a block, so it needs section edit but not the unlock
    // override. Evaluate against `locked: false` so the write decision is
    // about authority, not the current lock state.
    const decision = decideAction({
      claims,
      templateId,
      manifest,
      target: {...target, locked: false},
      action: 'write',
      actorId: actor.id,
      createdBy: document.created_by,
    });
    if (!decision.allow) {
      throw denyWith(decision);
    }
  } else {
    const decision = decideAction({
      claims,
      templateId,
      manifest,
      target,
      action: 'unlock',
      actorId: actor.id,
      createdBy: document.created_by,
    });
    if (!decision.allow) {
      throw denyWith(decision);
    }
  }

  const auditReason = normalizedReason(reason);
  return withDocumentTransaction(documentId, async (client) => {
    const current = await client.query<{locked: boolean}>(
      `SELECT locked
         FROM document_blocks
        WHERE document_id = $1 AND block_id = $2
        FOR UPDATE`,
      [documentId, blockId],
    );
    const row = current.rows[0];
    if (row === undefined) {
      throw new HttpError(404, `Block not found: ${blockId}`, 'BlockNotFound');
    }
    if (row.locked === locked) {
      return {blockId, locked};
    }

    await client.query(
      `UPDATE document_blocks
          SET locked = $3
        WHERE document_id = $1 AND block_id = $2`,
      [documentId, blockId, locked],
    );
    const inserted = await client.query<LockEventRow>(
      `INSERT INTO document_block_lock_events
         (id, document_id, block_id, action, actor_id, actor_name, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, document_id, block_id, action, actor_id, actor_name,
                 reason, created_at`,
      [
        randomUUID(),
        documentId,
        blockId,
        locked ? 'lock' : 'unlock',
        actor.id,
        actor.name,
        auditReason,
      ],
    );
    const event = inserted.rows[0];
    if (event === undefined) {
      throw new Error('Lock event insert returned no row');
    }
    return {blockId, locked, event: toEvent(event)};
  });
}
