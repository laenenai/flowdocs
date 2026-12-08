import type {Request} from 'express';

import {assertClaimsAccess} from '../auth.js';
import {authenticateRequest} from '../auth-request.js';
import type {AccessClaims} from '../auth-types.js';
import {getDocumentLocation} from '../db.js';
import {pool} from '../db-pool.js';
import {TREE_CONTENT_KEY_PREFIX} from '../bucket-listing.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {loadExactTreeTemplate} from '../templates/tree-loader.js';
import {HttpError} from '../types.js';
import {isReservedTreeOwner, toTreeClaims} from './claims.js';
import {
  authorizeCurrentTreeContent,
  classifyTreeContentDocument,
  TreeForbidden,
} from './content-access.js';
import {loadTreeRows} from './tree-db.js';
import {filterTree} from './visibility.js';

export class TreeNamespaceReserved extends HttpError {
  constructor() {
    super(409, 'The .flowdoc-tree namespace is reserved', 'TreeNamespaceReserved');
    this.name = 'TreeNamespaceReserved';
  }
}

export function assertTreeDestinationNamespaceAllowed(key: string): void {
  if (key.startsWith(TREE_CONTENT_KEY_PREFIX)) throw new TreeNamespaceReserved();
}

type TreeRow = {
  bucket: string;
  key: string;
  template_id: string | null;
  template_version: string | null;
  template_manifest_hash: string | null;
  migration_state: string | null;
};

async function treeState(documentId: string): Promise<(TreeRow & {pin: TreeTemplatePin | null}) | null> {
  const result = await pool.query<TreeRow>(
    `SELECT d.bucket, d.key, t.template_id, t.template_version,
            t.template_manifest_hash, t.migration_state
       FROM document_trees t
       JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  const anyPin = row.template_id !== null || row.template_version !== null || row.template_manifest_hash !== null;
  const fullPin = row.template_id !== null && row.template_version !== null && row.template_manifest_hash !== null;
  if (anyPin && !fullPin) throw new TreeForbidden();
  return {
    ...row,
    pin: fullPin ? {
      id: row.template_id!, version: row.template_version!,
      manifestHash: row.template_manifest_hash!,
    } : null,
  };
}

async function assertTreeWideOwner(documentId: string, claims: AccessClaims): Promise<void> {
  const state = await treeState(documentId);
  if (
    state === null ||
    (state.migration_state !== null && state.migration_state !== 'complete')
  ) {
    throw new TreeForbidden();
  }
  const selected = toTreeClaims(claims, {
    treeId: documentId, bucket: state.bucket, key: state.key,
  });
  // This explicit reserved-owner check is intentionally independent of the
  // document owner role and of every container ACL fallback.
  if (selected === null || !isReservedTreeOwner(selected)) throw new TreeForbidden();

  const rows = await loadTreeRows(documentId);
  const root = rows.find((row) => row.parentId === null);
  if (root === undefined) throw new TreeForbidden();
  if (state.pin !== null) {
    await loadExactTreeTemplate({pin: state.pin, bucket: state.bucket, selection: 'existing-pin'});
    const snapshot = filterTree({
      documentId, treeVersion: 0, rows, claims: selected,
      capabilityMode: 'template-exact',
    });
    const projected = snapshot.nodes.find((node) => node.id === root.id);
    if (projected?.capabilities?.manage_tree !== true) throw new TreeForbidden();
  }
}

async function verifiedMoveClaims(req: Request): Promise<AccessClaims> {
  try {
    return await authenticateRequest(req);
  } catch {
    throw new TreeForbidden();
  }
}

/**
 * Central classifier for every generic relocation alias. It runs before row
 * copies, revisions/history, room teardown, or any other move side effect.
 */
export async function assertGenericDocumentMoveAllowed(input: {
  req: Request;
  sourceDocumentId: string;
  destinationBucket: string;
  destinationKey: string;
}): Promise<void> {
  const location = await getDocumentLocation(input.sourceDocumentId);
  if (location === null) throw new TreeForbidden();
  const content = await classifyTreeContentDocument(input.sourceDocumentId, location);
  let containerId: string | null = content?.treeId ?? null;
  if (content === null) {
    try {
      const container = await pool.query<{document_id: string}>(
        'SELECT document_id FROM document_trees WHERE document_id = $1',
        [input.sourceDocumentId],
      );
      containerId = container.rows.length === 0 ? null : input.sourceDocumentId;
      if (container.rows.length > 1) throw new TreeForbidden();
    } catch (error) {
      if ((error as {code?: string}).code !== '42P01') throw error;
      if (location.key.startsWith(TREE_CONTENT_KEY_PREFIX)) throw new TreeForbidden();
    }
    if (containerId === null) {
      assertTreeDestinationNamespaceAllowed(input.destinationKey);
      return;
    }
  }

  const claims = await verifiedMoveClaims(input.req);
  // The token must own the source document as before, but that authority never
  // substitutes for the independent tree-wide owner/manage check below.
  assertClaimsAccess(claims, location, 'owner');
  assertTreeDestinationNamespaceAllowed(input.destinationKey);

  if (content !== null) {
    if (content.retained) {
      await assertTreeWideOwner(content.treeId, claims);
    } else {
      await authorizeCurrentTreeContent({
        claims,
        documentId: input.sourceDocumentId,
        location,
        capability: 'owner',
        binding: {nodeId: content.nodeId ?? undefined, documentId: input.sourceDocumentId},
      });
    }
    throw new HttpError(
      409,
      'Tree content cannot be relocated by the generic document API',
      'TreeContentMoveNotSupported',
    );
  }

  await assertTreeWideOwner(input.sourceDocumentId, claims);
  throw new HttpError(
    409,
    'Tree containers cannot be relocated by the generic document API',
    'TreeContainerMoveNotSupported',
  );
}
