import type {Request} from 'express';

import type {AccessClaims, Capability} from '../auth-types.js';
import {assertClaimsAccess} from '../auth.js';
import {authenticateRequest} from '../auth-request.js';
import {getDocumentLocation} from '../db.js';
import {pool} from '../db-pool.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {loadExactTreeTemplate} from '../templates/tree-loader.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {HttpError, NoSuchKeyError} from '../types.js';
import {TREE_CONTENT_KEY_PREFIX} from '../bucket-listing.js';
import {toTreeClaims, type TreeClaims as SelectedTreeClaims} from './claims.js';
import {assertRequestTreeAuthorization} from './route-coverage.js';
import {loadTreeRoomEventHead, loadTreeRows} from './tree-db.js';
import {filterTree, resolveNodeCapabilities} from './visibility.js';
import {isTreeContentErased} from './activity-store.js';
import {
  TREE_CAPABILITIES,
  type TreeCapability,
  type TreeClaims,
  type TreeGrantBinding,
  type TreeNodeRow,
} from './types.js';

const ALL_CAPABILITIES = new Set<TreeCapability>(TREE_CAPABILITIES);

export class TreeForbidden extends HttpError {
  constructor() {
    // Deliberately generic: never disclose a node, ancestor, tree, grant, or
    // attachment reason to a caller that did not pass the current bond check.
    super(403, 'Tree access denied', 'TreeForbidden');
    this.name = 'TreeForbidden';
  }
}

export function documentCapabilityToTreeCapability(
  capability: Capability,
): TreeCapability {
  switch (capability) {
    case 'read': return 'read';
    case 'comment': return 'comment';
    case 'write': return 'edit';
    case 'review': return 'review';
    case 'owner': return 'manage_tree';
    default: throw new TreeForbidden();
  }
}

type TreeClassification = {
  treeId: string;
  bucket: string;
  key: string;
  nodeId: string | null;
  retained: boolean;
  pin: TreeTemplatePin | null;
};

type ClassificationRow = {
  tree_id: string;
  bucket: string;
  key: string;
  node_id: string | null;
  retained: boolean;
  template_id: string | null;
  template_version: string | null;
  template_manifest_hash: string | null;
};

/** Current attachment plus the permanent retained-content marker, if any. */
export async function classifyTreeContentDocument(
  documentId: string,
  location?: {key: string},
): Promise<TreeClassification | null> {
  try {
    const result = await pool.query<ClassificationRow>(
      `SELECT t.document_id AS tree_id, d.bucket, d.key, n.id AS node_id,
              (n.id IS NULL) AS retained,
              t.template_id, t.template_version, t.template_manifest_hash
         FROM document_tree_content c
         JOIN document_trees t ON t.document_id = c.tree_document_id
         JOIN documents d ON d.id = t.document_id
         LEFT JOIN document_nodes n
           ON n.document_id = c.tree_document_id
          AND n.content_document_id = c.content_document_id
        WHERE c.content_document_id = $1`,
      [documentId],
    );
    if (result.rows.length > 1) throw new TreeForbidden();
    const marked = result.rows[0];
    if (marked !== undefined) return classification(marked);
  } catch (error) {
    // A genuinely pre-registry schema has no permanent markers. Reserved names
    // still deny; only the explicit legacy-node lookup below may classify an
    // ordinary key. Other database errors never become a non-tree fallback.
    if ((error as {code?: string}).code !== '42P01') throw error;
    if (location?.key.startsWith(TREE_CONTENT_KEY_PREFIX)) throw new TreeForbidden();
  }

  // Pre-cutover trees have no permanent content registry. Their current node
  // still has to pass exactly the same verified tree-grant and ACL boundary.
  try {
    const legacy = await pool.query<ClassificationRow>(
      `SELECT t.document_id AS tree_id, d.bucket, d.key, n.id AS node_id,
              false AS retained,
              t.template_id, t.template_version, t.template_manifest_hash
         FROM document_nodes n
         JOIN document_trees t ON t.document_id = n.document_id
         JOIN documents d ON d.id = t.document_id
        WHERE n.content_document_id = $1`,
      [documentId],
    );
    if (legacy.rows.length > 1) throw new TreeForbidden();
    const row = legacy.rows[0];
    return row === undefined ? null : classification(row);
  } catch (error) {
    // Before tree tables exist there can be no current owning node. Reserved
    // content remains closed above; ordinary pre-tree documents stay usable.
    if ((error as {code?: string}).code === '42P01') return null;
    throw error;
  }
}

function classification(row: ClassificationRow): TreeClassification {
  const partial =
    row.template_id === null ||
    row.template_version === null ||
    row.template_manifest_hash === null;
  if (partial && !(row.template_id === null && row.template_version === null && row.template_manifest_hash === null)) {
    throw new TreeForbidden();
  }
  return {
    treeId: row.tree_id,
    bucket: row.bucket,
    key: row.key,
    nodeId: row.node_id,
    retained: row.retained,
    pin: partial ? null : {
      id: row.template_id!,
      version: row.template_version!,
      manifestHash: row.template_manifest_hash!,
    },
  };
}

function legacyCapabilities(input: {
  rows: TreeNodeRow[];
  nodeId: string;
  claims: TreeClaims;
}): Set<TreeCapability> | null {
  const byId = new Map(input.rows.map((row) => [row.id, row]));
  const target = byId.get(input.nodeId);
  if (target === undefined) return null;
  const chain: TreeNodeRow[] = [];
  const seen = new Set<string>();
  let current: TreeNodeRow | undefined = target;
  while (current !== undefined) {
    if (seen.has(current.id)) throw new TreeForbidden();
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentId === null ? undefined : byId.get(current.parentId);
    if (current === undefined && chain[0]?.parentId !== null) throw new TreeForbidden();
  }
  if (chain[0]?.parentId !== null) throw new TreeForbidden();

  let parentCapabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  let capabilities: Set<TreeCapability> = new Set();
  for (const row of chain) {
    capabilities = resolveNodeCapabilities({
      claims: input.claims,
      nodeId: row.id,
      nodeAcl: row.acl,
      parentCapabilities,
    });
    parentCapabilities = capabilities;
  }
  return capabilities;
}

async function authorizeAttachedContent(input: {
  claims: AccessClaims;
  documentId: string;
  location: {id: string; bucket: string; key: string};
  capability: Capability;
  binding?: TreeGrantBinding;
  current: TreeClassification;
}): Promise<{
  treeId: string;
  treeClaims: TreeClaims;
  capabilities: ReadonlySet<TreeCapability>;
  eventSeq: number;
}> {
  const current = input.current;
  if (current.retained || current.nodeId === null) throw new TreeForbidden();
  if (
    (input.binding?.nodeId !== undefined && input.binding.nodeId !== current.nodeId) ||
    (input.binding?.documentId !== undefined && input.binding.documentId !== input.documentId)
  ) {
    throw new TreeForbidden();
  }
  const rows = await loadTreeRows(current.treeId);
  const target = rows.find(
    (row) => row.id === current.nodeId && row.contentDocumentId === input.documentId,
  );
  if (
    target === undefined ||
    target.content?.kind === 'host' ||
    (current.pin !== null && (
      target.content?.kind !== 'document' ||
      target.sectionTypeKey === null ||
      target.sectionTypeKey === undefined
    ))
  ) {
    throw new TreeForbidden();
  }

  const selected = toTreeClaims(input.claims, {
    treeId: current.treeId,
    bucket: current.bucket,
    key: current.key,
    nodeId: current.nodeId,
    documentId: input.documentId,
  });
  if (selected === null) throw new TreeForbidden();

  let capabilities: ReadonlySet<TreeCapability>;
  if (current.pin === null) {
    const resolved = legacyCapabilities({rows, nodeId: current.nodeId, claims: selected});
    if (resolved === null) throw new TreeForbidden();
    capabilities = resolved;
  } else {
    const {manifest} = await loadExactTreeTemplate({
      pin: current.pin,
      bucket: current.bucket,
      selection: 'existing-pin',
    });
    const selectedRows = rows.map((row) => {
      if (row.sectionTypeKey === null || row.sectionTypeKey === undefined) {
        throw new TreeForbidden();
      }
      return {
        ...row,
        acl: selectExactNodeAcl(manifest, {
          sectionTypeKey: row.sectionTypeKey,
          placementKey: row.placementKey ?? null,
        }),
      };
    });
    // Reuse the production scoped projection so ancestor predicates, exact
    // grants, and the one-bound-target rule cannot drift between tree reads
    // and direct content authorization.
    const snapshot = filterTree({
      documentId: current.treeId,
      treeVersion: 0,
      rows: selectedRows,
      claims: selected as SelectedTreeClaims,
      capabilityMode: 'template-exact',
    });
    const visible = snapshot.nodes.find((row) => row.id === current.nodeId);
    if (visible?.capabilities === undefined) throw new TreeForbidden();
    capabilities = new Set(
      TREE_CAPABILITIES.filter((capability) => visible.capabilities![capability]),
    );
  }

  const required = documentCapabilityToTreeCapability(input.capability);
  if (!capabilities.has(required)) throw new TreeForbidden();
  return {
    treeId: current.treeId,
    treeClaims: selected,
    capabilities,
    eventSeq: await loadTreeRoomEventHead([current.treeId]),
  };
}

/**
 * Authorizes a current document address against independently verified tree
 * claims. `null` means an ordinary non-tree document; every tree failure is a
 * denial, never a fallback to document/container role authority.
 */
export async function authorizeCurrentTreeContent(input: {
  claims: AccessClaims;
  documentId: string;
  location: {id: string; bucket: string; key: string};
  capability: Capability;
  binding?: TreeGrantBinding;
}): Promise<null | {
  treeId: string;
  treeClaims: TreeClaims;
  capabilities: ReadonlySet<TreeCapability>;
  eventSeq: number;
}> {
  if (await isTreeContentErased(input.documentId).catch((error: unknown) => {
    if ((error as {code?: string}).code === '42P01') return false;
    throw error;
  })) throw new TreeForbidden();
  const current = await classifyTreeContentDocument(input.documentId, input.location);
  if (current === null) return null;
  return authorizeAttachedContent({...input, current});
}

/**
 * Additional tree action check for helpers whose schema-1/2 named-role policy
 * deliberately starts at document read. The existing document policy still
 * decides the ordinary-document action; tree content must independently pass
 * the requested capability before that policy is evaluated.
 */
export async function requireTreeContentCapability(
  req: Request,
  claims: AccessClaims,
  documentId: string,
  capability: Capability,
): Promise<void> {
  if ((req as {route?: unknown}).route !== undefined) {
    assertRequestTreeAuthorization(req, documentId, capability);
  }
  const location = await getDocumentLocation(documentId);
  if (location === null) throw new NoSuchKeyError();
  assertClaimsAccess(claims, location, 'read');
  await authorizeCurrentTreeContent({claims, documentId, location, capability});
}

/** The sole REST content-authorization path used by requireDocumentAccess. */
export async function requireTreeContentAccess(
  req: Request,
  documentId: string,
  capability: Capability,
): Promise<AccessClaims> {
  if ((req as {route?: unknown}).route !== undefined) {
    assertRequestTreeAuthorization(req, documentId, capability);
  }
  try {
    const claims = await authenticateRequest(req);
    const location = await getDocumentLocation(documentId);
    if (location === null) throw new NoSuchKeyError();
    assertClaimsAccess(claims, location, capability);
    await authorizeCurrentTreeContent({claims, documentId, location, capability});
    return claims;
  } catch (error) {
    throw error;
  }
}

/**
 * Metadata-only tree access: verifies the token scope against the addressed
 * document and resolves the owning tree, but never resolves tree grants. A
 * content-document id resolves through `document_tree_content` to its tree.
 */
export async function requireTreeMetadataAccess(
  req: Request,
  documentId: string,
): Promise<{
  claims: AccessClaims;
  treeId: string;
  bucket: string;
  key: string;
}> {
  const claims = await authenticateRequest(req);
  const location = await getDocumentLocation(documentId);
  if (location === null) throw new NoSuchKeyError();
  assertClaimsAccess(claims, location, 'read');

  const direct = await pool.query<{tree_id: string; bucket: string; key: string}>(
    `SELECT t.document_id AS tree_id, d.bucket, d.key
       FROM document_trees t
       JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1`,
    [documentId],
  );
  const row = direct.rows[0] ?? (await pool.query<{
    tree_id: string;
    bucket: string;
    key: string;
  }>(
    `SELECT t.document_id AS tree_id, d.bucket, d.key
       FROM document_tree_content c
       JOIN document_trees t ON t.document_id = c.tree_document_id
       JOIN documents d ON d.id = t.document_id
      WHERE c.content_document_id = $1`,
    [documentId],
  )).rows[0];
  if (row === undefined) throw new NoSuchKeyError();
  return {
    claims,
    treeId: row.tree_id,
    bucket: row.bucket,
    key: row.key,
  };
}
