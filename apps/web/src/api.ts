/**
 * Typed client for the sandbox HTTP API. See docs/API.md.
 *
 * Set VITE_API_URL to a server origin (for example http://localhost:3000) to
 * call the API directly. When it is unset, requests use the relative `/api`
 * paths handled by the Vite dev proxy.
 */

import type {AssetSummary, AssetVariantName} from 'flowdoc';
import {
  FLOWDOC_FALLBACK_FILENAME,
  parseFlowdocFilename,
  type FlowdocProfile,
} from './flowdoc';
import {
  templateCreateBody,
  type RequirementsProjection,
  type TemplateCreateInput,
  type TemplateDetail,
  type TemplateSummary,
} from './templates';

export type {FlowdocProfile};
export type {RequirementsProjection, TemplateDetail, TemplateSummary};

export type DocumentSummary = {
  id: string;
  bucket: string;
  key: string;
  address: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type TreeCapability = 'read' | 'comment' | 'edit' | 'review' | 'manage_tree';
export type TreeCapabilities = Record<TreeCapability, boolean>;
export type TreeLocalizedText = string | Record<string, string>;
export type TreeTemplateRef = {id: string; version: string};
export type TreeTemplatePin = TreeTemplateRef & {manifestHash: string};
export type TreeContentBond =
  | {kind: 'document'; template: TreeTemplatePin | null}
  | {
      kind: 'host';
      hostType: string;
      hostConfig: Record<string, unknown>;
      hostRoleExpectations?: {read?: string[]; edit?: string[]};
    };
export type TreeRemoveReason =
  | 'root' | 'required' | 'policy-forbidden' | 'required-descendant'
  | 'forbidden-descendant' | 'child-count' | 'invalid-promotion' | 'not-owner';
export type TreeNodeActions = {
  addChild: boolean;
  rename: boolean;
  reorder: boolean;
  reparent: boolean;
  remove: boolean;
  removeReason: TreeRemoveReason | null;
};
export type TreeAddOption = {
  sectionTypeKey: string;
  placementKey: string | null;
  label: TreeLocalizedText;
};
export type TreeAuthoringHint = {
  presence: 'required' | 'optional';
  removal: 'subtree' | 'promote' | 'forbid';
  minChildren: number;
  maxChildren: number | null;
  renamable: boolean;
  movable: {reorder: boolean; reparent: boolean};
  addChildren: {mode: 'any' | 'types' | 'none'; sectionTypeKeys: string[]};
  addOptions: TreeAddOption[];
  actions: TreeNodeActions;
};

export type DocumentTreeNode = {
  id: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string;
};

/** Legacy tree page contract retained for pre-template consumers. */
export type DocumentTreeSnapshot = {
  documentId: string;
  treeVersion: number;
  rootId: string | null;
  nodes: DocumentTreeNode[];
};

/** Current owner/recipient projection, including scoped and nullable host rows. */
export type ProjectedTreeNode = Omit<
  DocumentTreeNode,
  'parentId' | 'position' | 'contentDocumentId'
> & {
  /** Scoped recipient rows deliberately omit structural coordinates. */
  parentId?: string | null;
  position?: number;
  contentDocumentId: string | null;
  content?: TreeContentBond;
  placementKey?: string | null;
  sectionTypeKey?: string;
  capabilities?: TreeCapabilities;
  /** Returned only to the unbound tree-wide owner. */
  authoring?: TreeAuthoringHint;
};
export type ProjectedDocumentTreeSnapshot = {
  documentId?: string;
  scope?: 'tree-wide' | 'section';
  target?: {treeId: string; nodeId?: string; documentId?: string};
  treeVersion?: number;
  rootId: string | null;
  nodes: ProjectedTreeNode[];
};

export type BucketSummary = {
  name: string;
  displayName?: string;
  createdAt: string;
  createdBy?: string;
};

export type BucketDocumentList = {
  bucket: string;
  prefix: string;
  delimiter: '' | '/';
  maxKeys: number;
  sort: 'key' | 'updated';
  isTruncated: boolean;
  documents: DocumentSummary[];
  commonPrefixes: string[];
  nextContinuationToken?: string;
};

export type ListBucketDocumentsOptions = {
  prefix?: string;
  delimiter?: '/';
  maxKeys?: number;
  continuationToken?: string;
  sort?: 'key' | 'updated';
};

export type BlockSummary = {
  id: string;
  index: number;
  type: string;
  text: string;
};

export type Actor = {
  id?: string;
  name: string;
  color?: string;
};

export type HistoryVersionSummary = {
  id: number;
  documentId: string;
  actor: Actor;
  actors: Actor[];
  summary: string;
  createdAt: string;
};

export type HistoryVersionDetail = HistoryVersionSummary & {
  markdown: string;
};

export type AuthMode = 'dev' | 'jwt';

export type AuthConfig = { mode: AuthMode };

export type DocumentRole = 'viewer' | 'commenter' | 'editor' | 'owner';

export type DevTokenResponse = { token: string };

export type TreeGrant = {
  treeId: string;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  nodeId?: string;
  documentId?: string;
};

export type HealthResponse = { ok: true };

export type MarkdownResponse = { markdown: string };

export type BlockMarkdownResponse = { blockId: string; markdown: string };

export type UpdateBlockMarkdownResponse = { blockId: string };

export type CreateBlocksResponse = { inserted: number; blockIds: string[] };

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

const configuredApiUrl = import.meta.env.VITE_API_URL?.trim();
const apiBase = configuredApiUrl ? configuredApiUrl.replace(/\/+$/, '') : '';

let apiAccessToken: string | null = null;

/**
 * Sets the bearer token used by every subsequent API request in this tab.
 * Document pages set a document-scoped dev/production token while mounted.
 */
export function setApiAccessToken(token: string | null): void {
  apiAccessToken = token;
}

/**
 * The token the tab currently authenticates with. Callers that cannot use
 * `request()` — the SSE stream — still need the same bearer token.
 */
export function getApiAccessToken(): string | null {
  return apiAccessToken;
}

/**
 * Maps an `/api/...` path onto the configured API origin. Exported for the
 * non-JSON callers (the SSE stream) that build their own fetch.
 */
export function apiUrl(path: string): string {
  if (!apiBase) {
    return path;
  }

  // Accept either an origin (http://localhost:3000) or an origin + /api.
  if (apiBase.endsWith('/api') && path.startsWith('/api/')) {
    return `${apiBase}${path.slice('/api'.length)}`;
  }

  return `${apiBase}${path}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (apiAccessToken !== null && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), { ...init, headers });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!response.ok) {
    const message =
      body !== null &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `Request failed with status ${response.status}`;

    throw new ApiError(response.status, message, body);
  }

  return body as T;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Something went wrong.';
}

async function apiErrorFromResponse(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '');
  let body: unknown;
  let message = '';

  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      body = parsed;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        typeof (parsed as {error?: unknown}).error === 'string'
      ) {
        message = (parsed as {error: string}).error;
      }
    } catch {
      body = text;
      message = text;
    }
  }

  return new ApiError(
    response.status,
    message || `Request failed with status ${response.status}`,
    body,
  );
}

// Health

export function getHealth(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health');
}

// Auth (dev sandbox)

export function getAuthConfig(): Promise<AuthConfig> {
  return request<AuthConfig>('/api/auth/config');
}

export function createDevToken(
  documentId: string,
  role: DocumentRole = 'owner',
  name?: string,
  options: {treeGrants?: TreeGrant[]} = {},
): Promise<DevTokenResponse> {
  return request<DevTokenResponse>('/api/dev/token', {
    method: 'POST',
    body: JSON.stringify({
      documentId,
      role,
      name,
      ...(options.treeGrants === undefined ? {} : {treeGrants: options.treeGrants}),
    }),
  });
}

/** Dev-only tree projection token: no document narrowing, exact grants only. */
export function createScopedDevToken(
  bucket: string,
  prefix: string,
  role: DocumentRole,
  name: string,
  treeGrants: TreeGrant[],
): Promise<DevTokenResponse> {
  return request<DevTokenResponse>('/api/dev/token', {
    method: 'POST',
    body: JSON.stringify({bucket, prefix, role, name, treeGrants}),
  });
}

// Buckets and documents

export async function listBuckets(): Promise<BucketSummary[]> {
  const result = await request<{ buckets: BucketSummary[] }>('/api/buckets');
  return result.buckets;
}

export function listBucketDocuments(
  bucket: string,
  options: ListBucketDocumentsOptions = {},
): Promise<BucketDocumentList> {
  const parameters = new URLSearchParams();
  if (options.prefix !== undefined && options.prefix !== '') {
    parameters.set('prefix', options.prefix);
  }
  if (options.delimiter !== undefined) {
    parameters.set('delimiter', options.delimiter);
  }
  if (options.maxKeys !== undefined) {
    parameters.set('max-keys', String(options.maxKeys));
  }
  if (options.continuationToken !== undefined) {
    parameters.set('continuation-token', options.continuationToken);
  }
  if (options.sort !== undefined) {
    parameters.set('sort', options.sort);
  }
  const query = parameters.size > 0 ? `?${parameters.toString()}` : '';
  return request<BucketDocumentList>(
    `/api/buckets/${encodeURIComponent(bucket)}/documents${query}`,
  );
}

export function createDocument(
  bucket: string,
  title?: string,
  key?: string,
): Promise<DocumentSummary> {
  return request<DocumentSummary>(
    `/api/buckets/${encodeURIComponent(bucket)}/documents`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...(title === undefined ? {} : { title }),
        ...(key === undefined ? {} : { key }),
      }),
    },
  );
}

// Templates

export async function listTemplates(
  bucket?: string,
): Promise<TemplateSummary[]> {
  const query =
    bucket === undefined || bucket === ''
      ? ''
      : `?bucket=${encodeURIComponent(bucket)}`;
  const result = await request<{templates: TemplateSummary[]}>(
    `/api/templates${query}`,
  );
  return result.templates;
}

export function getTemplate(
  id: string,
  version: string,
): Promise<TemplateDetail> {
  return request<TemplateDetail>(
    `/api/templates/${encodeURIComponent(id)}/versions/${encodeURIComponent(
      version,
    )}`,
  );
}

/**
 * Creates a document in the selected bucket from a pinned template version.
 * The canonical route embeds the bucket; the body carries the template fields.
 */
export function createDocumentFromTemplate(
  input: TemplateCreateInput,
): Promise<DocumentSummary> {
  return request<DocumentSummary>(
    `/api/buckets/${encodeURIComponent(input.bucket)}/documents`,
    {
      method: 'POST',
      body: JSON.stringify(templateCreateBody(input)),
    },
  );
}

// Requirements and review lifecycle

export type SignoffDecision = 'approved' | 'changes_requested';

export type ReviewSignoff = {
  id: string;
  documentId: string;
  blockId: string;
  stage: string;
  decision: SignoffDecision;
  reviewerId: string;
  reviewerName: string;
  contentDigest: string;
  templateVersion: string;
  reason: string | null;
  createdAt: string;
};

export type ReviewStatusEvent = {
  id: string;
  documentId: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
  createdAt: string;
};

export type CommentBlockingThread = {
  id: string;
  blocking: boolean;
  resolved: boolean;
};

export type CommentBlockingResponse = {thread: CommentBlockingThread};

/** The checklist and the actions the current actor may take on it. */
export function getRequirements(id: string): Promise<RequirementsProjection> {
  return request<RequirementsProjection>(
    `/api/documents/${encodeURIComponent(id)}/requirements`,
  );
}

function reasonField(reason: string | undefined): {reason?: string} {
  const trimmed = reason?.trim() ?? '';
  return trimmed === '' ? {} : {reason: trimmed};
}

/**
 * Records a reviewer decision for one block. `expectedDigest` is the block
 * digest the reviewer saw; a mismatch is the server's stale-content 409.
 */
export function approveBlock(
  id: string,
  blockId: string,
  expectedDigest: string,
  decision: SignoffDecision,
  reason?: string,
): Promise<ReviewSignoff> {
  return request<ReviewSignoff>(
    `/api/documents/${encodeURIComponent(id)}/blocks/${encodeURIComponent(
      blockId,
    )}/approval`,
    {
      method: 'POST',
      body: JSON.stringify({
        decision,
        expectedDigest,
        ...reasonField(reason),
      }),
    },
  );
}

export function submitDocument(
  id: string,
  expectedManifestDigest: string,
): Promise<ReviewStatusEvent> {
  return request<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({expectedManifestDigest}),
    },
  );
}

export function acceptDocument(
  id: string,
  expectedManifestDigest: string,
  reason?: string,
): Promise<ReviewStatusEvent> {
  return request<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/accept`,
    {
      method: 'POST',
      body: JSON.stringify({
        expectedManifestDigest,
        ...reasonField(reason),
      }),
    },
  );
}

export function returnDocument(
  id: string,
  expectedManifestDigest: string,
  reason: string,
): Promise<ReviewStatusEvent> {
  return request<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/return`,
    {
      method: 'POST',
      body: JSON.stringify({
        expectedManifestDigest,
        ...reasonField(reason),
      }),
    },
  );
}

/** The server requires a reason even though the route marks it optional. */
export function reopenDocument(
  id: string,
  reason: string,
): Promise<ReviewStatusEvent> {
  return request<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/reopen`,
    {
      method: 'POST',
      body: JSON.stringify(reasonField(reason)),
    },
  );
}

export function setCommentBlocking(
  id: string,
  threadId: string,
  blocking: boolean,
  reason?: string,
): Promise<CommentBlockingResponse> {
  return request<CommentBlockingResponse>(
    `/api/documents/${encodeURIComponent(id)}/comments/${encodeURIComponent(
      threadId,
    )}/blocking`,
    {
      method: 'POST',
      body: JSON.stringify({
        blocking,
        ...reasonField(reason),
      }),
    },
  );
}

/** Deprecated flat alias retained for callers outside the sandbox. */
export async function listDocuments(): Promise<DocumentSummary[]> {
  const result = await request<{ documents: DocumentSummary[] }>(
    '/api/documents',
  );
  return result.documents;
}

export function getDocument(id: string): Promise<DocumentSummary> {
  return request<DocumentSummary>(`/api/documents/${encodeURIComponent(id)}`);
}

export function getDocumentTree(
  id: string,
  accessToken?: string,
): Promise<DocumentTreeSnapshot> {
  return request<DocumentTreeSnapshot>(
    `/api/documents/${encodeURIComponent(id)}/tree`,
    accessToken === undefined
      ? undefined
      : {headers: {Authorization: `Bearer ${accessToken}`}},
  );
}

export function getProjectedDocumentTree(
  id: string,
  accessToken?: string,
): Promise<ProjectedDocumentTreeSnapshot> {
  return request<ProjectedDocumentTreeSnapshot>(
    `/api/documents/${encodeURIComponent(id)}/tree`,
    accessToken === undefined
      ? undefined
      : {headers: {Authorization: `Bearer ${accessToken}`}},
  );
}

/** The role the caller's token grants; legacy pages may display it as metadata only. */
export function getDocumentAccess(id: string): Promise<{role: DocumentRole}> {
  return request<{role: DocumentRole}>(
    `/api/documents/${encodeURIComponent(id)}/access`,
  );
}

// Tree history (owner-only)

export type TreeActor = {id: string; name: string};

export type TreeSnapshotNode = DocumentTreeNode & {
  acl: Record<string, string[]>;
};

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
  contentChanged?: string[];
  templateChanged?: boolean;
  policyChanged?: string[];
  capabilitiesChanged?: string[];
};

export type TreeHistoryVersion = {
  treeVersion: number;
  source: 'mutation' | 'backfill' | 'restore' | 'instantiate' | 'migration';
  actor: TreeActor | null;
  createdAt: string;
  summary: string;
  eventType: string | null;
  nodeId: string | null;
  contentStatus?: 'erased';
  activityStatus?: 'expired';
  expiresAt?: string;
};

export type TreeHistoryPage = {
  versions: TreeHistoryVersion[];
  nextBeforeVersion: number | null;
};

export type TreeVersionDetail = {
  treeVersion: number;
  contentStatus?: 'erased';
  activityStatus?: 'expired';
  expiresAt?: string;
  source: 'mutation' | 'backfill' | 'restore' | 'instantiate' | 'migration';
  actor: TreeActor | null;
  createdAt: string;
  snapshot:
    | {schema: 1; rootId: string; nodes: TreeSnapshotNode[]}
    | {
        schema: 2;
        source: 'mutation' | 'backfill' | 'restore' | 'instantiate' | 'migration';
        template: TreeTemplatePin;
        policySource: 'pinned-template';
        rootId: string;
        nodes: Array<TreeSnapshotNode & {
          content: TreeContentBond;
          placementKey: string | null;
          sectionTypeKey: string;
          authoring: Omit<TreeAuthoringHint, 'addChildren' | 'addOptions' | 'actions'> & {
            addChildren: 'any' | 'none' | string[];
          };
        }>;
      };
  diff: TreeDiff;
};

/** Records versions of one tree, newest first, a page at a time. */
export function listTreeHistory(
  id: string,
  options: {limit?: number; beforeVersion?: number} = {},
): Promise<TreeHistoryPage> {
  const parameters = new URLSearchParams();
  if (options.limit !== undefined) {
    parameters.set('limit', String(options.limit));
  }
  if (options.beforeVersion !== undefined) {
    parameters.set('beforeVersion', String(options.beforeVersion));
  }
  const query = parameters.size > 0 ? `?${parameters.toString()}` : '';
  return request<TreeHistoryPage>(
    `/api/documents/${encodeURIComponent(id)}/tree/history${query}`,
  );
}

/** One recorded version: its exact frozen snapshot and the diff to it. */
export function getTreeVersion(
  id: string,
  version: number,
): Promise<TreeVersionDetail> {
  return request<TreeVersionDetail>(
    `/api/documents/${encodeURIComponent(id)}/tree/versions/${encodeURIComponent(
      String(version),
    )}`,
  );
}

/**
 * Restores a recorded version as a new tree version. `baseVersion` is the
 * tree version the caller last saw; the server rejects a stale base with a
 * 409, so concurrent edits never silently lose work.
 */
export function restoreTreeVersion(
  id: string,
  version: number,
  baseVersion: number,
): Promise<{treeVersion: number; restoredFrom: number; noop: boolean}> {
  return request<{treeVersion: number; restoredFrom: number; noop: boolean}>(
    `/api/documents/${encodeURIComponent(id)}/tree/restore`,
    {
      method: 'POST',
      body: JSON.stringify({version}),
      headers: {'If-Match': `"tree-${baseVersion}"`},
    },
  );
}

export type AddTreeNodeRequest = {
  parentId: string;
  sectionTypeKey: string;
  placementKey: string | null;
  position: number;
  label?: string;
};
export type AddTreeNodeResult = {
  treeVersion: number;
  node: ProjectedTreeNode;
  nodes: ProjectedTreeNode[];
  placementMap?: Record<string, string>;
};
export type RenameTreeNodeResult = {treeVersion: number; node: ProjectedTreeNode};
export type MoveTreeNodeRequest = {nodeId: string; parentId: string; position: number};
export type MoveTreeNodeResult = {
  treeVersion: number;
  node: ProjectedTreeNode;
  from: {parentId: string | null; position: number};
  to: {parentId: string | null; position: number};
};
export type RemoveTreeNodeResult = {
  treeVersion: number;
  removal: 'subtree' | 'promote';
  removedNodeIds: string[];
  promotedNodeIds: string[];
  retainedContentDocumentIds: string[];
};
export type MigrationPrincipalDiff = {
  nodeId: string;
  principal: string;
  old: TreeCapability[];
  next: TreeCapability[];
  oldVisible: boolean;
  nextVisible: boolean;
  gained: TreeCapability[];
  lost: TreeCapability[];
};
export type MigrationGrantPreview = {
  target: TreeTemplatePin;
  diff: {nodes: MigrationPrincipalDiff[]};
  diffHash: string;
};

function treeMutationInit(baseVersion: number, body: unknown, method = 'POST'): RequestInit {
  return {
    method,
    headers: {'If-Match': `"tree-${baseVersion}"`},
    body: JSON.stringify(body),
  };
}

export function addTreeNode(
  id: string,
  input: AddTreeNodeRequest,
  baseVersion: number,
): Promise<AddTreeNodeResult> {
  return request<AddTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes`,
    treeMutationInit(baseVersion, input),
  );
}

export function renameTreeNode(
  id: string,
  nodeId: string,
  label: string,
  baseVersion: number,
): Promise<RenameTreeNodeResult> {
  return request<RenameTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes/${encodeURIComponent(nodeId)}`,
    treeMutationInit(baseVersion, {label}, 'PATCH'),
  );
}

export function moveTreeNode(
  id: string,
  input: MoveTreeNodeRequest,
  baseVersion: number,
): Promise<MoveTreeNodeResult> {
  return request<MoveTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/move`,
    treeMutationInit(baseVersion, input),
  );
}

export function removeTreeNode(
  id: string,
  nodeId: string,
  baseVersion: number,
): Promise<RemoveTreeNodeResult> {
  return request<RemoveTreeNodeResult>(
    `/api/documents/${encodeURIComponent(id)}/tree/nodes/${encodeURIComponent(nodeId)}`,
    treeMutationInit(baseVersion, {}, 'DELETE'),
  );
}

export function previewMigrationGrantChange(
  id: string,
  target: TreeTemplateRef,
): Promise<MigrationGrantPreview> {
  return request<MigrationGrantPreview>(
    `/api/documents/${encodeURIComponent(id)}/tree/migration/grants/preview`,
    {method: 'POST', body: JSON.stringify({target})},
  );
}

export function approveMigrationGrantChange(
  id: string,
  input: {target: TreeTemplateRef; diffHash: string; approve: true},
  baseVersion: number,
): Promise<{treeVersion: number; template: TreeTemplatePin}> {
  return request<{treeVersion: number; template: TreeTemplatePin}>(
    `/api/documents/${encodeURIComponent(id)}/tree/migration/grants/approve`,
    treeMutationInit(baseVersion, input),
  );
}

export function renameDocument(id: string, title: string): Promise<DocumentSummary> {
  return request<DocumentSummary>(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

export function deleteDocument(id: string): Promise<void> {
  return request<void>(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function getDocumentMarkdown(id: string): Promise<string> {
  const result = await request<MarkdownResponse>(
    `/api/documents/${encodeURIComponent(id)}/markdown`,
  );
  return result.markdown;
}

export function updateDocumentMarkdown(
  id: string,
  markdown: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/api/documents/${encodeURIComponent(id)}/markdown`, {
    method: 'PUT',
    body: JSON.stringify({ markdown }),
  });
}

// History

export async function listDocumentHistory(
  id: string,
  limit = 100,
): Promise<HistoryVersionSummary[]> {
  const result = await request<{ versions: HistoryVersionSummary[] }>(
    `/api/documents/${encodeURIComponent(id)}/history?limit=${limit}`,
  );
  return result.versions;
}

export async function getHistoryVersion(
  id: string,
  versionId: number,
): Promise<HistoryVersionDetail> {
  const result = await request<{ version: HistoryVersionDetail }>(
    `/api/documents/${encodeURIComponent(id)}/history/${versionId}`,
  );
  return result.version;
}

export function restoreHistoryVersion(
  id: string,
  versionId: number,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/documents/${encodeURIComponent(id)}/history/${versionId}/restore`,
    {
      method: 'POST',
    },
  );
}

// Blocks

export async function listBlocks(documentId: string): Promise<BlockSummary[]> {
  const result = await request<{ blocks: BlockSummary[] }>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks`,
  );
  return result.blocks;
}

export async function getBlock(documentId: string, blockId: string): Promise<BlockSummary> {
  const result = await request<{ block: BlockSummary }>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`,
  );
  return result.block;
}

export async function getBlockMarkdown(
  documentId: string,
  blockId: string,
): Promise<BlockMarkdownResponse> {
  return request<BlockMarkdownResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/markdown`,
  );
}

export function updateBlockMarkdown(
  documentId: string,
  blockId: string,
  markdown: string,
): Promise<UpdateBlockMarkdownResponse> {
  return request<UpdateBlockMarkdownResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/markdown`,
    {
      method: 'PUT',
      body: JSON.stringify({ markdown }),
    },
  );
}

export function createBlocks(
  documentId: string,
  markdown: string,
  afterBlockId?: string,
): Promise<CreateBlocksResponse> {
  return request<CreateBlocksResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks`,
    {
      method: 'POST',
      body: JSON.stringify(
        afterBlockId === undefined ? { markdown } : { markdown, afterBlockId },
      ),
    },
  );
}

export function deleteBlock(documentId: string, blockId: string): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`,
    { method: 'DELETE' },
  );
}

/** Re-seed a deleted template block with its original registry block id. */
export function restoreBlock(
  documentId: string,
  blockId: string,
): Promise<{blockId: string}> {
  return request<{blockId: string}>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/restore`,
    { method: 'POST' },
  );
}

export type BlockLockAction = 'unlock' | 'lock';

export type BlockLockEvent = {
  action: BlockLockAction;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type BlockLockResponse = {
  blockId: string;
  locked: boolean;
  /** Absent when the requested state already held (a no-op). */
  event?: BlockLockEvent;
};

/**
 * Unlocks or re-locks one protected block document-wide. The server owns the
 * lock state and appends an audit event for a real change; a policy denial is
 * a 403, a non-readonly block a 409, and a bad body a 422.
 */
export function setBlockLock(
  documentId: string,
  blockId: string,
  locked: boolean,
  reason?: string,
): Promise<BlockLockResponse> {
  return request<BlockLockResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/lock`,
    {
      method: 'POST',
      body: JSON.stringify({locked, ...reasonField(reason)}),
    },
  );
}

// Assets

/**
 * Uploads raw image bytes to the document's encrypted-asset endpoint. This
 * deliberately bypasses `request()`: the browser must send the file's own
 * `image/*` content type rather than JSON, and the response contains binary
 * metadata that is cheap to parse separately.
 */
export async function uploadDocumentAsset(
  documentId: string,
  file: File,
): Promise<AssetSummary> {
  const headers = new Headers();
  if (apiAccessToken !== null) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }
  headers.set('Content-Type', file.type || 'application/octet-stream');

  let response: Response;
  try {
    response = await fetch(
      apiUrl(`/api/documents/${encodeURIComponent(documentId)}/assets`),
      {
        method: 'POST',
        headers,
        body: file,
      },
    );
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }

  const text = await response.text();
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(
        response.status,
        'The server returned an invalid asset response.',
        text,
      );
    }
  }

  if (
    body === null ||
    typeof body !== 'object' ||
    !('asset' in body) ||
    typeof (body as {asset?: unknown}).asset !== 'object' ||
    (body as {asset?: unknown}).asset === null
  ) {
    throw new ApiError(
      response.status,
      'The server did not return the uploaded asset.',
      body,
    );
  }

  return (body as {asset: AssetSummary}).asset;
}

/**
 * Downloads one decrypted asset rendition as a blob. The editor turns it into
 * an object URL and revokes it when the image node (or lightbox) unmounts.
 */
export async function fetchDocumentAsset(
  documentId: string,
  assetId: string,
  variant: AssetVariantName,
  signal?: AbortSignal,
): Promise<Blob> {
  const headers = new Headers();
  if (apiAccessToken !== null) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }

  let response: Response;
  try {
    response = await fetch(
      apiUrl(
        `/api/documents/${encodeURIComponent(documentId)}/assets/${encodeURIComponent(
          assetId,
        )}?variant=${encodeURIComponent(variant)}`,
      ),
      { headers, signal },
    );
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') {
      throw cause;
    }
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }

  return response.blob();
}

/** Deletes an asset. The server crypto-shreds it before removing the object. */
export async function deleteDocumentAsset(
  documentId: string,
  assetId: string,
): Promise<void> {
  const headers = new Headers();
  if (apiAccessToken !== null) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }

  let response: Response;
  try {
    response = await fetch(
      apiUrl(
        `/api/documents/${encodeURIComponent(documentId)}/assets/${encodeURIComponent(
          assetId,
        )}`,
      ),
      { method: 'DELETE', headers },
    );
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
}

// FlowDoc import/export

export type FlowdocExportOptions = {
  profile?: FlowdocProfile;
  includeHistory?: boolean;
};

export type FlowdocExportResult = {
  /** The raw ZIP bytes; the caller turns them into an object URL. */
  blob: Blob;
  /** Safe filename from Content-Disposition, or the fallback. */
  filename: string;
  /** Profile echoed by the server, or the requested/default profile. */
  profile: FlowdocProfile;
  /** History revision the snapshot is based on, null when there is none. */
  revision: number | null;
};

export type FlowdocImportOptions = {
  /** Explicit destination key; must be inside the caller's scope and unused. */
  key?: string;
  /** Overrides the title stored in the archive. */
  title?: string;
  /** Skips history present in the archive when false. The server defaults to true. */
  includeHistory?: boolean;
};

export type FlowdocImportResult = {
  document: DocumentSummary;
  warnings: string[];
};

/**
 * Downloads a document as a `.flowdoc` ZIP. The `content` profile needs
 * document `read`; the `archive` profile (comments, optional history) needs
 * `owner`. Like the asset endpoints, this bypasses `request()`: the body is
 * ZIP bytes, not JSON, and the filename comes from Content-Disposition.
 */
export async function exportFlowdoc(
  id: string,
  options: FlowdocExportOptions = {},
): Promise<FlowdocExportResult> {
  const parameters = new URLSearchParams();
  if (options.profile !== undefined) {
    parameters.set('profile', options.profile);
  }
  if (options.includeHistory !== undefined) {
    parameters.set('includeHistory', String(options.includeHistory));
  }
  const query = parameters.size > 0 ? `?${parameters.toString()}` : '';

  const headers = new Headers();
  if (apiAccessToken !== null) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }
  headers.set('Accept', 'application/zip');

  let response: Response;
  try {
    response = await fetch(
      apiUrl(`/api/documents/${encodeURIComponent(id)}/export${query}`),
      { headers },
    );
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }

  const profileHeader = response.headers.get('x-flowdoc-profile')?.trim() ?? '';
  const revisionHeader = response.headers.get('x-flowdoc-revision')?.trim() ?? '';
  const parsedRevision =
    revisionHeader === '' ? null : Number.parseInt(revisionHeader, 10);

  return {
    blob: await response.blob(),
    filename:
      parseFlowdocFilename(response.headers.get('content-disposition')) ??
      FLOWDOC_FALLBACK_FILENAME,
    profile:
      profileHeader === 'content' || profileHeader === 'archive'
        ? profileHeader
        : (options.profile ?? 'archive'),
    revision:
      parsedRevision !== null && Number.isFinite(parsedRevision)
        ? parsedRevision
        : null,
  };
}

/**
 * Uploads a `.flowdoc` archive as multipart form data, creating a new
 * document. The FormData body deliberately bypasses `request()`: setting a
 * JSON Content-Type would strip the multipart boundary the browser adds.
 */
export async function importFlowdoc(
  bucket: string,
  file: File,
  options: FlowdocImportOptions = {},
): Promise<FlowdocImportResult> {
  const form = new FormData();
  form.set('file', file);
  if (options.key !== undefined) {
    form.set('key', options.key);
  }
  if (options.title !== undefined) {
    form.set('title', options.title);
  }
  if (options.includeHistory !== undefined) {
    form.set('includeHistory', String(options.includeHistory));
  }

  const headers = new Headers();
  if (apiAccessToken !== null) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }

  let response: Response;
  try {
    response = await fetch(
      apiUrl(`/api/buckets/${encodeURIComponent(bucket)}/documents/import`),
      { method: 'POST', headers, body: form },
    );
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }

  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(
      response.status,
      'The server returned an invalid FlowDoc import response.',
      text,
    );
  }

  if (
    body === null ||
    typeof body !== 'object' ||
    !('document' in body) ||
    typeof (body as { document?: unknown }).document !== 'object' ||
    (body as { document?: unknown }).document === null
  ) {
    throw new ApiError(
      response.status,
      'The server did not return the imported document.',
      body,
    );
  }

  const parsed = body as { document: DocumentSummary; warnings?: unknown };
  return {
    document: parsed.document,
    warnings: Array.isArray(parsed.warnings)
      ? parsed.warnings.filter((warning): warning is string =>
          typeof warning === 'string',
        )
      : [],
  };
}
