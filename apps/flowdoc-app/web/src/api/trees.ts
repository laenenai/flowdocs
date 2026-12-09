/**
 * Tree authoring client for the Go BFF. Every request is same-origin and
 * cookie-carrying; the BFF mints the bearer token, so this module never sets
 * an Authorization header. Mutations are optimistic-concurrency controlled by
 * `If-Match: "tree-<n>"`, exactly like the server's authoring routes.
 */

import { ApiError, apiRequest, requireBody } from './client';
import type { LocalizedText } from './types';

export type TreeSummary = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  updatedAt: string;
};

export type TreeTemplate = {
  id: string;
  version: string;
  scope: 'bucket' | 'deployment';
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
  kind: 'tree';
};

export type TreeCapability = 'read' | 'comment' | 'edit' | 'review' | 'manage_tree';

export type TreeCapabilities = Record<TreeCapability, boolean>;

export type TreeAddOption = {
  sectionTypeKey: string;
  placementKey: string | null;
  label: LocalizedText;
};

export type TreeNodeActions = {
  addChild: boolean;
  rename: boolean;
  reorder: boolean;
  reparent: boolean;
  remove: boolean;
  removeReason: string | null;
};

/** The server-owned authoring policy for one visible node. */
export type TreeAuthoringHint = {
  presence: 'required' | 'optional';
  removal: 'subtree' | 'promote' | 'forbid';
  addChildren: {
    mode: 'any' | 'types' | 'none';
    sectionTypeKeys: string[];
  };
  minChildren: number;
  maxChildren: number | null;
  renamable: boolean;
  movable: { reorder: boolean; reparent: boolean };
  addOptions: TreeAddOption[];
  actions: TreeNodeActions;
};

export type TreeNode = {
  id: string;
  kind: 'section';
  parentId: string | null;
  position: number;
  label: string;
  contentDocumentId: string | null;
  placementKey?: string | null;
  sectionTypeKey: string | null;
  capabilities?: TreeCapabilities;
  /** Present only on the unbound tree-wide owner's projection. */
  authoring?: TreeAuthoringHint;
};

export type TreeSnapshot = {
  scope?: 'tree-wide' | 'section';
  documentId: string;
  treeVersion: number;
  rootId: string | null;
  nodes: TreeNode[];
};

export type AddTreeNodeInput = {
  parentId: string;
  sectionTypeKey: string;
  placementKey: string | null;
  position: number;
  label?: string;
};

export type AddTreeNodeResult = {
  treeVersion: number;
  node: TreeNode;
  nodes?: TreeNode[];
};

export type RenameTreeNodeResult = {
  treeVersion: number;
  node: TreeNode;
};

export type SectionTitleResult = {
  treeVersion: number;
  node: TreeNode;
};

export type MoveTreeNodeResult = {
  treeVersion: number;
  node?: TreeNode;
};

export type RemoveTreeNodeResult = {
  treeVersion: number;
  removedNodeIds: string[];
};

function ifMatch(treeVersion: number): HeadersInit {
  return { 'If-Match': `"tree-${treeVersion}"` };
}

/** The published tree templates visible to this token. */
export async function listTreeTemplates(): Promise<TreeTemplate[]> {
  const payload = await apiRequest<{ templates?: TreeTemplate[] }>('/api/templates');
  return requireBody(payload).templates ?? [];
}

/** Existing documents from the tree-only home surface. */
export async function listTrees(): Promise<TreeSummary[]> {
  const payload = await apiRequest<{
    documents?: Array<{
      id: string;
      bucket: string;
      key: string;
      title: string;
      updatedAt: string;
    }>;
  }>('/api/documents');
  const documents = requireBody(payload).documents ?? [];
  return documents.map((document) => ({
    id: document.id,
    bucket: document.bucket,
    key: document.key,
    title: document.title,
    updatedAt: document.updatedAt,
  }));
}

/**
 * Create a tree. The server contract takes the exact template pin as flat
 * `templateId`/`templateVersion` fields; omitting them would use the
 * deployment default, but the gallery always pins blank-tree explicitly so
 * "New document" is deterministic.
 */
type CreatedTreeDocument = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  updatedAt: string;
};

/**
 * The server's create response wraps the summary with the new tree's root and
 * placement map (`{document, treeVersion, rootId, template, placementMap}`),
 * so the gallery unwraps `document` rather than assuming a flat summary.
 */
export async function createTree(input: {
  title: string;
  templateId?: string;
  templateVersion?: string;
}): Promise<TreeSummary> {
  const created = await apiRequest<{ document: CreatedTreeDocument }>(
    '/api/documents',
    {
      method: 'POST',
      body: JSON.stringify({
        title: input.title,
        kind: 'tree',
        templateId: input.templateId ?? 'flowdoc/blank-tree',
        templateVersion: input.templateVersion ?? '1.0.0',
      }),
    },
  );
  const { document } = requireBody(created);
  return {
    id: document.id,
    bucket: document.bucket,
    key: document.key,
    title: document.title,
    updatedAt: document.updatedAt,
  };
}

/** The filtered tree snapshot; `304` is not used because no ETag is sent. */
export async function getTree(id: string): Promise<TreeSnapshot> {
  const snapshot = await apiRequest<TreeSnapshot>(
    `/api/documents/${encodeURIComponent(id)}/tree`,
  );
  return requireBody(snapshot);
}

export async function addTreeNode(
  id: string,
  input: AddTreeNodeInput,
  treeVersion: number,
): Promise<AddTreeNodeResult> {
  const result = await apiRequest<AddTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes`,
    {
      method: 'POST',
      headers: ifMatch(treeVersion),
      body: JSON.stringify({
        parentId: input.parentId,
        sectionTypeKey: input.sectionTypeKey,
        placementKey: input.placementKey,
        position: input.position,
        ...(input.label === undefined ? {} : { label: input.label }),
      }),
    },
  );
  return requireBody(result);
}

export async function renameTreeNode(
  id: string,
  nodeId: string,
  label: string,
  treeVersion: number,
): Promise<RenameTreeNodeResult> {
  const result = await apiRequest<RenameTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: 'PATCH',
      headers: ifMatch(treeVersion),
      body: JSON.stringify({ label }),
    },
  );
  return requireBody(result);
}

/**
 * Renames the bound section document's title. The path takes the content
 * document id, not the tree id, because the title lives on the section.
 */
export async function updateSectionTitle(
  contentDocumentId: string,
  label: string,
  treeVersion: number,
): Promise<SectionTitleResult> {
  const result = await apiRequest<SectionTitleResult>(
    `/api/documents/${encodeURIComponent(contentDocumentId)}/section-title`,
    {
      method: 'PATCH',
      headers: ifMatch(treeVersion),
      body: JSON.stringify({ label }),
    },
  );
  return requireBody(result);
}

export async function moveTreeNode(
  id: string,
  nodeId: string,
  parentId: string,
  position: number,
  treeVersion: number,
): Promise<MoveTreeNodeResult> {
  const result = await apiRequest<MoveTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/move`,
    {
      method: 'POST',
      headers: ifMatch(treeVersion),
      body: JSON.stringify({ nodeId, parentId, position }),
    },
  );
  return requireBody(result);
}

export async function removeTreeNode(
  id: string,
  nodeId: string,
  treeVersion: number,
): Promise<RemoveTreeNodeResult> {
  const result = await apiRequest<RemoveTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: 'DELETE',
      headers: ifMatch(treeVersion),
    },
  );
  return requireBody(result);
}

/** A caller-facing message for the tree mutations' known failure statuses. */
export function describeTreeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return 'The server could not be reached. Check your connection and try again.';
    }
    if (error.status === 401) {
      return 'Your session has expired. Sign in again, then retry.';
    }
    if (error.status === 403) {
      return 'You do not have permission to change this tree.';
    }
    if (error.status === 404) {
      return 'This tree no longer exists.';
    }
    if (error.status === 409) {
      return 'The tree changed in another tab or by another user. Reloading the latest structure…';
    }
    if (error.status === 422) {
      return error.message;
    }
    if (error.status === 428) {
      return 'The tree version is missing. Reloading the latest structure…';
    }
  }
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : 'Something went wrong. Please try again.';
}
