import {randomUUID} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';
import cors from 'cors';
import type {PoolClient} from 'pg';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import {CanonicalValidationError} from 'flowdoc-canonical';

import type {AccessClaims} from './auth-types.js';
import {
  AssetNotFoundError,
  AssetTooLargeError,
  deleteAsset,
  readAsset,
  UnsupportedImageError,
  uploadAsset,
} from './assets.js';
import {getAsset, listAssets} from './assets-db.js';
import type {AssetVariantName} from './assets-types.js';
import {mountCommentEventStream} from './comment-event-stream.js';
import {
  MalformedPdfError,
  PDF_MAX_BYTES,
  PdfParseBusyError,
  PdfParseTimeoutError,
  PdfParseWorkerError,
  PdfTooManyPagesError,
} from './assets-types.js';
import {pdfResponseHeaders} from './pdf-serving.js';
import {createPdfDocument} from './pdf-documents.js';
import {
  readPdfAnnotationCreate,
  readPdfAnnotationUpdate,
  type PdfAnnotation,
} from './pdf-annotations.js';
import {
  createPdfAnnotation,
  deletePdfAnnotation,
  getPdfAnnotation,
  listPdfAnnotations,
  updatePdfAnnotation,
} from './pdf-annotations-db.js';
import {
  CanonicalTooLargeError,
  CanonicalUnsupportedNodeError,
  loadCanonicalAssetHashes,
  projectCanonicalDocument,
} from './canonical/index.js';
import {
  addCommentReply,
  createCommentThread,
  deleteCommentThread,
  listCommentReplyPage,
  listCommentThreadPage,
  setCommentResolved,
} from './comments-db.js';
import {
  hasCapability,
  requireBucketAdmin,
  requireDocumentAccess,
  resolveScopeAccess,
  type RequestScope,
} from './auth.js';
import {toTreeClaims as selectTreeClaims} from './tree/claims.js';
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
} from './scope.js';
import {mountApiDocs} from './docs.js';
import {env} from './env.js';
import {pool as runtimePool} from './db-pool.js';
import {assertDocumentDeleteAllowed} from './tree/delete-policy.js';
import {
  assertGenericDocumentMoveAllowed,
  assertTreeDestinationNamespaceAllowed,
} from './tree/document-move-policy.js';
import {MemoryTreeEventBus, type TreeEventBus} from './tree/event-bus.js';
import {brandTreeRouteHandler} from './tree/route-coverage.js';
import {instantiateTree} from './tree/instantiate.js';
import {mountContentEventStream, mountTreeEventStream} from './tree/event-stream.js';
import {NO_CONTENT_EVENTS, type ContentEventSource} from './content-events.js';
import {NO_COMMENT_EVENTS, type CommentEventSource} from './comment-events.js';
import type {TreeEventHub} from './tree/event-hub.js';
import {mountTreeRoutes} from './tree/routes.js';
import {mountTreeReviewRoutes} from './tree/review-routes.js';
import {mountPrivacyRoutes} from './tree/privacy-routes.js';
import {sharedRateLimiter, type SharedRateLimiter} from './distributed-rate-limit.js';
import {boundedDocumentSearch, boundedSearchQuery} from './search.js';
import {operationalError, operationalLog} from './observability.js';
import {assertSafeMetricLabels, recordPdfCspReport} from './metrics.js';
import {
  recordPdfAuditEvent,
  type PdfAuditAction,
} from './pdf-audit.js';
import {
  isPinnedTree,
  isTreeContainer,
  isTreeContentDocument,
  loadFilteredTree,
} from './tree/tree-db.js';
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
import {securityHeaders} from './security-headers.js';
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
import {readStateAsJSON} from './seed.js';
import {getTemplate} from './templates/db.js';
import {verifyDefaultTreeTemplate} from './templates/default-tree.js';
import {mountTemplateRoutes} from './templates/routes.js';
import type {TemplateRecord} from './templates/types.js';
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

function requirePdfFeature(): void {
  if (!env.PDF_FEATURE_ENABLED) {
    throw new HttpError(503, 'PDF feature is disabled', 'PdfFeatureDisabled');
  }
}

function pdfMagic(body: unknown): boolean {
  return Buffer.isBuffer(body) && body.subarray(0, 5).toString('ascii') === '%PDF-';
}

type PdfMutationAuditAction = Extract<
  PdfAuditAction,
  'upload' | 'annotation.create' | 'annotation.update' | 'annotation.delete'
>;

async function recordPdfMutationFailure(
  req: Request,
  claims: AccessClaims,
  ids: {documentId: string; assetId?: string; annotationId?: string},
  operation: PdfMutationAuditAction,
  error: unknown,
): Promise<void> {
  const denied = error instanceof HttpError && error.code === 'PdfFeatureDisabled';
  await recordPdfAuditEvent({
    actorId: claims.actor.id,
    ...ids,
    action: denied
      ? 'feature.denied'
      : operation === 'upload' && error instanceof PdfParseWorkerError
        ? 'worker.failure'
        : operation,
    result: denied ? 'denied' : 'failure',
    requestId: (req as RequestWithId).requestId,
  });
}

type PdfAnnotationAuditAction = Extract<
  PdfAuditAction,
  'annotation.create' | 'annotation.update' | 'annotation.delete'
>;

/** Keep the mutation and its success audit on one client and one commit. */
async function withPdfAnnotationMutationAudit<Result>(
  req: Request,
  claims: AccessClaims,
  ids: {documentId: string; assetId: string},
  action: PdfAnnotationAuditAction,
  mutate: (client: PoolClient) => Promise<{result: Result; annotationId: string}>,
): Promise<Result> {
  const client = await runtimePool.connect();
  try {
    await client.query('BEGIN');
    const mutation = await mutate(client);
    await recordPdfAuditEvent({
      actorId: claims.actor.id,
      ...ids,
      annotationId: mutation.annotationId,
      action,
      result: 'success',
      requestId: (req as RequestWithId).requestId,
    }, client);
    await client.query('COMMIT');
    return mutation.result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original mutation/audit error while reporting the failed
      // rollback through the strict, content-free operational boundary.
      operationalError('PdfAuditFailed');
    }
    throw error;
  } finally {
    client.release();
  }
}

const CSP_DIRECTIVES = new Set([
  'script-src', 'worker-src', 'connect-src', 'img-src', 'style-src',
  'default-src', 'unknown',
]);

type CspReportBody = Record<string, unknown>;

function cspReportBodies(payload: unknown): CspReportBody[] | null {
  if (Array.isArray(payload)) {
    const bodies: CspReportBody[] = [];
    for (const entry of payload) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
      const candidate = entry as Record<string, unknown>;
      if (candidate.type !== 'csp-violation' || typeof candidate.body !== 'object' ||
        candidate.body === null || Array.isArray(candidate.body)) return null;
      bodies.push(candidate.body as CspReportBody);
    }
    return bodies.length === 0 ? null : bodies;
  }
  if (typeof payload !== 'object' || payload === null) return null;
  const wrapped = (payload as Record<string, unknown>)['csp-report'];
  if (typeof wrapped !== 'object' || wrapped === null || Array.isArray(wrapped)) return null;
  return [wrapped as CspReportBody];
}

function recordSanitizedCspReport(body: CspReportBody): void {
  const rawDirective = body['effective-directive'] ?? body.effectiveDirective ??
    body['violated-directive'] ?? body.violatedDirective;
  const directive = typeof rawDirective === 'string' && CSP_DIRECTIVES.has(rawDirective)
    ? rawDirective
    : 'unknown';
  const disposition = body.disposition === 'report' ? 'report' : 'enforce';
  recordPdfCspReport({directive, disposition});
  // Strict operational projection by construction: no blocked/document/source
  // URI or script sample is accepted by the logger, even reduced to an origin.
  operationalLog({
    at: new Date().toISOString(),
    routeId: '/api/csp-report',
    statusClass: '2xx',
    latencyBucket: 'unknown',
    result: 'success',
  });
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

function readPdfDocumentTitle(value: unknown): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HttpError(400, 'Only title may be supplied');
  }
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((field) => field !== 'title')) {
    throw new HttpError(400, 'Only title may be supplied');
  }
  return readTitle(body.title);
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

type PdfAnchorInput = {
  assetId: string;
  annotationId: string;
  page: number;
};

type CommentAnchorBody = {
  assetId?: unknown;
  x?: unknown;
  y?: unknown;
  annotationId?: unknown;
  page?: unknown;
} | undefined;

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
function readImageAnchor(body: CommentAnchorBody): ImageAnchorInput | undefined {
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

function readPdfAnchor(body: CommentAnchorBody): PdfAnchorInput | undefined {
  const hasAssetId = body?.assetId !== undefined;
  const hasAnnotationId = body?.annotationId !== undefined;
  const hasPage = body?.page !== undefined;
  if (!hasAnnotationId && !hasPage) {
    return undefined;
  }
  if (!body || !hasAssetId || !hasAnnotationId || !hasPage) {
    throw new HttpError(400, 'assetId, annotationId, and page must be supplied together');
  }
  if (typeof body.assetId !== 'string') {
    throw new HttpError(400, 'Invalid asset id');
  }
  if (
    typeof body.annotationId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(body.annotationId)
  ) {
    throw new HttpError(400, 'Invalid annotation id');
  }
  if (
    !Number.isInteger(body.page) ||
    (body.page as number) < 0 ||
    (body.page as number) > 2_147_483_647
  ) {
    throw new HttpError(400, 'page must be a non-negative integer');
  }
  return {
    assetId: requireAssetId(body.assetId),
    annotationId: body.annotationId,
    page: body.page as number,
  };
}

function readCommentAnchor(
  body: CommentAnchorBody,
): ImageAnchorInput | PdfAnchorInput | undefined {
  const hasImageFields = body?.x !== undefined || body?.y !== undefined;
  const hasPdfFields = body?.annotationId !== undefined || body?.page !== undefined;
  if (hasImageFields && hasPdfFields) {
    throw new HttpError(400, 'Image and PDF anchor fields are mutually exclusive');
  }
  return hasPdfFields ? readPdfAnchor(body) : readImageAnchor(body);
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

function requireAnnotationId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, 'Invalid annotation id');
  }
  return value;
}

function assertPdfAnnotationMutationAllowed(
  claims: AccessClaims,
  annotation: PdfAnnotation,
): void {
  // The role model calls its general edit capability `write`. Authors can
  // mutate their own marks with `comment`; others also need document write.
  if (
    annotation.authorId !== claims.actor.id &&
    !hasCapability(claims.role, 'write')
  ) {
    throw new HttpError(403, 'Insufficient permissions');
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
 * A service-account template create happens on behalf of a person. The actor is
 * recorded because the self-approval check would otherwise compare against
 * the synthetic service account.
 */
function readServiceAuthor(value: unknown): {id: string; name: string} {
  if (typeof value !== 'object' || value === null) {
    throw new HttpError(
      422,
      'author is required when creating from a template with the service account',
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
  /** Transient content wake-ups for preview readers; never fires by default. */
  contentEvents?: ContentEventSource;
  /** Comment change wake-ups for live comment UIs; never fires by default. */
  commentEvents?: CommentEventSource;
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
  // Security headers ahead of the body parser and every route, so API
  // JSON, docs pages, assets, SSE, and error responses all carry the
  // PDF-safe CSP and hardening headers.
  app.use(securityHeaders());

  // Browsers send CSP reports without application credentials. Keep this route
  // ahead of the JSON parser and the authenticated API family, give it its own
  // 8 KiB cap and client bucket, and accept both CSP report generations. No
  // report URI, source file, or sample is ever logged or stored.
  const cspReportRateLimit = createRateLimitMiddleware({
    bucket: createTokenBucket({capacity: 30, refillPerSecond: 1}),
  });
  app.post(
    '/api/csp-report',
    cspReportRateLimit,
    express.raw({
      type: ['application/csp-report', 'application/reports+json', 'application/json', 'text/plain'],
      limit: 8 * 1024,
    }),
    (req, res) => {
      if (!Buffer.isBuffer(req.body)) {
        res.status(415).json({error: 'CSP report body must be JSON or plain-text JSON'});
        return;
      }
      let bodies: CspReportBody[] | null;
      try {
        bodies = cspReportBodies(JSON.parse(req.body.toString('utf8')) as unknown);
      } catch {
        res.status(400).json({error: 'Malformed CSP report'});
        return;
      }
      if (bodies === null) {
        res.status(400).json({error: 'Malformed CSP report'});
        return;
      }
      for (const body of bodies) recordSanitizedCspReport(body);
      res.status(204).end();
    },
  );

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
      if (selected !== null) {
        const snapshot = await loadFilteredTree({
          documentId: document.id,
          claims: selected,
          accessClaims: scope.claims,
        });
        if (snapshot !== null && snapshot.rootId !== null) visible.push(document);
        continue;
      }
      // A bucket/prefix-scoped read token may list the summary of a pinned
      // tree without a per-tree grant. Section-scoped tokens and documents
      // outside the token scope never reach this branch.
      if (await listablePinnedTreeSummary(scope, document)) {
        visible.push(document);
      }
    }
    return visible;
  }

  async function listablePinnedTreeSummary(
    scope: RequestScope,
    document: DocumentSummary,
  ): Promise<boolean> {
    const claims = scope.claims;
    if (claims === undefined) return false;
    if (claims.documentId !== undefined) return false;
    if (!hasCapability(scope.role, 'read')) return false;
    if (!scopeContains(scope, {bucket: document.bucket, key: document.key})) {
      return false;
    }
    const grants = claims.treeGrants;
    if (
      grants !== undefined &&
      grants.some(
        (grant) => grant.nodeId !== undefined || grant.documentId !== undefined,
      )
    ) {
      return false;
    }
    return isPinnedTree(document.id);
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
    // Creation is tree-only: an unqualified request uses the deployment
    // default blank tree, so no bare document row can be created here.
    if (template === null) {
      template = await verifyDefaultTreeTemplate({ref: env.defaultTreeTemplate});
    }
    const author = scope.service
      ? readServiceAuthor(req.body?.author)
      : {id: scope.actor.id, name: scope.actor.name};
    const locale = readOptionalLocale(req.body?.locale);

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

  app.post(
    '/api/pdf-documents',
    asyncRoute(async (req, res) => {
      const scope = await resolveScopeAccess(req);
      requireScopeCapability(scope, 'write');
      const title = readPdfDocumentTitle(req.body);
      res.status(201).json(await createPdfDocument({
        title,
        actor: scope.actor,
        bucket: scope.bucket,
      }));
    }),
  );

  // Deprecated flat aliases. They use the caller's scope and never cross a
  // bucket on their own; `?bucket=` is only meaningful for a service admin
  // token.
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

  app.get(
    '/api/documents/:id/assets',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({assets: await listAssets(id)});
    }),
  );

  app.post(
    '/api/documents/:id/assets',
    // The transport cap accommodates the largest accepted asset: PDFs may be
    // up to PDF_MAX_BYTES even when images are capped lower through
    // ASSET_MAX_BYTES. Each pipeline still enforces its own typed limit
    // after the sniff, so an oversized image or PDF is rejected there.
    express.raw({
      type: '*/*',
      limit: Math.max(env.ASSET_MAX_BYTES, PDF_MAX_BYTES),
    }),
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      let uploadedPdfAssetId: string | undefined;
      try {
        if (!Buffer.isBuffer(req.body)) {
          throw new UnsupportedImageError('Image body is required');
        }
        // Sniff the magic bytes before uploadAsset can start any parser or
        // worker. Images and existing PDF downloads bypass the kill switch.
        if (!env.PDF_FEATURE_ENABLED && pdfMagic(req.body)) {
          requirePdfFeature();
        }
        const asset = await uploadAsset(id, req.body, claims.actor.id);
        if (asset.mimeType === 'application/pdf') {
          uploadedPdfAssetId = asset.id;
          try {
            await recordPdfAuditEvent({
              actorId: claims.actor.id,
              documentId: id,
              assetId: asset.id,
              action: 'upload',
              result: 'success',
              requestId: (req as RequestWithId).requestId,
            });
          } catch (error) {
            // Storage commits before the audit helper can run. Compensate that
            // commit so an unaudited upload can never remain publicly readable.
            try {
              await deleteAsset(id, asset.id);
            } catch {
              operationalError('PdfAuditFailed');
            }
            throw error;
          }
        }
        res.status(201).json({asset});
      } catch (error) {
        if (
          pdfMagic(req.body) || error instanceof MalformedPdfError ||
          error instanceof PdfTooManyPagesError || error instanceof PdfParseBusyError ||
          error instanceof PdfParseTimeoutError || error instanceof PdfParseWorkerError
        ) {
          await recordPdfMutationFailure(req, claims, {
            documentId: id,
            ...(uploadedPdfAssetId === undefined ? {} : {assetId: uploadedPdfAssetId}),
          }, 'upload', error);
        }
        throw error;
      }
    }),
  );

  app.get(
    '/api/documents/:id/assets/:assetId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      const claims = await requireDocumentAccess(req, id, 'read');
      const variant = readAssetVariant(req.query.variant);
      const asset = await readAsset(id, assetId, variant);
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Content-Length', String(asset.bytes.length));
      res.setHeader('ETag', `"${asset.sha256}"`);
      for (const [name, value] of Object.entries(
        pdfResponseHeaders(asset.mimeType),
      )) {
        res.setHeader(name, value);
      }
      if (asset.mimeType === 'application/pdf') {
        await recordPdfAuditEvent({
          actorId: claims.actor.id,
          documentId: id,
          assetId,
          // Viewer fetches and user downloads are the same attachment read.
          action: 'download',
          result: 'success',
          requestId: (req as RequestWithId).requestId,
        });
      }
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
    '/api/documents/:id/assets/:assetId/annotations',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      await requireDocumentAccess(req, id, 'read');
      const asset = await getAsset(id, assetId);
      if (asset === null || asset.mimeType !== 'application/pdf') {
        throw new HttpError(404, 'Asset not found');
      }
      res.json({annotations: await listPdfAnnotations(id, assetId)});
    }),
  );

  app.post(
    '/api/documents/:id/assets/:assetId/annotations',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      const claims = await requireDocumentAccess(req, id, 'comment');
      try {
        requirePdfFeature();
        const asset = await getAsset(id, assetId);
        if (asset === null || asset.mimeType !== 'application/pdf') {
          throw new HttpError(404, 'Asset not found');
        }
        const input = readPdfAnnotationCreate(req.body, asset.pageCount ?? null);
        const annotation = await withPdfAnnotationMutationAudit(
          req, claims, {documentId: id, assetId}, 'annotation.create',
          async (client) => {
            const created = await createPdfAnnotation(
              id, assetId, claims.actor.id, input, client,
            );
            return {result: created, annotationId: created.id};
          },
        );
        res.status(201).json(annotation);
      } catch (error) {
        await recordPdfMutationFailure(req, claims, {documentId: id, assetId}, 'annotation.create', error);
        throw error;
      }
    }),
  );

  app.patch(
    '/api/documents/:id/assets/:assetId/annotations/:annotationId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      const annotationId = requireAnnotationId(pathParam(req, 'annotationId'));
      const claims = await requireDocumentAccess(req, id, 'comment');
      try {
        requirePdfFeature();
        const asset = await getAsset(id, assetId);
        if (asset === null || asset.mimeType !== 'application/pdf') {
          throw new HttpError(404, 'Asset not found');
        }
        const existing = await getPdfAnnotation(id, assetId, annotationId);
        if (existing === null) {
          throw new HttpError(404, 'PDF annotation not found');
        }
        assertPdfAnnotationMutationAllowed(claims, existing);
        const input = readPdfAnnotationUpdate(req.body, existing, asset.pageCount ?? null);
        const annotation = await withPdfAnnotationMutationAudit(
          req, claims, {documentId: id, assetId}, 'annotation.update',
          async (client) => {
            const updated = await updatePdfAnnotation(
              id, assetId, annotationId, input, client,
            );
            if (updated === null) {
              throw new HttpError(404, 'PDF annotation not found');
            }
            return {result: updated, annotationId};
          },
        );
        res.json(annotation);
      } catch (error) {
        await recordPdfMutationFailure(
          req, claims, {documentId: id, assetId, annotationId}, 'annotation.update', error,
        );
        throw error;
      }
    }),
  );

  app.delete(
    '/api/documents/:id/assets/:assetId/annotations/:annotationId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      const annotationId = requireAnnotationId(pathParam(req, 'annotationId'));
      const claims = await requireDocumentAccess(req, id, 'comment');
      try {
        requirePdfFeature();
        const asset = await getAsset(id, assetId);
        if (asset === null || asset.mimeType !== 'application/pdf') {
          throw new HttpError(404, 'Asset not found');
        }
        const existing = await getPdfAnnotation(id, assetId, annotationId);
        if (existing === null) {
          throw new HttpError(404, 'PDF annotation not found');
        }
        assertPdfAnnotationMutationAllowed(claims, existing);
        await withPdfAnnotationMutationAudit(
          req, claims, {documentId: id, assetId}, 'annotation.delete',
          async (client) => {
            if (!(await deletePdfAnnotation(id, assetId, annotationId, client))) {
              throw new HttpError(404, 'PDF annotation not found');
            }
            return {result: undefined, annotationId};
          },
        );
        res.status(204).end();
      } catch (error) {
        await recordPdfMutationFailure(
          req, claims, {documentId: id, assetId, annotationId}, 'annotation.delete', error,
        );
        throw error;
      }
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
      const claims = await requireDocumentAccess(req, id, 'write');
      await replaceBlockMarkdown(
        hocuspocus,
        id,
        blockId,
        readMarkdown(req.body?.markdown),
        claims.actor,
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
      const claims = await requireDocumentAccess(req, id, 'write');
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
      const claims = await requireDocumentAccess(req, id, 'write');
      await deleteBlock(
        hocuspocus,
        id,
        pathParam(req, 'blockId'),
        claims.actor,
      );
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/canonical',
    expensiveEndpointLimiter,
    collaborationReady,
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const hashes = await loadCanonicalAssetHashes(id);
      try {
        const document = await projectCanonicalDocument(hocuspocus, id, {
          assets: (assetId) => hashes.get(assetId),
          requireAssetHashes: true,
        });
        res.json(document);
      } catch (error) {
        if (error instanceof CanonicalTooLargeError) {
          throw new HttpError(413, error.message, 'CanonicalTooLarge');
        }
        if (error instanceof CanonicalUnsupportedNodeError) {
          throw new HttpError(422, error.message, 'CanonicalUnsupportedNode');
        }
        if (error instanceof CanonicalValidationError) {
          throw new HttpError(
            500,
            'Canonical document validation failed',
            'CanonicalValidationFailed',
            {issues: error.issues},
          );
        }
        throw error;
      }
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
      const claims = await requireDocumentAccess(req, id, 'comment');
      if (blockId !== undefined) {
        const blocks = await listBlocks(hocuspocus, id);
        if (!blocks.some((block) => block.id === blockId)) {
          throw new HttpError(
            422,
            `Block not found: ${blockId}`,
            'BlockNotFound',
          );
        }
      }
      const anchor = readCommentAnchor(req.body);
      // Image and PDF threads may omit the quote; text threads still require one.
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
        if ('annotationId' in anchor) {
          const annotation = await getPdfAnnotation(
            id,
            anchor.assetId,
            anchor.annotationId,
          );
          if (annotation === null) {
            throw new HttpError(404, 'PDF annotation not found');
          }
          if (annotation.page !== anchor.page) {
            throw new HttpError(
              422,
              'PDF annotation page does not match the comment anchor',
              'PdfAnnotationPageMismatch',
            );
          }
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
      const claims = await requireDocumentAccess(req, id, 'comment');
      const thread = await addCommentReply(id, threadId, {
        id: randomUUID(),
        body: readCommentText(req.body?.body, 'body', 5000),
        author: claims.actor,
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
      const claims = await requireDocumentAccess(req, id, 'comment');
      const thread = await setCommentResolved({
        documentId: id,
        threadId,
        resolved: req.body.resolved,
        actor: claims.actor,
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
      const claims = await requireDocumentAccess(req, id, 'comment');
      const deleted = await deleteCommentThread({
        documentId: id,
        threadId,
        actor: claims.actor,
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

  mountTemplateRoutes(app, hocuspocus);
  mountTreeRoutes(app, {bus: treeBus});
  mountTreeReviewRoutes(app, {bus: treeBus});
  mountPrivacyRoutes(app);
  if (options.treeHub !== undefined) {
    mountTreeEventStream(app, {
      hub: options.treeHub,
      loadTreeAccess: async ({documentId}) => {
        const location = await getDocumentLocation(documentId);
        if (location === null) return null;
        return {
          bucket: location.bucket,
          key: location.key,
          pinned: await isPinnedTree(documentId),
        };
      },
    });
  }
  mountContentEventStream(app, {
    source: options.contentEvents ?? NO_CONTENT_EVENTS,
  });
  mountCommentEventStream(app, {
    source: options.commentEvents ?? NO_COMMENT_EVENTS,
  });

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
      if (error instanceof PdfParseBusyError) {
        res.status(503).json({
          code: 'PdfParseBusy',
          error: 'PDF parser is busy; retry later',
        });
        return;
      }
      if (error instanceof MalformedPdfError) {
        res.status(415).json({error: 'Unsupported or malformed PDF'});
        return;
      }
      if (error instanceof PdfTooManyPagesError) {
        res.status(422).json({error: 'PDF exceeds the page limit'});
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
