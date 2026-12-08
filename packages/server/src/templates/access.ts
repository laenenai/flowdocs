import type {Hocuspocus} from '@hocuspocus/server';
import type {Request} from 'express';

import {requireDocumentAccess, type AccessClaims} from '../auth.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {requireTreeContentCapability} from '../tree/content-access.js';
import {
  decideAction,
  type PolicyDecision,
  type PolicyTarget,
} from './policy.js';
import {projectDocument} from './projection.js';
import {assertDocumentTemplateManifest, type DocumentTemplateManifest} from './types.js';
import {parsePinnedTemplateManifest} from './manifest.js';

/**
 * Section-aware content authorization.
 *
 * Every content route resolves read access first, then asks the single policy
 * authority whether the actor may perform the capability on the block's live
 * section. The live tree is authoritative for membership; a deleted tracked
 * block falls back to its registry section so restore can still be authorized.
 * Body-supplied roles or section keys are never consulted.
 */

export type BlockCapability = 'write' | 'comment' | 'review';

export type BlockAccess = {
  claims: AccessClaims;
  documentId: string;
  blockId: string;
  sectionKey: string | null;
  readonly: boolean;
  locked: boolean;
};

type DocumentRow = {
  template_id: string | null;
  template_version: string | null;
  created_by: string | null;
};

type RegistryRow = {
  block_id: string;
  section_key: string | null;
  readonly: boolean;
  locked: boolean;
};

type TemplateRow = {
  manifest: unknown;
};

type ThreadRow = {
  block_id: string | null;
};

type AssetRow = {
  id: string;
  sha256: string;
};

type ResolvedBlock = {
  blockId: string;
  sectionKey: string | null;
  readonly: boolean;
  locked: boolean;
  templateId: string | null;
  manifest: DocumentTemplateManifest | null;
  createdBy: string | null;
  target: PolicyTarget;
};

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
): Promise<RegistryRow | null> {
  const result = await pool.query<RegistryRow>(
    `SELECT block_id, section_key, readonly, locked
       FROM document_blocks
      WHERE document_id = $1 AND block_id = $2`,
    [documentId, blockId],
  );
  return result.rows[0] ?? null;
}

async function loadLiveSection(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
): Promise<string | null | undefined> {
  const assets = await pool.query<AssetRow>(
    `SELECT id, sha256
       FROM document_assets
      WHERE document_id = $1
      ORDER BY id ASC`,
    [documentId],
  );
  const hashes = new Map(assets.rows.map((asset) => [asset.id, asset.sha256]));
  const projected = await projectDocument(hocuspocus, documentId, hashes);

  if (!projected.blocks.some((block) => block.blockId === blockId)) {
    return undefined;
  }
  if (projected.sections === null) {
    return null;
  }
  for (const section of projected.sections) {
    if (section.blocks.some((block) => block.blockId === blockId)) {
      return section.key;
    }
  }
  // A live block always sits in a section in a sectioned document; this is the
  // defensive root-level fallback if the tree is mid-normalization.
  return null;
}

async function resolveBlock(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
): Promise<ResolvedBlock> {
  const document = await loadDocument(documentId);
  const templateId = document.template_id;
  const templateVersion = document.template_version;
  const manifest =
    templateId === null || templateVersion === null
      ? null
      : await loadManifest(templateId, templateVersion);

  const registry = await loadRegistryRow(documentId, blockId);
  const liveSection = await loadLiveSection(
    hocuspocus,
    documentId,
    blockId,
  );

  if (liveSection === undefined && registry === null) {
    throw new HttpError(
      404,
      `Block not found: ${blockId}`,
      'BlockNotFound',
    );
  }

  // A tracked block that is currently deleted keeps its registry section so an
  // authorised actor can restore it. An untracked live block never has registry
  // flags: it is an optional author-added block.
  const sectionKey =
    liveSection === undefined ? (registry?.section_key ?? null) : liveSection;
  const readonly = registry?.readonly ?? false;
  const locked = registry?.locked ?? false;

  return {
    blockId,
    sectionKey,
    readonly,
    locked,
    templateId,
    manifest,
    createdBy: document.created_by,
    target: {
      kind: 'block',
      blockId,
      sectionKey,
      readonly,
      locked,
    },
  };
}

function denial(decision: PolicyDecision): HttpError {
  const reason = decision.reasons[0];
  const locked = reason?.code === 'BlockLocked';
  return new HttpError(
    locked ? 409 : 403,
    reason?.message ?? 'You are not allowed to perform this action',
    reason?.code ?? 'AccessDenied',
    {reasons: decision.reasons},
  );
}

function evaluateBlock(
  claims: AccessClaims,
  resolved: ResolvedBlock,
  capability: BlockCapability,
  createdBy: string | null,
): PolicyDecision {
  return decideAction({
    claims,
    templateId: resolved.templateId,
    manifest: resolved.manifest,
    target: resolved.target,
    action: capability,
    actorId: claims.actor.id,
    createdBy,
  });
}

export async function requireBlockAccess(
  req: Request,
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
  capability: BlockCapability,
): Promise<BlockAccess> {
  const claims = await requireDocumentAccess(req, documentId, 'read');
  await requireTreeContentCapability(req, claims, documentId, capability);
  const resolved = await resolveBlock(hocuspocus, documentId, blockId);
  const decision = evaluateBlock(
    claims,
    resolved,
    capability,
    resolved.createdBy,
  );
  if (!decision.allow) {
    throw denial(decision);
  }
  return {
    claims,
    documentId,
    blockId: resolved.blockId,
    sectionKey: resolved.sectionKey,
    readonly: resolved.readonly,
    locked: resolved.locked,
  };
}

async function loadThread(
  documentId: string,
  threadId: string,
): Promise<ThreadRow> {
  const result = await pool.query<ThreadRow>(
    `SELECT block_id
       FROM comment_threads
      WHERE document_id = $1 AND id = $2`,
    [documentId, threadId],
  );
  const thread = result.rows[0];
  if (thread === undefined) {
    throw new HttpError(
      404,
      'Comment thread not found',
      'ThreadNotFound',
    );
  }
  return thread;
}

/**
 * Blocking comments are a review assertion, not an approval, so the document
 * author is never blocked by the self-approval rule here. Approval authority
 * still comes from the same policy resolver.
 */
function evaluateThread(
  claims: AccessClaims,
  thread: ThreadRow,
  resolved: ResolvedBlock | null,
  capability: BlockCapability,
): PolicyDecision {
  if (resolved === null) {
    return decideAction({
      claims,
      templateId: null,
      manifest: null,
      target: {kind: 'document'},
      action: capability,
      actorId: claims.actor.id,
      createdBy: null,
    });
  }
  return evaluateBlock(claims, resolved, capability, null);
}

function isBlockNotFound(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 404 &&
    error.code === 'BlockNotFound'
  );
}

function documentThreadAccess(
  claims: AccessClaims,
  documentId: string,
): BlockAccess {
  return {
    claims,
    documentId,
    blockId: '',
    sectionKey: null,
    readonly: false,
    locked: false,
  };
}

async function resolveThreadAccess(
  claims: AccessClaims,
  hocuspocus: Hocuspocus,
  documentId: string,
  threadId: string,
  capability: BlockCapability,
): Promise<{access: BlockAccess; decision: PolicyDecision}> {
  const thread = await loadThread(documentId, threadId);
  if (thread.block_id === null) {
    return {
      decision: evaluateThread(claims, thread, null, capability),
      access: documentThreadAccess(claims, documentId),
    };
  }

  let resolved: ResolvedBlock | null;
  try {
    resolved = await resolveBlock(hocuspocus, documentId, thread.block_id);
  } catch (error) {
    // An orphaned thread (its block was deleted and is neither live nor
    // tracked) must stay manageable. Fall back to base document capabilities
    // so a reviewer can still clear an open blocker; a commenter still cannot
    // mark or clear one.
    if (!isBlockNotFound(error)) {
      throw error;
    }
    return {
      decision: evaluateThread(claims, thread, null, capability),
      access: documentThreadAccess(claims, documentId),
    };
  }
  const decision = evaluateThread(claims, thread, resolved, capability);
  return {
    decision,
    access: {
      claims,
      documentId,
      blockId: resolved.blockId,
      sectionKey: resolved.sectionKey,
      readonly: resolved.readonly,
      locked: resolved.locked,
    },
  };
}

export async function requireThreadAccess(
  req: Request,
  hocuspocus: Hocuspocus,
  documentId: string,
  threadId: string,
  capability: BlockCapability,
): Promise<BlockAccess> {
  const claims = await requireDocumentAccess(req, documentId, 'read');
  await requireTreeContentCapability(req, claims, documentId, capability);
  const {access, decision} = await resolveThreadAccess(
    claims,
    hocuspocus,
    documentId,
    threadId,
    capability,
  );
  if (!decision.allow) {
    throw denial(decision);
  }
  return access;
}

/**
 * Non-throwing secondary check for an already-authorized thread. The resolve
 * and delete routes need `comment` to act and a separate `review` decision to
 * clear or remove an open blocker.
 */
export async function threadAllows(
  claims: AccessClaims,
  hocuspocus: Hocuspocus,
  documentId: string,
  threadId: string,
  capability: BlockCapability,
): Promise<boolean> {
  let thread: ThreadRow;
  try {
    thread = await loadThread(documentId, threadId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      return false;
    }
    throw error;
  }
  let resolved: ResolvedBlock | null = null;
  if (thread.block_id !== null) {
    try {
      resolved = await resolveBlock(hocuspocus, documentId, thread.block_id);
    } catch (error) {
      // An orphaned thread falls back to base document capabilities so a
      // reviewer can clear its open blocker; a commenter still cannot.
      if (!isBlockNotFound(error)) {
        throw error;
      }
    }
  }
  return evaluateThread(claims, thread, resolved, capability).allow;
}
