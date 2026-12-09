/**
 * Typed HTTP client for the Lexical Collab HTTP API.
 *
 * Configuration is read from the environment:
 * - `COLLAB_API_URL` (default: `http://localhost:3000`)
 * - `COLLAB_API_TOKEN` (optional bearer token)
 */

export type DocumentSummary = {
  id: string;
  bucket: string;
  key: string;
  address: string;
  title: string;
  createdAt: string;
  updatedAt: string;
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

export type ListDocumentsOptions = {
  bucket?: string;
  prefix?: string;
  delimiter?: '/';
  maxKeys?: number;
  continuationToken?: string;
  sort?: 'key' | 'updated';
};

export type CreateDocumentOptions = {
  bucket?: string;
  title?: string;
  key?: string;
};

export type BlockSummary = {
  id: string;
  index: number;
  type: string;
  text: string;
};

export type InsertedBlocks = {
  inserted: number;
  blockIds: string[];
};

export type ReplacedBlock = {
  blockId: string;
};

export type TranslationSegment = {
  blockId: string;
  markdown: string;
};

export type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  updatedAt: string;
  provider: string;
};

/** A string, or the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateScope = 'bucket' | 'deployment';

/** A gallery card returned by `GET /api/templates`. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  kind: 'tree';
  requiredCount: number;
  optionalCount: number;
};

export type CreateTreeOptions = {
  bucket?: string;
  title?: string;
  key?: string;
  templateId?: string;
  templateVersion?: string;
  locale?: string;
  /** Service-token deployments only; the server rejects it for ordinary tokens. */
  author?: {id: string; name: string};
};

export type TreeReviewAction =
  | 'open'
  | 'submit'
  | 'accept'
  | 'return'
  | 'reopen'
  | 'lock'
  | 'unlock';

export type TreeReviewState = 'draft' | 'in_review' | 'accepted' | 'returned';

export type TreeSectionReviewState =
  | 'draft'
  | 'submitted'
  | 'accepted'
  | 'returned'
  | 'changed';

export type CheckResult = {
  id: string;
  kind: string;
  blockId: string;
  status: 'pass' | 'fail' | 'unknown';
  message: string;
  severity: 'blocking' | 'advisory';
  checkVersion: number;
  details?: unknown;
  evaluatedAt: string;
};

export type TreeSignoff = {
  seq: number;
  nodeId: string;
  decision: 'accept' | 'return' | 'reopen';
  digest: string;
  workflowId: string;
  workflowVersion: number;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type TreeReviewEvent = {
  seq: number;
  nodeIds: string[];
  transition:
    | 'submit'
    | 'accept'
    | 'return'
    | 'reopen'
    | 'changed'
    | 'tree_accept'
    | 'tree_return'
    | 'tree_reopen';
  fromState: string | null;
  toState: string | null;
  actorId: string;
  actorName: string;
  reason: string | null;
  createdAt: string;
};

export type TreeRequirementBlock = {
  blockId: string;
  blockKey: string;
  label: LocalizedText;
  blockType: string;
  required: boolean;
  present: boolean;
  readonly: boolean;
  locked: boolean;
  canUnlock: boolean;
  digest: string;
  checks: CheckResult[];
};

export type TreeSectionRequirement = {
  nodeId: string;
  label: LocalizedText;
  sectionTypeKey: string;
  review: 'required' | 'optional' | 'none';
  state: TreeSectionReviewState;
  digest: string;
  blocks: TreeRequirementBlock[];
  checks: CheckResult[];
  latestSignoff: TreeSignoff | null;
  allowedActions: TreeReviewAction[];
  requiredMet: boolean;
  blockingChecksPass: boolean;
};

export type TreeRequirements = {
  documentId: string;
  treeVersion: number;
  state: TreeReviewState;
  template: {id: string; version: string; label: LocalizedText} | null;
  sections: TreeSectionRequirement[];
  summary: {
    requiredTotal: number;
    requiredAccepted: number;
    blockingFailures: number;
    submissionMet: boolean;
    acceptanceMet: boolean;
  };
  allowedActions: TreeReviewAction[];
  latestEvent: TreeReviewEvent | null;
};

export type CollabApiClientOptions = {
  baseUrl?: string;
  token?: string;
  bucket?: string;
  timeoutMs?: number;
  actorId?: string;
  actorName?: string;
  actorColor?: string;
};

const DEFAULT_BASE_URL = 'http://localhost:3000';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_LENGTH = 2_000;

export class CollabApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, options: { status?: number; body?: string } = {}) {
    super(message);
    this.name = 'CollabApiError';
    this.status = options.status ?? 0;
    this.body = options.body ?? '';
  }
}

export class CollabApiClient {
  readonly baseUrl: string;
  private readonly token?: string;
  private readonly configuredBucket?: string;
  private readonly timeoutMs: number;
  private readonly actor: {id: string; name: string; color: string};

  constructor(options: CollabApiClientOptions = {}) {
    const baseUrl = (options.baseUrl ?? process.env.COLLAB_API_URL)?.trim();
    this.baseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');

    const token = (options.token ?? process.env.COLLAB_API_TOKEN)?.trim();
    this.token = token ? token : undefined;
    const bucket = (options.bucket ?? process.env.COLLAB_BUCKET)?.trim();
    this.configuredBucket = bucket ? bucket : undefined;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const actorName = (
      options.actorName ??
      process.env.COLLAB_ACTOR_NAME ??
      'MCP Agent'
    ).trim();
    this.actor = {
      id: (
        options.actorId ??
        process.env.COLLAB_ACTOR_ID ??
        'mcp-agent'
      ).trim(),
      name: actorName || 'MCP Agent',
      color: (
        options.actorColor ??
        process.env.COLLAB_ACTOR_COLOR ??
        '#7c3aed'
      ).trim(),
    };
  }

  async listBuckets(): Promise<BucketSummary[]> {
    const data = await this.request<{ buckets?: BucketSummary[] }>(
      'GET',
      '/api/buckets',
    );
    return data.buckets ?? [];
  }

  /**
   * Canonical bucket routes always embed the bucket. Resolution order is the
   * explicit tool argument, COLLAB_BUCKET, then the exactly-one-visible rule.
   */
  async resolveBucket(explicit?: string): Promise<string> {
    const requested = explicit?.trim();
    if (requested !== undefined && requested !== '') {
      return requested;
    }
    if (this.configuredBucket !== undefined) {
      return this.configuredBucket;
    }
    const buckets = await this.listBuckets();
    if (buckets.length === 1) {
      return buckets[0]!.name;
    }
    throw new CollabApiError(
      `COLLAB_BUCKET is not set and ${buckets.length} buckets are visible; pass bucket to this tool or set COLLAB_BUCKET.`,
    );
  }

  async listDocuments(
    options: ListDocumentsOptions = {},
  ): Promise<BucketDocumentList> {
    const bucket = await this.resolveBucket(options.bucket);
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
    return this.request<BucketDocumentList>(
      'GET',
      `/api/buckets/${encodeURIComponent(bucket)}/documents${query}`,
    );
  }

  async createDocument(
    options: CreateDocumentOptions = {},
  ): Promise<DocumentSummary> {
    const bucket = await this.resolveBucket(options.bucket);
    return this.request<DocumentSummary>(
      'POST',
      `/api/buckets/${encodeURIComponent(bucket)}/documents`,
      {
        ...(options.title === undefined ? {} : {title: options.title}),
        ...(options.key === undefined ? {} : {key: options.key}),
      },
    );
  }

  async listTreeTemplates(): Promise<TemplateSummary[]> {
    const data = await this.request<{templates?: TemplateSummary[]}>(
      'GET',
      '/api/templates',
    );
    return data.templates ?? [];
  }

  async createTree(options: CreateTreeOptions = {}): Promise<DocumentSummary> {
    const bucket = await this.resolveBucket(options.bucket);
    return this.request<DocumentSummary>(
      'POST',
      `/api/buckets/${encodeURIComponent(bucket)}/documents`,
      {
        kind: 'tree',
        templateId: options.templateId ?? 'flowdoc/blank-tree',
        templateVersion: options.templateVersion ?? '1.0.0',
        ...(options.title === undefined ? {} : {title: options.title}),
        ...(options.key === undefined ? {} : {key: options.key}),
        ...(options.locale === undefined ? {} : {locale: options.locale}),
        ...(options.author === undefined ? {} : {author: options.author}),
      },
    );
  }

  async getTreeRequirements(documentId: string): Promise<TreeRequirements> {
    return this.request<TreeRequirements>(
      'GET',
      `${documentPath(documentId)}/tree/requirements`,
    );
  }

  async submitTreeSection(
    documentId: string,
    nodeId: string,
    expectedDigest: string,
  ): Promise<TreeSectionRequirement> {
    return this.request<TreeSectionRequirement>(
      'POST',
      `${documentPath(documentId)}/tree/sections/${encodeURIComponent(nodeId)}/submit`,
      {expectedDigest},
    );
  }

  async acceptTreeSection(
    documentId: string,
    nodeId: string,
    expectedDigest: string,
    reason?: string,
  ): Promise<TreeSectionRequirement> {
    return this.request<TreeSectionRequirement>(
      'POST',
      `${documentPath(documentId)}/tree/sections/${encodeURIComponent(nodeId)}/accept`,
      {
        expectedDigest,
        ...(reason === undefined ? {} : {reason}),
      },
    );
  }

  async returnTreeSection(
    documentId: string,
    nodeId: string,
    expectedDigest: string,
    reason: string,
  ): Promise<TreeSectionRequirement> {
    return this.request<TreeSectionRequirement>(
      'POST',
      `${documentPath(documentId)}/tree/sections/${encodeURIComponent(nodeId)}/return`,
      {expectedDigest, reason},
    );
  }

  async reopenTreeSection(
    documentId: string,
    nodeId: string,
    reason: string,
  ): Promise<TreeSectionRequirement> {
    return this.request<TreeSectionRequirement>(
      'POST',
      `${documentPath(documentId)}/tree/sections/${encodeURIComponent(nodeId)}/reopen`,
      {reason},
    );
  }

  async setTreeBlockLock(
    documentId: string,
    nodeId: string,
    blockId: string,
    locked: boolean,
    reason?: string,
  ): Promise<TreeSectionRequirement> {
    return this.request<TreeSectionRequirement>(
      'POST',
      `${documentPath(documentId)}/tree/sections/${encodeURIComponent(nodeId)}/blocks/${encodeURIComponent(blockId)}/lock`,
      {
        locked,
        ...(reason === undefined ? {} : {reason}),
      },
    );
  }

  async getDocument(documentId: string): Promise<DocumentSummary> {
    return this.request<DocumentSummary>('GET', documentPath(documentId));
  }

  async renameDocument(
    documentId: string,
    title: string,
  ): Promise<DocumentSummary> {
    return this.request<DocumentSummary>(
      'PATCH',
      documentPath(documentId),
      { title },
    );
  }

  async readDocument(documentId: string): Promise<string> {
    const data = await this.request<{ markdown?: string }>(
      'GET',
      `${documentPath(documentId)}/markdown`,
    );
    return data.markdown ?? '';
  }

  async replaceDocument(
    documentId: string,
    markdown: string,
  ): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      'PUT',
      `${documentPath(documentId)}/markdown`,
      { markdown },
    );
  }

  async listBlocks(documentId: string): Promise<BlockSummary[]> {
    const data = await this.request<{ blocks?: BlockSummary[] }>(
      'GET',
      `${documentPath(documentId)}/blocks`,
    );
    return data.blocks ?? [];
  }

  async readBlock(
    documentId: string,
    blockId: string,
  ): Promise<{ blockId: string; markdown: string }> {
    const data = await this.request<{
      blockId?: string;
      markdown?: string;
    }>(
      'GET',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/markdown`,
    );
    return {
      blockId: data.blockId ?? blockId,
      markdown: data.markdown ?? '',
    };
  }

  async insertBlocks(
    documentId: string,
    markdown: string,
    afterBlockId?: string,
  ): Promise<InsertedBlocks> {
    const body: { markdown: string; afterBlockId?: string } = { markdown };
    if (afterBlockId !== undefined) {
      body.afterBlockId = afterBlockId;
    }

    return this.request<InsertedBlocks>(
      'POST',
      `${documentPath(documentId)}/blocks`,
      body,
    );
  }

  async replaceBlock(
    documentId: string,
    blockId: string,
    markdown: string,
  ): Promise<{ blockId?: string }> {
    return this.request<{ blockId?: string }>(
      'PUT',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/markdown`,
      { markdown },
    );
  }

  async deleteBlock(documentId: string, blockId: string): Promise<void> {
    await this.request<void>(
      'DELETE',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}`,
    );
  }

  async listTranslations(documentId: string): Promise<TranslationSnapshot[]> {
    const data = await this.request<{
      translations?: TranslationSnapshot[];
    }>('GET', `${documentPath(documentId)}/translations`);
    return data.translations ?? [];
  }

  /**
   * Fetch a cached translation snapshot. A missing snapshot is a normal
   * outcome (HTTP 404), not an error, so it resolves to `null`.
   */
  async getTranslation(
    documentId: string,
    language: string,
  ): Promise<TranslationSnapshot | null> {
    try {
      const data = await this.request<{
        translation?: TranslationSnapshot;
      }>(
        'GET',
        `${documentPath(documentId)}/translations/${encodeURIComponent(language)}`,
      );
      return data.translation ?? null;
    } catch (error) {
      if (error instanceof CollabApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async translateDocument(
    documentId: string,
    language: string,
    sourceLanguage?: string,
  ): Promise<TranslationSnapshot> {
    const body: { sourceLanguage?: string } = {};
    if (sourceLanguage !== undefined) {
      body.sourceLanguage = sourceLanguage;
    }

    const data = await this.request<{ translation?: TranslationSnapshot }>(
      'POST',
      `${documentPath(documentId)}/translations/${encodeURIComponent(language)}`,
      body,
    );

    if (!data.translation) {
      throw new CollabApiError(
        `Collab API returned no translation for ${documentId} (${language}).`,
      );
    }

    return data.translation;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const response = await this.requestRaw(method, path, {
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const rawBody = await response.text();

    if (response.status === 204 || rawBody.trim() === '') {
      return undefined as T;
    }

    try {
      return JSON.parse(rawBody) as T;
    } catch {
      throw new CollabApiError(
        `Collab API returned invalid JSON for ${method} ${path}: ${truncate(rawBody)}`,
        { status: response.status, body: rawBody },
      );
    }
  }

  /**
   * Perform a request with the same base URL, bearer token, actor headers,
   * timeout, and non-2xx error description as `request`, but return the raw
   * `Response` so non-JSON callers can inspect the raw response.
   */
  private async requestRaw(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: BodyInit } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...init.headers,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    headers['X-Actor-Id'] = this.actor.id;
    headers['X-Actor-Name'] = this.actor.name;
    headers['X-Actor-Color'] = this.actor.color;

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      throw new CollabApiError(
        `Could not reach the Collab API at ${this.baseUrl} while calling ${method} ${path}: ${cause}. Is the API server running?`,
      );
    }

    if (!response.ok) {
      const rawBody = await response.text();
      const statusText = response.statusText
        ? ` ${response.statusText}`
        : '';
      throw new CollabApiError(
        `Collab API request failed: ${method} ${path} returned HTTP ${response.status}${statusText}. ${describeBody(rawBody)}`,
        { status: response.status, body: rawBody },
      );
    }

    return response;
  }

}

function documentPath(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}`;
}

function describeBody(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return 'The response body was empty.';
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
    ) {
      return `Error: ${(parsed as { error: string }).error}`;
    }
    return `Response: ${truncate(JSON.stringify(parsed))}`;
  } catch {
    return `Response: ${truncate(trimmed)}`;
  }
}

function truncate(value: string): string {
  return value.length > MAX_ERROR_BODY_LENGTH
    ? `${value.slice(0, MAX_ERROR_BODY_LENGTH)}…`
    : value;
}
