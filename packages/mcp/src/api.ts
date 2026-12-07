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

export type FlowdocProfile = 'content' | 'archive';

export type FlowdocExportOptions = {
  profile?: FlowdocProfile;
  includeHistory?: boolean;
};

export type FlowdocExportResult = {
  bytes: Uint8Array;
  filename: string;
  profile: string;
  revision: number | null;
};

/**
 * The manifest summary shared by the import response and the local export
 * summary: counts only, never document or comment bodies.
 */
export type FlowdocManifestSummary = {
  formatVersion: number;
  profile: string;
  sourceDocumentId: string;
  sourceRevision: number | null;
  comments: number;
  historyVersions: number;
  assets: number;
};

export type FlowdocImportResult = {
  document: DocumentSummary;
  manifest: FlowdocManifestSummary;
  warnings: string[];
};

export type FlowdocImportInput = {
  /**
   * The archive bytes. Must be backed by a plain ArrayBuffer because the
   * upload wraps them in a `Blob`.
   */
  bytes: Uint8Array<ArrayBuffer>;
  bucket?: string;
  key?: string;
  title?: string;
  mode?: 'new' | 'replace' | 'merge';
  /**
   * Optional `Idempotency-Key` for the import. The caller supplies and
   * reuses it when retrying the same archive to the same destination so a
   * retry returns the same document; no key is generated implicitly, and
   * absence means the attempt is non-idempotent.
   */
  idempotencyKey?: string;
};

/** A string, or the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateScope = 'bucket' | 'deployment';

export type TemplateBlockType =
  | 'heading'
  | 'paragraph'
  | 'bulleted-list'
  | 'numbered-list'
  | 'table';

export type TemplateCapability =
  | 'read'
  | 'comment'
  | 'edit'
  | 'write'
  | 'review';

/** One ordered section in a schema-2 manifest. */
export type TemplateSection = {
  key: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  lockOverrideRoles?: string[];
};

/** One named schema-2 role and its normalized section grants. */
export type TemplateAclRole = {
  label: LocalizedText;
  sections: Record<string, TemplateCapability[]>;
};

/** A pinned reference to a versioned workflow definition. */
export type TemplateWorkflowRef = {id: string; version: number};

export type TemplateBlock = {
  key: string;
  type: TemplateBlockType;
  level?: number;
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  initialItems?: string[];
  table?: {columns: string[]; initialRows?: string[][]};
  /** Schema 2 only: key of the section this block belongs to. */
  section?: string;
  /** Schema 2 only: starts locked and needs an explicit unlock. */
  readonly?: boolean;
};

export type TemplateCheck = {
  id: string;
  kind: string;
  block: string;
  min?: number;
  columns?: string[];
  message: string;
  severity?: 'blocking' | 'advisory';
};

export type TemplateManifest = {
  schema: 1 | 2;
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Schema 1 only. */
  approval?: {mode: 'single'; role: 'reviewer'};
  /** Schema 2 only. */
  workflow?: TemplateWorkflowRef;
  /** Schema 2 only. */
  sections?: TemplateSection[];
  /** Schema 2 only. */
  acl?: Record<string, TemplateAclRole>;
  blocks: TemplateBlock[];
  checks: TemplateCheck[];
};

/** A gallery card returned by `GET /api/templates`. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
};

export type TemplateDetail = {
  templateId: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  manifest: TemplateManifest;
};

export type DocumentStatus =
  | 'draft'
  | 'ready'
  | 'submitted'
  | 'accepted'
  | 'returned'
  | 'reopened';

export type BlockStatus =
  | 'draft'
  | 'approved'
  | 'changes_requested'
  | 'stale';

export type RequirementAction =
  | 'open'
  | 'restore'
  | 'approve'
  | 'request_changes'
  | 'mark_blocking'
  | 'unlock'
  | 'lock'
  | 'submit'
  | 'accept'
  | 'return'
  | 'reopen';

export type RequirementBlock = {
  blockId: string;
  key: string | null;
  label: LocalizedText;
  blockType: string;
  required: boolean;
  present: boolean;
  status: BlockStatus;
  instructions: LocalizedText | null;
  digest: string;
  stale: boolean;
  tracked: boolean;
  submissionMet: boolean;
  latestSignoff: ReviewerSignoff | null;
  allowedActions: RequirementAction[];
  /** The block's live section membership; null for a flat document. */
  sectionKey: string | null;
  /** Seeded from the template; a protected block needs an explicit unlock. */
  readonly: boolean;
  /** The server-owned latest lock state. */
  locked: boolean;
  /** Whether the caller may unlock this block under the section policy. */
  canUnlock: boolean;
  /** The most recent lock/unlock audit event, if any. */
  lastLockEvent: {
    action: 'lock' | 'unlock';
    actorName: string;
    reason: string | null;
    at: string;
  } | null;
  /** A lock event happened after the latest acceptance. */
  changedSinceAcceptance: boolean;
};

export type SectionStatus =
  | 'draft'
  | 'in_review'
  | 'approved'
  | 'changes_requested';

/** The capabilities the caller holds on one section; hints only. */
export type SectionCapabilities = {
  read: boolean;
  comment: boolean;
  write: boolean;
  review: boolean;
};

/** One ordered document section in the requirements projection. */
export type RequirementSection = {
  key: string;
  label: LocalizedText;
  instructions: LocalizedText | null;
  ordinal: number;
  status: SectionStatus;
  capabilities: SectionCapabilities;
  canUnlock: boolean;
  requiredTotal: number;
  requiredMet: number;
};

/** A document-level policy hint explaining a denied action. */
export type PolicyReason = {
  code: string;
  message: string;
  target: 'document' | 'section' | 'block' | 'comment';
  remediation?: string;
};

export type RequirementSummary = {
  requiredTotal: number;
  requiredMet: number;
  requiredApproved: number;
  blockingComments: number;
  submissionMet: boolean;
};

export type RequirementComment = {
  threadId: string;
  blockId: string | null;
  blocking: boolean;
  resolved: boolean;
  quote?: string;
  /** The caller may mark or clear this thread's blocker. */
  canManageBlocking: boolean;
};

export type ReviewerSignoff = {
  blockId: string;
  decision: SignoffDecision;
  reason: string | null;
  reviewerName: string;
  createdAt: string;
};

export type ReviewerStatusEvent = {
  event: StatusEventType;
  reason: string | null;
  actorName: string;
  createdAt: string;
};

export type CheckResult = {
  id: string;
  kind: string;
  blockId: string;
  status: 'pass' | 'fail' | 'skipped' | 'pending' | 'unknown';
  message: string;
  severity: 'blocking' | 'advisory';
};

export type RequirementsProjection = {
  status: DocumentStatus;
  manifestDigest: string;
  template: {id: string; version: string; label: LocalizedText} | null;
  summary: RequirementSummary;
  blocks: RequirementBlock[];
  checks: CheckResult[];
  comments: RequirementComment[];
  /** Ordered document sections; empty for a flat schema-1 document. */
  sections: RequirementSection[];
  /** The pinned workflow and its projected state; null when untemplated. */
  workflow: {id: string; version: number; state: DocumentStatus} | null;
  /** The digest canonical form in force (`1` flat, `2` section-aware). */
  digestVersion: 1 | 2;
  /** Document-level policy hints and remediations. */
  reasons: PolicyReason[];
  latestSignoff: ReviewerSignoff | null;
  latestStatusEvent: ReviewerStatusEvent | null;
  allowedActions: RequirementAction[];
  canManageBlockingComments: boolean;
};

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

export type SignoffDecision = 'approved' | 'changes_requested';

export type Signoff = {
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

export type StatusEventType = 'submit' | 'accept' | 'return' | 'reopen';

export type StatusEvent = {
  id: string;
  documentId: string;
  event: StatusEventType;
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
  snapshot: Record<string, unknown> | null;
  createdAt: string;
};

export type CommentThread = {
  id: string;
  documentId: string;
  quote?: string;
  body: string;
  author: {id: string; name: string; color?: string};
  anchor: Record<string, unknown>;
  blockId?: string | null;
  blocking?: boolean;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: unknown[];
};

export type CreateDocumentFromTemplateOptions = {
  bucket?: string;
  title?: string;
  key?: string;
  templateId: string;
  templateVersion?: string;
  locale?: string;
  /** Service-token deployments only; the server rejects it for ordinary tokens. */
  author?: {id: string; name: string};
};

export type ApproveBlockOptions = {
  decision: SignoffDecision;
  expectedDigest: string;
  reason?: string;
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

  async listTemplates(): Promise<TemplateSummary[]> {
    const data = await this.request<{templates?: TemplateSummary[]}>(
      'GET',
      '/api/templates',
    );
    return data.templates ?? [];
  }

  async getTemplate(
    templateId: string,
    version: string,
  ): Promise<TemplateDetail> {
    return this.request<TemplateDetail>(
      'GET',
      `/api/templates/${encodeURIComponent(templateId)}/versions/${encodeURIComponent(version)}`,
    );
  }

  /**
   * Create a document from a published template. This is the same
   * bucket-scoped create route as `createDocument`, with the template body
   * fields; the HTTP handler decides the version, locale, and empty state.
   */
  async createDocumentFromTemplate(
    options: CreateDocumentFromTemplateOptions,
  ): Promise<DocumentSummary> {
    const bucket = await this.resolveBucket(options.bucket);
    return this.request<DocumentSummary>(
      'POST',
      `/api/buckets/${encodeURIComponent(bucket)}/documents`,
      {
        ...(options.title === undefined ? {} : {title: options.title}),
        ...(options.key === undefined ? {} : {key: options.key}),
        templateId: options.templateId,
        ...(options.templateVersion === undefined
          ? {}
          : {templateVersion: options.templateVersion}),
        ...(options.locale === undefined ? {} : {locale: options.locale}),
        ...(options.author === undefined ? {} : {author: options.author}),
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

  async getRequirements(
    documentId: string,
  ): Promise<RequirementsProjection> {
    return this.request<RequirementsProjection>(
      'GET',
      `${documentPath(documentId)}/requirements`,
    );
  }

  async approveBlock(
    documentId: string,
    blockId: string,
    options: ApproveBlockOptions,
  ): Promise<Signoff> {
    return this.request<Signoff>(
      'POST',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/approval`,
      {
        decision: options.decision,
        expectedDigest: options.expectedDigest,
        ...(options.reason === undefined ? {} : {reason: options.reason}),
      },
    );
  }

  /**
   * Unlock or re-lock a read-only template block. The route returns the new
   * state and, on a real change, the audit event; a no-op omits the event.
   */
  async setBlockLock(
    documentId: string,
    blockId: string,
    locked: boolean,
    reason?: string,
  ): Promise<BlockLockResponse> {
    return this.request<BlockLockResponse>(
      'POST',
      `${documentPath(documentId)}/blocks/${encodeURIComponent(blockId)}/lock`,
      {
        locked,
        ...(reason === undefined ? {} : {reason}),
      },
    );
  }

  async submitDocument(
    documentId: string,
    expectedManifestDigest: string,
  ): Promise<StatusEvent> {
    return this.request<StatusEvent>(
      'POST',
      `${documentPath(documentId)}/submit`,
      {expectedManifestDigest},
    );
  }

  async acceptDocument(
    documentId: string,
    expectedManifestDigest: string,
    reason?: string,
  ): Promise<StatusEvent> {
    return this.request<StatusEvent>(
      'POST',
      `${documentPath(documentId)}/accept`,
      {
        expectedManifestDigest,
        ...(reason === undefined ? {} : {reason}),
      },
    );
  }

  async returnDocument(
    documentId: string,
    expectedManifestDigest: string,
    reason: string,
  ): Promise<StatusEvent> {
    return this.request<StatusEvent>(
      'POST',
      `${documentPath(documentId)}/return`,
      {expectedManifestDigest, reason},
    );
  }

  async reopenDocument(
    documentId: string,
    reason: string,
  ): Promise<StatusEvent> {
    return this.request<StatusEvent>(
      'POST',
      `${documentPath(documentId)}/reopen`,
      {reason},
    );
  }

  async setCommentBlocking(
    documentId: string,
    threadId: string,
    options: {blocking: boolean; reason?: string},
  ): Promise<CommentThread> {
    const data = await this.request<{thread?: CommentThread}>(
      'POST',
      `${documentPath(documentId)}/comments/${encodeURIComponent(threadId)}/blocking`,
      {
        blocking: options.blocking,
        ...(options.reason === undefined ? {} : {reason: options.reason}),
      },
    );
    if (!data.thread) {
      throw new CollabApiError(
        `Collab API returned no thread for ${documentId} (${threadId}).`,
      );
    }
    return data.thread;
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

  /**
   * Download a document as a `.flowdoc` ZIP archive. Profile and revision
   * come from the FlowDoc response headers, the filename from
   * Content-Disposition (with a `document.flowdoc` fallback).
   */
  async exportFlowdoc(
    documentId: string,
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

    const response = await this.requestRaw(
      'GET',
      `${documentPath(documentId)}/export${query}`,
      { headers: { Accept: 'application/zip' } },
    );

    const bytes = new Uint8Array(await response.arrayBuffer());
    const profileHeader = response.headers.get('x-flowdoc-profile')?.trim();
    const revisionHeader =
      response.headers.get('x-flowdoc-revision')?.trim() ?? '';
    const parsedRevision =
      revisionHeader === '' ? null : Number.parseInt(revisionHeader, 10);
    const filename =
      parseContentDisposition(response.headers.get('content-disposition')) ??
      'document.flowdoc';

    return {
      bytes,
      filename,
      profile: profileHeader || options.profile || 'archive',
      revision:
        parsedRevision !== null && Number.isFinite(parsedRevision)
          ? parsedRevision
          : null,
    };
  }

  /**
   * Upload a `.flowdoc` archive as multipart form data, creating a new
   * document. The bucket routes require a bucket: the explicit argument wins,
   * then the client's configured `COLLAB_BUCKET`; otherwise the request fails
   * before it is made.
   */
  async importFlowdoc(input: FlowdocImportInput): Promise<FlowdocImportResult> {
    const requestedBucket = input.bucket?.trim();
    const bucket =
      requestedBucket === undefined || requestedBucket === ''
        ? this.configuredBucket
        : requestedBucket;
    if (bucket === undefined) {
      throw new CollabApiError(
        'FlowDoc import requires a bucket: pass bucket to this tool or set COLLAB_BUCKET.',
      );
    }

    const form = new FormData();
    form.set(
      'file',
      new Blob([input.bytes], { type: 'application/zip' }),
      'document.flowdoc',
    );
    if (input.key !== undefined && input.key !== '') {
      form.set('key', input.key);
    }
    if (input.title !== undefined && input.title !== '') {
      form.set('title', input.title);
    }
    form.set('mode', input.mode ?? 'new');

    const headers: Record<string, string> = {};
    if (input.idempotencyKey !== undefined && input.idempotencyKey !== '') {
      headers['Idempotency-Key'] = input.idempotencyKey;
    }

    const importPath = `/api/buckets/${encodeURIComponent(bucket)}/documents/import`;
    const response = await this.requestForm(importPath, form, headers);
    const rawBody = await response.text();
    if (rawBody.trim() === '') {
      throw new CollabApiError(
        `Collab API returned an empty body for POST ${importPath}.`,
        { status: response.status, body: rawBody },
      );
    }

    try {
      return JSON.parse(rawBody) as FlowdocImportResult;
    } catch {
      throw new CollabApiError(
        `Collab API returned invalid JSON for POST ${importPath}: ${truncate(rawBody)}`,
        { status: response.status, body: rawBody },
      );
    }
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
   * `Response` so binary downloads and multipart uploads read the body
   * themselves.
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

  /**
   * POST a `FormData` without a JSON Content-Type so the runtime supplies the
   * multipart boundary itself; the body is never JSON-stringified. Extra
   * headers (e.g. `Idempotency-Key`) ride along unchanged.
   */
  private async requestForm(
    path: string,
    form: FormData,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return this.requestRaw('POST', path, { body: form, headers });
  }
}

function documentPath(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}`;
}

const FILENAME_STAR_PATTERN = /filename\*\s*=\s*(?:([^']*)'[^']*')?([^";]+)/i;
const FILENAME_PATTERN = /filename\s*=\s*(?:"([^"]*)"|([^";]+))/i;

/**
 * Extract a safe archive filename from a Content-Disposition header,
 * preferring the RFC 5987 `filename*` value over the plain `filename`.
 * Path components and control characters are stripped so the value can never
 * escape the directory it is written to. Returns null when the header has no
 * usable filename.
 */
export function parseContentDisposition(header: string | null): string | null {
  if (header === null || header === '') {
    return null;
  }

  const star = header.match(FILENAME_STAR_PATTERN)?.[2];
  if (star !== undefined) {
    try {
      const sanitized = sanitizeFilename(decodeURIComponent(star));
      if (sanitized !== null) {
        return sanitized;
      }
    } catch {
      // An undecodable filename* falls through to the plain filename.
    }
  }

  const plain = header.match(FILENAME_PATTERN);
  const candidate = plain?.[1] ?? plain?.[2];
  return candidate === undefined ? null : sanitizeFilename(candidate);
}

function sanitizeFilename(value: string): string | null {
  const withoutControls = value.replace(/[\x00-\x1f\x7f]/g, '');
  const base = withoutControls.split(/[\\/]/).pop() ?? '';
  const trimmed = base.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === '..') {
    return null;
  }
  return trimmed;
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
