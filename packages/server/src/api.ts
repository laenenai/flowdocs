import {randomUUID} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';
import cors from 'cors';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {
  AssetNotFoundError,
  AssetTooLargeError,
  deleteAsset,
  readAsset,
  UnsupportedImageError,
  uploadAsset,
} from './assets.js';
import {getAsset} from './assets-db.js';
import type {AssetVariantName} from './assets-types.js';
import {
  addCommentReply,
  createCommentThread,
  deleteCommentThread,
  listCommentReplyPage,
  listCommentThreadPage,
  setCommentResolved,
} from './comments-db.js';
import {
  getAuthMode,
  hasCapability,
  isDocumentRole,
  requireBucketAdmin,
  requireDocumentAccess,
  resolveScopeAccess,
  type DocumentRole,
  type RequestScope,
} from './auth.js';
import {signDevToken} from './auth-dev.js';
import {
  parseTemplateRoleGrants,
  type TemplateRoleGrants,
  type TreeGrant,
} from './auth-types.js';
import {
  assertNoLegacyTreeGrantAliases,
  parseNodeRoleGrants,
  parseTreeGrants,
  toTreeClaims as selectTreeClaims,
} from './tree/claims.js';
import {
  assertBucketExists,
  createBucket,
  deleteBucket,
  getBucket,
  listBucketDocuments,
  listBuckets,
  lookupDocument,
  parseListQuery,
} from './buckets-db.js';
import {
  createDocumentFromTemplate,
  createDocumentRecord,
  deleteDocumentRecord,
  getDocument,
  getDocumentLocation,
  moveDocumentRecord,
  renameDocument,
} from './db.js';
import {
  scopeContains,
  slugify,
  validateBucketName,
  validateKey,
  validateTokenPrefix,
} from './scope.js';
import {mountApiDocs} from './docs.js';
import {env} from './env.js';
import {mountFlowdocRoutes} from './flowdoc-routes.js';
import {assertDocumentDeleteAllowed} from './tree/delete-policy.js';
import {
  assertGenericDocumentMoveAllowed,
  assertTreeDestinationNamespaceAllowed,
} from './tree/document-move-policy.js';
import {MemoryTreeEventBus, type TreeEventBus} from './tree/event-bus.js';
import {brandTreeRouteHandler} from './tree/route-coverage.js';
import {instantiateTree} from './tree/instantiate.js';
import {mountTreeEventStream} from './tree/event-stream.js';
import type {TreeEventHub} from './tree/event-hub.js';
import {mountTreeRoutes} from './tree/routes.js';
import {mountPrivacyRoutes} from './tree/privacy-routes.js';
import {sharedRateLimiter, type SharedRateLimiter} from './distributed-rate-limit.js';
import {boundedDocumentSearch, boundedSearchQuery} from './search.js';
import {operationalLog} from './observability.js';
import {assertSafeMetricLabels} from './metrics.js';
import {isTreeContainer, isTreeContentDocument, loadFilteredTree} from './tree/tree-db.js';
import {getVersion, listVersions} from './history-db.js';
import type {HistoryRecorder} from './history.js';
import type {InstanceState} from './instance.js';
import {getInstanceState} from './instance.js';
import {metrics, metricsHandler} from './metrics.js';
import {
  createRateLimitMiddleware,
  createTokenBucket,
  requestClientKey,
} from './rate-limit.js';
import {
  deleteBlock,
  exportDocumentMarkdown,
  importDocumentMarkdown,
  insertBlocks,
  listBlocks,
  markdownFromYState,
  readBlockMarkdown,
  replaceBlockMarkdown,
  restoreDocumentFromJSON,
} from './markdown.js';
import type {Readiness, ReadinessResult} from './readiness.js';
import {createInitialState, readStateAsJSON} from './seed.js';
import {
  requireBlockAccess,
  requireThreadAccess,
  threadAllows,
} from './templates/access.js';
import {getTemplate} from './templates/db.js';
import {verifyDefaultTreeTemplate} from './templates/default-tree.js';
import {buildTemplateState} from './templates/instantiate.js';
import {mountTemplateRoutes} from './templates/routes.js';
import {assertDocumentTemplateManifest, type TemplateRecord} from './templates/types.js';
import {parseTemplateManifest} from './templates/validate.js';
import {deleteTranslation, getTranslation, listTranslations} from './translation-db.js';
import {translateDocument} from './translation.js';
import {
  AccessDeniedError,
  HttpError,
  KeyAlreadyExistsError,
  NoSuchBucketError,
  NoSuchKeyError,
  type DocumentSummary,
} from './types.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LANGUAGE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return brandTreeRouteHandler((req, res, next) => {
    handler(req, res, next).catch(next);
  });
}

const REQUEST_ID_HEADER = 'x-request-id';
// A request id is echoed into responses and written into logs, so only a
// bounded, injection-safe shape is trusted from the client. Anything else
// is replaced with a generated id.
const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/** A request carrying its resolved identity, for handlers and logs. */
export type RequestWithId = Request & {requestId: string};

/**
 * Request identity: echoes a well-formed incoming `X-Request-Id` or
 * generates one, and always stamps it on the response so a client can
 * quote the id when reporting a failure.
 */
export function requestIdHandler(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const incoming = req.header(REQUEST_ID_HEADER);
  const id =
    typeof incoming === 'string' && REQUEST_ID_RE.test(incoming)
      ? incoming
      : randomUUID();
  res.setHeader('X-Request-Id', id);
  (req as RequestWithId).requestId = id;
  next();
}

/** The matched route pattern, or `unmatched` — never a raw path. */
function routePattern(req: Request): string {
  const path = (req as {route?: {path?: unknown}}).route?.path;
  if (path === undefined) {
    return 'unmatched';
  }
  // Route patterns are fixed by the code, so the label set is bounded;
  // a raw path would carry document ids and grow without limit.
  return `${req.baseUrl}${String(path)}`;
}

/**
 * Records the request duration on `flowdoc_http_request_seconds` when the
 * response finishes, labeled by method, matched route pattern, and status.
 */
export function httpRequestMetrics(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const done = metrics.httpRequestSeconds.startTimer();
  res.on('finish', () => {
    const labels = {
      method: req.method,
      route: routePattern(req),
      status: String(res.statusCode),
    };
    assertSafeMetricLabels(labels);
    done(labels);
  });
  next();
}

/**
 * Fails closed for routes that host a live Hocuspocus room (Markdown
 * export/import, block access, restore, translation). They share the
 * WebSocket readiness contract: while Redis is down or the heartbeat fence
 * has tripped, an instance must not open rooms or it would fork document
 * state, so these routes answer with a retryable 503 instead. Read-only
 * routes backed by Postgres (metadata, comments, history list, archived
 * snapshots) stay available.
 *
 * Without an injected readiness object (legacy callers and tests) requests
 * pass through, the same default as `/api/ready`.
 */
export function requireCollaborationReady(
  readiness: Readiness | undefined,
): RequestHandler {
  return (_req, _res, next) => {
    if (!readiness) {
      next();
      return;
    }
    readiness
      .websocket()
      // A probe that itself breaks counts as not ready, mirroring the
      // `probe()` semantics in readiness.ts: the gate fails closed.
      .catch(() => ({checks: {}, ready: false} satisfies ReadinessResult))
      .then((result) => {
        if (result.ready) {
          next();
          return;
        }
        next(
          new HttpError(
            503,
            'Collaboration is temporarily unavailable',
            'CollaborationUnavailable',
          ),
        );
      });
  };
}

function isBodyTooLarge(error: unknown): boolean {
  const candidate = error as {status?: number; type?: string};
  return (
    candidate?.status === 413 || candidate?.type === 'entity.too.large'
  );
}

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string') {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return value;
}

function readCursor(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,8})$/.test(value)) {
    throw new HttpError(400,'Invalid pagination cursor','CommentCursorInvalid');
  }
  return Number(value);
}

async function abortableRequest<T>(req: Request,res: Response,work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted',abort);
  res.once('close',abort);
  try {
    return await work(controller.signal);
  } finally {
    req.removeListener('aborted',abort);
    res.removeListener('close',abort);
  }
}

function requireVersionId(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'Invalid version id');
  }
  return id;
}

function requireUuid(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new HttpError(400, 'Invalid document id');
  }
  return id;
}

function requireAssetId(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new HttpError(400, 'Invalid asset id');
  }
  return id;
}

const ASSET_VARIANTS = new Set<AssetVariantName>(['thumb', 'medium', 'full']);

function readAssetVariant(value: unknown): AssetVariantName {
  if (value === undefined) {
    return 'full';
  }
  if (typeof value !== 'string' || !ASSET_VARIANTS.has(value as AssetVariantName)) {
    throw new HttpError(400, 'variant must be one of thumb, medium, full');
  }
  return value as AssetVariantName;
}

function requireLanguage(value: string): string {
  if (!LANGUAGE_RE.test(value)) {
    throw new HttpError(400, 'Invalid language');
  }
  return value;
}

function readSourceLanguage(value: unknown): string {
  if (value === undefined) {
    return 'en';
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'sourceLanguage must be a string');
  }
  return requireLanguage(value);
}

function readTitle(value: unknown, fallback = 'Untitled document'): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'title must be a string');
  }
  const title = value.trim();
  if (title.length < 1 || title.length > 200) {
    throw new HttpError(400, 'title must be 1-200 characters');
  }
  return title;
}

function readMarkdown(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'markdown must be a string');
  }
  return value;
}

function readOptionalBlockId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'afterBlockId must be a string');
  }
  return value;
}

function readCommentText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length === 0 || text.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters`);
  }
  return text;
}

/** Image threads may omit or send an empty quote; text threads may not. */
function readOptionalCommentText(
  value: unknown,
  field: string,
  max: number,
): string {
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length > max) {
    throw new HttpError(400, `${field} must be at most ${max} characters`);
  }
  return text;
}

type ImageAnchorInput = {
  assetId: string;
  x: number;
  y: number;
};

function readCoordinate(value: unknown, field: 'x' | 'y'): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new HttpError(
      400,
      `${field} must be a finite number between 0 and 1`,
    );
  }
  return value;
}

/**
 * All three fields must appear together. Returns `undefined` for a legacy
 * text thread.
 */
function readImageAnchor(body: {
  assetId?: unknown;
  x?: unknown;
  y?: unknown;
} | undefined): ImageAnchorInput | undefined {
  const hasAssetId = body?.assetId !== undefined;
  const hasX = body?.x !== undefined;
  const hasY = body?.y !== undefined;
  if (!hasAssetId && !hasX && !hasY) {
    return undefined;
  }
  if (!hasAssetId || !hasX || !hasY) {
    throw new HttpError(400, 'assetId, x, and y must be supplied together');
  }
  if (typeof body?.assetId !== 'string') {
    throw new HttpError(400, 'Invalid asset id');
  }
  return {
    assetId: requireAssetId(body.assetId),
    x: readCoordinate(body.x, 'x'),
    y: readCoordinate(body.y, 'y'),
  };
}

function readCommentId(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return randomUUID();
  }
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(value)
  ) {
    throw new HttpError(400, 'Invalid comment id');
  }
  return value;
}

function readBlockAssociation(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'blockId must be a string');
  }
  return value;
}

function requireCommentId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, 'Invalid comment id');
  }
  return value;
}

function readDocumentRole(value: unknown): DocumentRole {
  if (!isDocumentRole(value)) {
    throw new HttpError(
      400,
      'role must be one of viewer, commenter, editor, reviewer, owner',
    );
  }
  return value;
}

function readOptionalName(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'name must be a string');
  }
  const name = value.trim();
  if (name === '' || name.length > 80) {
    throw new HttpError(400, 'name must be 1-80 characters');
  }
  return name;
}

/**
 * Validates the host-shaped section-role claim before signing a dev token. The
 * real issuer is responsible for this shape in production; the route mirrors
 * it so the showcase exercises the same limits and failure modes.
 */
function readOptionalTemplateRoles(
  value: unknown,
): TemplateRoleGrants | undefined {
  try {
    return parseTemplateRoleGrants(value);
  } catch {
    throw new HttpError(
      400,
      'templateRoles must map template ids to lowercase role keys',
    );
  }
}

function assertCanonicalDevGrantClaims(body: unknown): void {
  try {
    assertNoLegacyTreeGrantAliases(body);
  } catch {
    throw new HttpError(400, 'Legacy scoped-tree grant aliases are not supported');
  }
}

function readOptionalTreeGrants(value: unknown): TreeGrant[] | undefined {
  try {
    return parseTreeGrants(value);
  } catch {
    throw new HttpError(400, 'Invalid canonical treeGrants');
  }
}

function readOptionalNodeRoles(
  value: unknown,
): Record<string, string[]> | undefined {
  try {
    return parseNodeRoleGrants(value);
  } catch {
    throw new HttpError(400, 'Invalid nodeRoles');
  }
}

function readOptionalTemplateId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'templateId must be a string');
  }
  const templateId = value.trim();
  if (templateId === '' || templateId.length > 128) {
    throw new HttpError(400, 'templateId must be 1-128 characters');
  }
  return templateId;
}

function readOptionalTemplateVersion(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'templateVersion must be a string');
  }
  const version = value.trim();
  if (version === '' || version.length > 64) {
    throw new HttpError(400, 'templateVersion must be 1-64 characters');
  }
  return version;
}

function invalidTemplateReference(message: string): never {
  throw new HttpError(422, message, 'TreeTemplateReferenceInvalid');
}

function readPlacementSelection(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry === '')) {
    invalidTemplateReference('Placement selections must be arrays of non-empty placement keys');
  }
  return value as string[];
}

function readOptionalLocale(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || !LANGUAGE_RE.test(value)) {
    throw new HttpError(400, 'locale must be a language tag');
  }
  return value;
}

/**
 * A service-token template create happens on behalf of a person. The actor is
 * recorded because the self-approval check would otherwise compare against
 * the synthetic service account.
 */
function readServiceAuthor(value: unknown): {id: string; name: string} {
  if (typeof value !== 'object' || value === null) {
    throw new HttpError(
      422,
      'author is required when creating from a template with the service token',
      'AuthorRequired',
    );
  }
  const candidate = value as {id?: unknown; name?: unknown};
  if (typeof candidate.id !== 'string') {
    throw new HttpError(422, 'author.id must be a string', 'AuthorRequired');
  }
  if (typeof candidate.name !== 'string') {
    throw new HttpError(422, 'author.name must be a string', 'AuthorRequired');
  }
  const id = candidate.id.trim();
  const name = candidate.name.trim();
  if (id === '' || id.length > 128) {
    throw new HttpError(
      422,
      'author.id must be 1-128 characters',
      'AuthorRequired',
    );
  }
  if (name === '' || name.length > 80) {
    throw new HttpError(
      422,
      'author.name must be 1-80 characters',
      'AuthorRequired',
    );
  }
  return {id, name};
}
export type ApiOptions = {
  rateLimiter?: SharedRateLimiter;
  readiness?: Readiness;
  instance?: InstanceState;
  treeBus?: TreeEventBus;
  /** Required to mount the tab-scoped `/api/events` stream. */
  treeHub?: TreeEventHub;
};

function sharedRouteLimit(
  bucket: 'comment' | 'search',limit: number,limiter: SharedRateLimiter,
): RequestHandler {
  return (req,res,next) => {
    void (async () => {
      let principal = `anonymous:${requestClientKey(req)}`;
      try {
        principal = (await resolveScopeAccess(req)).actor.id;
      } catch {
        // Rate limiting is not an alternate ACL gate. The route's established
        // guard returns the same denial it returned before this middleware.
      }
      const allowed = await limiter.take({bucket,principal,documentId: pathParam(req,'id'),limit});
      if (!allowed) {
        res.setHeader('Retry-After','1');
        res.status(429).json({code: 'TooManyRequests',error: 'Too many requests'});
        return;
      }
      next();
    })().catch(next);
  };
}

export function createApi(
  hocuspocus: Hocuspocus,
  history: HistoryRecorder,
  options: ApiOptions = {},
): express.Express {
  const app = express();
  const treeBus = options.treeBus ?? new MemoryTreeEventBus();
  app.use(
    cors({
      origin: env.CORS_ORIGIN,
      credentials: false,
    }),
  );
  // Request identity first, before anything can fail: every response —
  // including body-parse errors — carries the id the client can quote.
  app.use(requestIdHandler);
  // Duration tracking runs before the body parser too, so parse time is
  // included and parse errors are recorded (as `unmatched` routes).
  app.use(httpRequestMetrics);
  // Dev minting has a tighter envelope than ordinary JSON. Registering it
  // first makes body-parser skip this route in the generic 1 MiB parser below.
  if (getAuthMode() === 'dev') app.use('/api/dev/token', express.json({limit: '16kb'}));
  app.use(express.json({limit: '1mb'}));

  // Operational metrics. Intentionally unauthenticated: the endpoint is
  // private-network only, and the deployment's ingress must never expose
  // /metrics publicly (plan ruling R5). Mounted before the API limiter so
  // a scrape of a busy instance can never be refused.
  app.get('/metrics', metricsHandler);

  // In-memory per-instance rate limits. The ingress remains the primary
  // distributed limiter; these buckets are the instance's own backstop.
  // Every /api request costs its client one token, and an authentication
  // failure (401) costs 24 more, so a brute-forcing client locks itself
  // out after ~20 failures while a legitimate client never notices.
  app.use(
    '/api',
    createRateLimitMiddleware({
      bucket: createTokenBucket({capacity: 600, refillPerSecond: 100}),
      penaltyStatuses: [401],
      penaltyCount: 24,
    }),
  );

  // Expensive endpoints — they open a live Hocuspocus room or call the
  // external translation API. A stricter per-client budget here protects
  // the instance even when the ingress is permissive.
  const expensiveEndpointLimiter = createRateLimitMiddleware({
    bucket: createTokenBucket({capacity: 10, refillPerSecond: 1}),
  });
  const limiter = options.rateLimiter ?? sharedRateLimiter();
  const commentRateLimit = sharedRouteLimit('comment',30,limiter);
  const searchRateLimit = sharedRouteLimit('search',60,limiter);

  mountApiDocs(app);

  // Every route that opens a live Hocuspocus room mounts this first: while
  // collaboration readiness is false the room cannot be hosted safely, so
  // the request fails closed with a retryable 503.
  const collaborationReady = requireCollaborationReady(options.readiness);

  function requireScopeCapability(
    scope: RequestScope,
    capability: 'read' | 'write',
  ): void {
    if (!scope.admin && !hasCapability(scope.role, capability)) {
      throw new HttpError(403, 'Insufficient permissions');
    }
  }

  async function visibleCollectionDocuments(
    scope: RequestScope,
    documents: DocumentSummary[],
  ): Promise<DocumentSummary[]> {
    const visible: DocumentSummary[] = [];
    for (const document of documents) {
      let container: boolean;
      try {
        container = await isTreeContainer(document.id);
      } catch (error) {
        // Before tree tables exist no current tree projection can exist. This
        // is not a grant/loader fallback for an existing confidential tree.
        if ((error as {code?: string}).code !== '42P01') throw error;
        container = false;
      }
      if (!container) {
        visible.push(document);
        continue;
      }
      if (scope.claims === undefined) continue;
      const selected = selectTreeClaims(scope.claims, {
        treeId: document.id,
        bucket: document.bucket,
        key: document.key,
      });
      if (selected === null) continue;
      const snapshot = await loadFilteredTree({
        documentId: document.id,
        claims: selected,
        accessClaims: scope.claims,
      });
      if (snapshot !== null && snapshot.rootId !== null) visible.push(document);
    }
    return visible;
  }

  function scopedKey(prefix: string, title: string): string {
    const base = `${prefix}${slugify(title)}`;
    return validateKey(base);
  }

  function nextGeneratedKey(base: string, suffix: number): string {
    return validateKey(`${base}-${suffix}`);
  }

  async function resolveTemplateForCreate(
    templateId: string,
    templateVersion: string,
    bucket: string,
  ): Promise<TemplateRecord> {
    const template = await getTemplate(templateId, templateVersion, {bucket});
    if (template === null) {
      throw new HttpError(404, 'Template not found', 'TemplateNotFound');
    }
    return template;
  }

  async function createScopedDocument(
    req: Request,
    scope: RequestScope,
    bucket: string,
  ) {
    requireScopeCapability(scope, 'write');
    const title = readTitle(req.body?.title);

    const templateId = readOptionalTemplateId(req.body?.templateId);
    const templateVersion = readOptionalTemplateVersion(
      req.body?.templateVersion,
    );
    const kind = req.body?.kind as unknown;
    if (kind !== undefined && kind !== 'tree') {
      invalidTemplateReference('kind must be tree when supplied');
    }
    if (templateId !== undefined && templateVersion === undefined) {
      throw new HttpError(
        422,
        'templateVersion is required whenever templateId is supplied',
        'TreeTemplateVersionRequired',
      );
    }
    if (templateId === undefined && templateVersion !== undefined) {
      invalidTemplateReference('templateVersion requires templateId');
    }
    if (
      templateVersion !== undefined &&
      !/^\d+\.\d+\.\d+$/.test(templateVersion)
    ) {
      invalidTemplateReference('templateVersion must be exact SemVer');
    }
    const includePlacements = readPlacementSelection(req.body?.includePlacements);
    const excludePlacements = readPlacementSelection(req.body?.excludePlacements);
    let template = templateId === undefined
      ? null
      : await resolveTemplateForCreate(templateId, templateVersion!, bucket);
    const explicitTree = template?.manifest.schema === 3;
    const treeRequested = kind === 'tree' || explicitTree;
    if (kind === 'tree' && template !== null && !explicitTree) {
      invalidTemplateReference('A document template cannot create a tree');
    }
    if (!treeRequested && (includePlacements !== undefined || excludePlacements !== undefined)) {
      invalidTemplateReference('Placement selections are valid only for tree creation');
    }
    if (treeRequested && template === null) {
      template = await verifyDefaultTreeTemplate({ref: env.defaultTreeTemplate});
    }
    const author = scope.service && (templateId !== undefined || treeRequested)
      ? readServiceAuthor(req.body?.author)
      : {id: scope.actor.id, name: scope.actor.name};
    const locale = readOptionalLocale(req.body?.locale);
    const templateManifest = treeRequested || template === null
      ? null
      : assertDocumentTemplateManifest(parseTemplateManifest(template.manifest));

    const explicitKey =
      req.body?.key === undefined ? undefined : validateKey(req.body.key);
    if (
      explicitKey !== undefined &&
      !scopeContains(scope, {bucket, key: explicitKey})
    ) {
      throw new AccessDeniedError('Key is outside the token scope');
    }

    let key = explicitKey ?? scopedKey(scope.prefix, title);
    assertTreeDestinationNamespaceAllowed(key);
    let suffix = 1;
    if (explicitKey === undefined) {
      while ((await lookupDocument(bucket, key)) !== null) {
        suffix += 1;
        if (suffix > 100) {
          throw new KeyAlreadyExistsError(
            'Could not allocate a unique key from the title',
          );
        }
        key = nextGeneratedKey(scopedKey(scope.prefix, title), suffix);
      }
    }

    for (let attempt = 0; attempt < 100; attempt += 1) {
      const id = randomUUID();
      try {
        let state: Uint8Array;
        let document: DocumentSummary;
        if (treeRequested && template !== null) {
          return await instantiateTree({
            id,
            bucket,
            key,
            title,
            owner: author,
            actor: scope.actor,
            template,
            locale,
            includePlacements,
            excludePlacements,
            bus: treeBus,
          });
        }
        if (template !== null && templateManifest !== null) {
          const built = buildTemplateState(templateManifest, locale);
          state = built.state;
          document = await createDocumentFromTemplate({
            id,
            bucket,
            key,
            title,
            state,
            template,
            sections: built.sections,
            blocks: built.blocks,
            createdBy: author.id,
            createdByName: author.name,
          });
        } else {
          state = createInitialState();
          document = await createDocumentRecord(
            id,
            bucket,
            key,
            title,
            state,
          );
        }
        await history.recordCreated(id, state, scope.actor);
        return document;
      } catch (error) {
        if (explicitKey !== undefined) {
          throw error;
        }
        if (!(error instanceof KeyAlreadyExistsError)) {
          throw error;
        }
        suffix += 1;
        key = nextGeneratedKey(scopedKey(scope.prefix, title), suffix);
      }
    }
    throw new KeyAlreadyExistsError('Could not allocate a unique key');
  }

  app.get(
    '/api/health',
    asyncRoute(async (_req, res) => {
      // Liveness only: no dependency checks, so a restart is not masked by
      // an otherwise healthy process. Readiness is reported by /api/ready.
      res.json({ok: true});
    }),
  );

  app.get(
    '/api/ready',
    asyncRoute(async (_req, res) => {
      // Without a readiness object (legacy callers and tests) the API
      // reports ready so the route keeps a usable default.
      const result: ReadinessResult = options.readiness
        ? await options.readiness.api()
        : {ready: true, checks: {}};
      res.status(result.ready ? 200 : 503).json(result);
    }),
  );

  app.get(
    '/api/auth/config',
    asyncRoute(async (_req, res) => {
      // Public, non-secret configuration used by the sandbox to decide
      // whether it should request a dev token.
      res.json({mode: getAuthMode()});
    }),
  );

  if (getAuthMode() === 'dev') {
    app.post(
      '/api/dev/token',
      asyncRoute(async (req, res) => {
        assertCanonicalDevGrantClaims(req.body);
        const role = readDocumentRole(req.body?.role);
        const name = readOptionalName(req.body?.name);
        const templateRoles = readOptionalTemplateRoles(req.body?.templateRoles);
        const treeGrants = readOptionalTreeGrants(req.body?.treeGrants);
        const nodeRoles = readOptionalNodeRoles(req.body?.nodeRoles);
        const hasDocument = req.body?.documentId !== undefined;
        const hasScope =
          req.body?.bucket !== undefined || req.body?.prefix !== undefined;
        if (hasDocument && hasScope) {
          throw new HttpError(
            400,
            'Provide either documentId or bucket/prefix, not both',
          );
        }

        if (hasDocument) {
          const documentId = requireUuid(req.body.documentId);
          const location = await getDocumentLocation(documentId);
          if (location === null) {
            throw new HttpError(404, 'Document not found', 'NoSuchKey');
          }
          const slash = location.key.lastIndexOf('/');
          const prefix = slash === -1 ? '' : location.key.slice(0, slash + 1);
          const token = await signDevToken({
            bucket: location.bucket,
            documentId,
            name,
            prefix,
            role,
            ...(templateRoles === undefined ? {} : {templateRoles}),
            ...(treeGrants === undefined ? {} : {treeGrants}),
            ...(nodeRoles === undefined ? {} : {nodeRoles}),
          });
          const allowed = await sharedRateLimiter().take({
            bucket: 'mint', principal: requestClientKey(req), limit: 10,
          });
          if (!allowed) throw new HttpError(429, 'Too many requests', 'TooManyRequests');
          res.json({token});
          return;
        }

        if (req.body?.bucket === undefined) {
          throw new HttpError(
            400,
            'Provide documentId or bucket/prefix',
          );
        }
        const bucket = validateBucketName(req.body.bucket);
        const prefix = validateTokenPrefix(req.body?.prefix ?? '');
        const token = await signDevToken({
          bucket,
          name,
          prefix,
          role,
          ...(templateRoles === undefined ? {} : {templateRoles}),
          ...(treeGrants === undefined ? {} : {treeGrants}),
          ...(nodeRoles === undefined ? {} : {nodeRoles}),
        });
        const allowed = await sharedRateLimiter().take({
          bucket: 'mint', principal: requestClientKey(req), limit: 10,
        });
        if (!allowed) throw new HttpError(429, 'Too many requests', 'TooManyRequests');
        res.json({token});
      }),
    );
  }

  // Canonical bucket surface -------------------------------------------------

  app.get(
    '/api/buckets',
    asyncRoute(async (req, res) => {
      const scope = await resolveScopeAccess(req);
      if (scope.admin) {
        res.json({buckets: await listBuckets()});
        return;
      }
      const bucket = await getBucket(scope.bucket);
      res.json({buckets: bucket === null ? [] : [bucket]});
    }),
  );

  app.post(
    '/api/buckets',
    asyncRoute(async (req, res) => {
      const scope = await requireBucketAdmin(req);
      const name = validateBucketName(req.body?.name);
      const displayName =
        req.body?.displayName === undefined
          ? undefined
          : readTitle(req.body.displayName, 'Untitled bucket');
      res.status(201).json({
        bucket: await createBucket(name, displayName, scope.actor),
      });
    }),
  );

  app.get(
    '/api/buckets/:bucket/documents/lookup',
    asyncRoute(async (req, res) => {
      const bucket = validateBucketName(pathParam(req, 'bucket'));
      const scope = await resolveScopeAccess(req, bucket);
      const rawKey = req.query.key;
      if (typeof rawKey !== 'string') {
        throw new HttpError(400, 'key is required', 'InvalidKey');
      }
      const key = validateKey(rawKey);
      if (key.startsWith('.flowdoc-tree/')) throw new NoSuchKeyError();
      assertBucketExists(await getBucket(bucket));
      requireScopeCapability(scope, 'read');
      if (!scopeContains(scope, {bucket, key})) {
        throw new NoSuchKeyError();
      }
      const document = await lookupDocument(bucket, key);
      if (document === null) {
        throw new NoSuchKeyError();
      }
      const [visible] = await visibleCollectionDocuments(scope, [document]);
      if (visible === undefined) throw new NoSuchKeyError();
      res.json(visible);
    }),
  );

  app.get(
    '/api/buckets/:bucket/documents',
    asyncRoute(async (req, res) => {
      const bucket = validateBucketName(pathParam(req, 'bucket'));
      const scope = await resolveScopeAccess(req, bucket);
      assertBucketExists(await getBucket(bucket));
      requireScopeCapability(scope, 'read');
      const query = parseListQuery(req.query, scope);
      const page = await listBucketDocuments(scope, bucket, query);
      res.json({
        ...page,
        documents: await visibleCollectionDocuments(scope, page.documents),
      });
    }),
  );

  app.post(
    '/api/buckets/:bucket/documents',
    asyncRoute(async (req, res) => {
      const bucket = validateBucketName(pathParam(req, 'bucket'));
      const scope = await resolveScopeAccess(req, bucket);
      assertBucketExists(await getBucket(bucket));
      res.status(201).json(await createScopedDocument(req, scope, bucket));
    }),
  );

  app.get(
    '/api/buckets/:bucket',
    asyncRoute(async (req, res) => {
      const bucketName = validateBucketName(pathParam(req, 'bucket'));
      const scope = await resolveScopeAccess(req);
      if (!scope.admin && scope.bucket !== bucketName) {
        throw new NoSuchBucketError();
      }
      const bucket = await getBucket(bucketName);
      assertBucketExists(bucket);
      res.json({bucket});
    }),
  );

  app.delete(
    '/api/buckets/:bucket',
    asyncRoute(async (req, res) => {
      await requireBucketAdmin(req);
      const bucket = validateBucketName(pathParam(req, 'bucket'));
      await deleteBucket(bucket);
      res.status(204).end();
    }),
  );

  // Deprecated flat aliases. They use the caller's scope and never cross a
  // bucket on their own; `?bucket=` is only meaningful for the service token
  // or the dev wildcard.
  if (!env.AUTH_DISABLE_COLLECTION_ROUTES) {
    app.get(
      '/api/documents',
      asyncRoute(async (req, res) => {
        const requested =
          req.query.bucket === undefined
            ? undefined
            : validateBucketName(req.query.bucket);
        const scope = await resolveScopeAccess(req, requested);
        assertBucketExists(await getBucket(scope.bucket));
        requireScopeCapability(scope, 'read');
        const page = await listBucketDocuments(scope, scope.bucket, {
          maxKeys: 1000,
          prefix: scope.prefix,
          sort: 'updated',
        });
        res.json({
          documents: await visibleCollectionDocuments(scope, page.documents),
        });
      }),
    );

    app.post(
      '/api/documents',
      asyncRoute(async (req, res) => {
        const requested =
          req.query.bucket === undefined
            ? undefined
            : validateBucketName(req.query.bucket);
        const scope = await resolveScopeAccess(req, requested);
        assertBucketExists(await getBucket(scope.bucket));
        res
          .status(201)
          .json(await createScopedDocument(req, scope, scope.bucket));
      }),
    );
  }

  app.post(
    '/api/documents/:id/move',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const scope = await resolveScopeAccess(req);
      const source = await getDocumentLocation(id);
      if (source === null || (!scope.admin && !scopeContains(scope, source))) {
        throw new NoSuchKeyError();
      }
      if (!scope.admin) {
        if (!hasCapability(scope.role, 'owner')) {
          throw new HttpError(403, 'Insufficient permissions');
        }
      }

      const hasBucket = req.body?.bucket !== undefined;
      const hasKey = req.body?.key !== undefined;
      if (!hasBucket && !hasKey) {
        throw new HttpError(400, 'bucket or key is required');
      }
      const destination = {
        bucket: hasBucket
          ? validateBucketName(req.body.bucket)
          : source.bucket,
        key: hasKey ? validateKey(req.body.key) : source.key,
      };
      if (
        !scope.admin &&
        !scopeContains(scope, destination)
      ) {
        throw new AccessDeniedError('Destination is outside the token scope');
      }
      assertBucketExists(await getBucket(destination.bucket));
      await assertGenericDocumentMoveAllowed({
        req,
        sourceDocumentId: id,
        destinationBucket: destination.bucket,
        destinationKey: destination.key,
      });

      if (
        destination.bucket === source.bucket &&
        destination.key === source.key
      ) {
        const current = await getDocument(id);
        if (current === null) {
          throw new NoSuchKeyError();
        }
        res.json(current);
        return;
      }

      const document = await moveDocumentRecord(
        id,
        source,
        destination,
        scope.actor,
      );
      hocuspocus.closeConnections(id);
      res.json(document);
    }),
  );

  app.get(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const document = await getDocument(id);
      if (!document) {
        throw new HttpError(404, 'Document not found');
      }
      res.json(document);
    }),
  );

  // The role the caller's token grants on this document. The web page uses
  // it to decide whether to offer the history and restore surfaces, which
  // are owner-only.
  app.get(
    '/api/documents/:id/access',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'read');
      res.json({role: claims.role});
    }),
  );

  app.patch(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'owner');
      if (typeof req.body?.title !== 'string') {
        throw new HttpError(400, 'title is required');
      }
      const title = readTitle(req.body.title);
      const document = await renameDocument(id, title);
      if (!document) {
        throw new HttpError(404, 'Document not found');
      }
      res.json(document);
    }),
  );

  app.delete(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'owner');
      await assertDocumentDeleteAllowed(id, {
        isTreeContainer,
        isTreeContentDocument,
      });
      hocuspocus.closeConnections(id);
      const deleted = await deleteDocumentRecord(id);
      if (!deleted) {
        throw new HttpError(404, 'Document not found');
      }
      res.status(204).end();
    }),
  );

  app.post(
    '/api/documents/:id/assets',
    express.raw({type: '*/*', limit: env.ASSET_MAX_BYTES}),
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      if (!Buffer.isBuffer(req.body)) {
        throw new UnsupportedImageError('Image body is required');
      }
      const asset = await uploadAsset(id, req.body, claims.actor.id);
      res.status(201).json({asset});
    }),
  );

  app.get(
    '/api/documents/:id/assets/:assetId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      await requireDocumentAccess(req, id, 'read');
      const variant = readAssetVariant(req.query.variant);
      const asset = await readAsset(id, assetId, variant);
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Content-Length', String(asset.bytes.length));
      res.setHeader('ETag', `"${asset.sha256}"`);
      res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).end(asset.bytes);
    }),
  );

  app.delete(
    '/api/documents/:id/assets/:assetId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      await requireDocumentAccess(req, id, 'write');
      await deleteAsset(id, assetId);
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/markdown',
    expensiveEndpointLimiter,
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({markdown: await exportDocumentMarkdown(hocuspocus, id)});
    }),
  );

  app.put(
    '/api/documents/:id/markdown',
    expensiveEndpointLimiter,
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      await importDocumentMarkdown(
        hocuspocus,
        id,
        readMarkdown(req.body?.markdown),
        claims.actor,
      );
      res.json({ok: true});
    }),
  );

  app.get(
    '/api/documents/:id/blocks',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({blocks: await listBlocks(hocuspocus, id)});
    }),
  );

  app.get(
    '/api/documents/:id/blocks/:blockId',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const blocks = await listBlocks(hocuspocus, id);
      const block = blocks.find((candidate) => candidate.id === pathParam(req, 'blockId'));
      if (!block) {
        throw new HttpError(404, 'Block not found');
      }
      res.json({block});
    }),
  );

  app.get(
    '/api/documents/:id/blocks/:blockId/markdown',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({
        blockId: pathParam(req, 'blockId'),
        markdown: await readBlockMarkdown(hocuspocus, id, pathParam(req, 'blockId')),
      });
    }),
  );

  app.put(
    '/api/documents/:id/blocks/:blockId/markdown',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const blockId = pathParam(req, 'blockId');
      const access = await requireBlockAccess(
        req,
        hocuspocus,
        id,
        blockId,
        'write',
      );
      await replaceBlockMarkdown(
        hocuspocus,
        id,
        blockId,
        readMarkdown(req.body?.markdown),
        access.claims.actor,
      );
      res.json({blockId});
    }),
  );

  app.post(
    '/api/documents/:id/blocks',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const afterBlockId = readOptionalBlockId(req.body?.afterBlockId);
      // An insert after a block is a write inside that block's live section.
      // Appending without a target stays a whole-document write.
      const claims =
        afterBlockId === undefined
          ? await requireDocumentAccess(req, id, 'write')
          : (
              await requireBlockAccess(
                req,
                hocuspocus,
                id,
                afterBlockId,
                'write',
              )
            ).claims;
      const result = await insertBlocks(
        hocuspocus,
        id,
        readMarkdown(req.body?.markdown),
        afterBlockId,
        claims.actor,
      );
      res.status(201).json(result);
    }),
  );

  app.delete(
    '/api/documents/:id/blocks/:blockId',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const access = await requireBlockAccess(
        req,
        hocuspocus,
        id,
        pathParam(req, 'blockId'),
        'write',
      );
      await deleteBlock(
        hocuspocus,
        id,
        pathParam(req, 'blockId'),
        access.claims.actor,
      );
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/translations',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({translations: await listTranslations(id)});
    }),
  );

  app.get(
    '/api/documents/:id/translations/:language',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      await requireDocumentAccess(req, id, 'read');
      const translation = await getTranslation(id, language);
      if (!translation) {
        throw new HttpError(404, 'Translation not found');
      }
      res.json({translation});
    }),
  );

  app.post(
    '/api/documents/:id/translations/:language',
    expensiveEndpointLimiter,
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      const sourceLanguage = readSourceLanguage(req.body?.sourceLanguage);
      await requireDocumentAccess(req, id, 'write');
      res.json({
        translation: await translateDocument(
          hocuspocus,
          id,
          language,
          sourceLanguage,
        ),
      });
    }),
  );

  app.delete(
    '/api/documents/:id/translations/:language',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      await requireDocumentAccess(req, id, 'write');
      await deleteTranslation(id, language);
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/search',
    searchRateLimit,
    asyncRoute(async (req,res) => {
      const id = requireUuid(pathParam(req,'id'));
      await requireDocumentAccess(req, id, 'read');
      // Declared budgets: 512 normalized query bytes, 2 MiB scanned, 1 MiB
      // projected result, and a two-second cooperative deadline. The response
      // keeps its `{matches}` shape and the 100-match cap; an oversized result
      // is truncated at a whole-match boundary (a lone oversized match is a
      // closed error) rather than returning a misleading empty list.
      const query = boundedSearchQuery(req.query.q);
      const blocks = await listBlocks(hocuspocus,id);
      const matches = await abortableRequest(req,res,(signal) =>
        boundedDocumentSearch(blocks, query, {signal}));
      res.json({matches});
    }),
  );

  app.get(
    '/api/documents/:id/comments',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const page = await abortableRequest(req,res,(signal) => listCommentThreadPage(id,readCursor(req.query.cursor),{signal}));
      res.json({threads: page.items,nextCursor: page.nextCursor});
    }),
  );

  app.post(
    '/api/documents/:id/comments',
    commentRateLimit,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const blockId = readBlockAssociation(req.body?.blockId);
      let claims;
      if (blockId === undefined) {
        // Document-level comments use the base `comment` capability.
        claims = await requireDocumentAccess(req, id, 'comment');
      } else {
        // A block comment is scoped to the block's live section.
        try {
          claims = (
            await requireBlockAccess(
              req,
              hocuspocus,
              id,
              blockId,
              'comment',
            )
          ).claims;
        } catch (error) {
          // Preserve the historical 422 for an association that does not point
          // at a live block; the access helper's own 404 is for block routes.
          if (
            error instanceof HttpError &&
            error.status === 404 &&
            error.code === 'BlockNotFound'
          ) {
            throw new HttpError(
              422,
              `Block not found: ${blockId}`,
              'BlockNotFound',
            );
          }
          throw error;
        }
        // The access helper already resolves the live block; keep the live
        // association check so an unknown id stays an invalid association.
        const blocks = await listBlocks(hocuspocus, id);
        if (!blocks.some((block) => block.id === blockId)) {
          throw new HttpError(
            422,
            `Block not found: ${blockId}`,
            'BlockNotFound',
          );
        }
      }
      const anchor = readImageAnchor(req.body);
      // Image threads may omit the quote; text threads still require one.
      const quote = anchor
        ? readOptionalCommentText(req.body?.quote, 'quote', 2000)
        : readCommentText(req.body?.quote, 'quote', 2000);
      if (anchor) {
        // Scoped to the document and excludes soft-deleted assets, so a
        // cross-document or missing asset is not observable.
        const asset = await getAsset(id, anchor.assetId);
        if (!asset) {
          throw new HttpError(404, 'Asset not found');
        }
      }
      const thread = await createCommentThread(id, {
        id: readCommentId(req.body?.id),
        quote,
        body: readCommentText(req.body?.body, 'body', 5000),
        author: claims.actor,
        ...(anchor ?? {}),
        ...(blockId === undefined ? {} : {blockId}),
      });
      res.status(201).json({thread});
    }),
  );

  app.get(
    '/api/documents/:id/comments/:threadId/replies',
    asyncRoute(async (req,res) => {
      const id = requireUuid(pathParam(req,'id'));
      const threadId = requireCommentId(pathParam(req,'threadId'));
      await requireDocumentAccess(req, id, 'read');
      const page = await abortableRequest(req,res,(signal) => listCommentReplyPage(id,threadId,readCursor(req.query.cursor),{signal}));
      res.json({replies: page.items,nextCursor: page.nextCursor});
    }),
  );

  app.post(
    '/api/documents/:id/comments/:threadId/replies',
    commentRateLimit,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      const access = await requireThreadAccess(
        req,
        hocuspocus,
        id,
        threadId,
        'comment',
      );
      const thread = await addCommentReply(id, threadId, {
        id: randomUUID(),
        body: readCommentText(req.body?.body, 'body', 5000),
        author: access.claims.actor,
      });
      if (!thread) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.status(201).json({thread});
    }),
  );

  app.patch(
    '/api/documents/:id/comments/:threadId',
    commentRateLimit,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      if (typeof req.body?.resolved !== 'boolean') {
        throw new HttpError(400, 'resolved must be a boolean');
      }
      const access = await requireThreadAccess(
        req,
        hocuspocus,
        id,
        threadId,
        'comment',
      );
      const canClearBlocking = await threadAllows(
        access.claims,
        hocuspocus,
        id,
        threadId,
        'review',
      );
      const thread = await setCommentResolved({
        documentId: id,
        threadId,
        resolved: req.body.resolved,
        actor: access.claims.actor,
        canClearBlocking,
      });
      if (!thread) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.json({thread});
    }),
  );

  app.delete(
    '/api/documents/:id/comments/:threadId',
    commentRateLimit,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      const access = await requireThreadAccess(
        req,
        hocuspocus,
        id,
        threadId,
        'comment',
      );
      const canDeleteBlocking = await threadAllows(
        access.claims,
        hocuspocus,
        id,
        threadId,
        'review',
      );
      const deleted = await deleteCommentThread({
        documentId: id,
        threadId,
        actor: access.claims.actor,
        canDeleteBlocking,
      });
      if (!deleted) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/history',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const rawLimit = req.query.limit;
      const limit =
        typeof rawLimit === 'string' ? Number(rawLimit) : undefined;
      res.json({
        versions: await listVersions(
          id,
          Number.isInteger(limit) && limit && limit > 0 ? limit : 100,
        ),
      });
    }),
  );

  app.get(
    '/api/documents/:id/history/:versionId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const version = await getVersion(
        id,
        requireVersionId(pathParam(req, 'versionId')),
      );
      if (!version) {
        throw new HttpError(404, 'Version not found');
      }
      res.json({
        version: {
          ...version,
          state: undefined,
          markdown: markdownFromYState(version.state),
        },
      });
    }),
  );

  app.post(
    '/api/documents/:id/history/:versionId/restore',
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      const actor = claims.actor;
      const version = await getVersion(
        id,
        requireVersionId(pathParam(req, 'versionId')),
      );
      if (!version) {
        throw new HttpError(404, 'Version not found');
      }
      const restoredState = await restoreDocumentFromJSON(
        hocuspocus,
        id,
        readStateAsJSON(version.state),
        actor,
      );
      await history.recordSnapshot(
        id,
        restoredState,
        actor,
        `Restored version from ${new Date(version.createdAt).toLocaleString()}`,
      );
      res.json({ok: true});
    }),
  );

  // FlowDoc transfers move whole archives, so they share the same
  // per-client expensive budget: the limiter is passed into the router
  // and applied to the export and import routes themselves — no separate
  // mount path that could drift from the real route patterns.
  mountFlowdocRoutes(app, {
    history,
    expensiveRateLimit: expensiveEndpointLimiter,
  });
  mountTemplateRoutes(app, hocuspocus);
  mountTreeRoutes(app, {bus: treeBus});
  mountPrivacyRoutes(app);
  if (options.treeHub !== undefined) {
    mountTreeEventStream(app, {hub: options.treeHub});
  }

  app.use(
    (
      error: unknown,
      req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          ...(error.code === undefined ? {} : {code: error.code}),
          ...(error.details === undefined ? {} : {details: error.details}),
        });
        return;
      }
      if (isBodyTooLarge(error)) {
        res.status(413).json({error: 'Asset exceeds the size limit'});
        return;
      }
      if (error instanceof AssetTooLargeError) {
        res.status(413).json({error: error.message});
        return;
      }
      if (error instanceof UnsupportedImageError) {
        res.status(415).json({error: 'Unsupported or malformed image'});
        return;
      }
      if (error instanceof AssetNotFoundError) {
        res.status(404).json({error: 'Asset not found'});
        return;
      }
      // Never serialize raw URLs, DB errors, request IDs, stacks or bodies.
      operationalLog({
        routeId: routePattern(req), statusClass: '5xx', result: 'failure',
        errorCode: 'InternalError', latencyBucket: 'unknown',
      });
      res.status(500).json({error: 'Internal server error'});
    },
  );

  return app;
}
