import {randomUUID} from 'node:crypto';

import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import multer from 'multer';

import {
  hasCapability,
  requireDocumentAccess,
  resolveScopeAccess,
  type RequestScope,
} from './auth.js';
import {
  assertBucketExists,
  getBucket,
  lookupDocument,
} from './buckets-db.js';
import {pool} from './db-pool.js';
import {env} from './env.js';
import {
  recordFlowdocTransfer,
  type FlowdocTransferDirection,
} from './flowdoc/audit-db.js';
import {
  acquireFlowdocLease,
  releaseFlowdocLease,
} from './flowdoc/concurrency.js';
import {FlowdocError} from './flowdoc/errors.js';
import {brandTreeRouteHandler} from './tree/route-coverage.js';
import {assertTreeDestinationNamespaceAllowed} from './tree/document-move-policy.js';
import {exportFlowdoc} from './flowdoc/export-service.js';
import {importFlowdoc} from './flowdoc/import-service.js';
import {FLOWDOC_FORMAT_VERSION, type FlowdocProfile} from './flowdoc/types.js';
import type {HistoryRecorder} from './history.js';
import {scopeContains, slugify, validateBucketName, validateKey} from './scope.js';
import {AccessDeniedError, HttpError} from './types.js';
import {operationalLog} from './observability.js';

const QUOTA_WINDOW_MS = 60 * 60 * 1000;
const IMPORT_QUOTA = 10;
const EXPORT_QUOTA = 30;
const MAX_QUEUE_WAIT_MS = 30_000;
const MAX_QUEUE_LENGTH = 100;
const REQUEST_ABORTED = Symbol('request-aborted');
const SAFE_TRANSFER_HEADER_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return brandTreeRouteHandler((req, res, next) => {
    handler(req, res, next).catch(next);
  });
}

class RetryableHttpError extends HttpError {
  constructor(status: number, code: string, message: string, readonly retryAfter: number) {
    super(status, message, code);
  }
}

function serviceUnavailable(): RetryableHttpError {
  return new RetryableHttpError(
    503,
    'ServiceUnavailable',
    'Too many concurrent FlowDoc transfers',
    5,
  );
}

function invalidMultipart(message: string): FlowdocError {
  return new FlowdocError(400, 'InvalidMultipart', message);
}

function readBoolean(
  value: unknown,
  fallback: boolean,
  invalidCode: 'InvalidMultipart' | 'InvalidProfileOption',
): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new FlowdocError(400, invalidCode, 'Expected a boolean value');
}

function readProfile(value: unknown): FlowdocProfile {
  if (value === undefined) {
    return 'archive';
  }
  if (value !== 'archive' && value !== 'content') {
    throw new FlowdocError(
      400,
      'InvalidProfileOption',
      'profile must be "archive" or "content"',
    );
  }
  return value;
}

function readField(
  body: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = body[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw invalidMultipart(`${name} must be supplied once`);
  }
  return value;
}

type ImportRequestMetadata = {
  idempotencyKey?: string;
  requestId: string;
};

function readImportRequestMetadata(req: Request): ImportRequestMetadata {
  const idempotencyHeader = req.headers['idempotency-key'];
  const idempotencyKey =
    typeof idempotencyHeader === 'string' &&
    SAFE_TRANSFER_HEADER_RE.test(idempotencyHeader)
      ? idempotencyHeader
      : undefined;
  if (idempotencyHeader !== undefined && idempotencyKey === undefined) {
    throw new FlowdocError(400, 'InvalidKey', 'Invalid Idempotency-Key header');
  }
  const requestHeader = req.headers['x-request-id'];
  return {
    ...(idempotencyKey === undefined ? {} : {idempotencyKey}),
    requestId:
      typeof requestHeader === 'string' &&
      SAFE_TRANSFER_HEADER_RE.test(requestHeader)
        ? requestHeader
        : randomUUID(),
  };
}

type QuotaRow = {count: number | string; oldest: Date | string | null};

async function enforceQuota(input: {
  actorId: string;
  bucket: string;
  direction: FlowdocTransferDirection;
  documentId: string | null;
  includeHistory: boolean;
  profile: FlowdocProfile;
}): Promise<void> {
  const limit = input.direction === 'import' ? IMPORT_QUOTA : EXPORT_QUOTA;
  const recent = await pool.query<QuotaRow>(
    `SELECT COUNT(*)::int AS count, MIN(created_at) AS oldest
       FROM flowdoc_transfers
      WHERE actor_id = $1
        AND direction = $2
        AND created_at >= now() - interval '1 hour'
        AND NOT (status = 'denied' AND error_code = 'RateLimited')`,
    [input.actorId, input.direction],
  );
  const row = recent.rows[0] ?? {count: 0, oldest: null};
  if (Number(row.count) < limit) {
    return;
  }

  const oldest = row.oldest === null ? Date.now() : new Date(row.oldest).getTime();
  const retryAfter = Math.max(
    1,
    Math.min(
      QUOTA_WINDOW_MS / 1000,
      Math.ceil((oldest + QUOTA_WINDOW_MS - Date.now()) / 1000),
    ),
  );
  await recordFlowdocTransfer({
    actorId: input.actorId,
    archiveSha256: null,
    bucket: input.bucket,
    byteSize: null,
    direction: input.direction,
    documentId: input.documentId,
    errorCode: 'RateLimited',
    formatVersion: FLOWDOC_FORMAT_VERSION,
    includeHistory: input.includeHistory,
    key: null,
    profile: input.profile,
    requestId: randomUUID(),
    sourceRevision: null,
    status: 'denied',
    warnings: [],
  });
  throw new RetryableHttpError(
    429,
    'RateLimited',
    `FlowDoc ${input.direction} quota exceeded`,
    retryAfter,
  );
}

type Waiter = {
  abort: () => void;
  grant: () => void;
  reject: (reason: unknown) => void;
  timer?: NodeJS.Timeout;
};

/** An in-process semaphore with a bounded, cancellable queue. */
class RouteSemaphore {
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(private readonly limit: number) {}

  async acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw REQUEST_ABORTED;
    }
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    if (this.queue.length >= MAX_QUEUE_LENGTH) {
      throw serviceUnavailable();
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        abort: () => undefined,
        grant: () => undefined,
        reject,
      };
      const remove = (): boolean => {
        const index = this.queue.indexOf(waiter);
        if (index === -1) {
          return false;
        }
        this.queue.splice(index, 1);
        return true;
      };
      const cleanup = (): void => {
        clearTimeout(waiter.timer);
        signal.removeEventListener('abort', waiter.abort);
      };
      waiter.abort = () => {
        if (remove()) {
          cleanup();
          reject(REQUEST_ABORTED);
        }
      };
      waiter.grant = () => {
        cleanup();
        resolve();
      };
      waiter.timer = setTimeout(() => {
        if (remove()) {
          cleanup();
          reject(serviceUnavailable());
        }
      }, MAX_QUEUE_WAIT_MS);
      waiter.timer.unref();
      signal.addEventListener('abort', waiter.abort, {once: true});
      this.queue.push(waiter);
      if (signal.aborted) {
        waiter.abort();
      }
    });
  }

  release(): void {
    if (this.active === 0) {
      return;
    }
    const waiter = this.queue.shift();
    if (waiter === undefined) {
      this.active -= 1;
      return;
    }
    // The slot passes directly to the next waiter; active does not change.
    waiter.grant();
  }
}

type FlowdocRequestContext = {
  signal: AbortSignal;
  acquire: () => Promise<void>;
  direction: FlowdocTransferDirection;
  limit: number;
  ttlMs: number;
  markSlotAcquired: () => void;
  setLeaseId: (leaseId: string) => void;
  releaseSlot: () => void;
  releaseLease: () => void;
};

function requestLifecycle(
  direction: FlowdocTransferDirection,
  semaphore: RouteSemaphore,
  limit: number,
  maxRequestDurationMs: number,
): RequestHandler {
  return (req, res, next) => {
    const controller = new AbortController();
    let settled = false;
    let slotAcquired = false;
    let slotReleaseRequested = false;
    let slotReleased = false;
    let leaseId: string | null = null;
    let leaseReleaseRequested = false;
    let leaseReleaseStarted = false;

    const releaseSlot = (): void => {
      slotReleaseRequested = true;
      if (slotAcquired && !slotReleased) {
        slotReleased = true;
        semaphore.release();
      }
    };
    const releaseLease = (): void => {
      leaseReleaseRequested = true;
      if (leaseId !== null && !leaseReleaseStarted) {
        leaseReleaseStarted = true;
        const acquiredLeaseId = leaseId;
        leaseId = null;
        void releaseFlowdocLease(direction, acquiredLeaseId).catch(
          (error: unknown) => {
            console.warn('Could not release a FlowDoc concurrency lease:', error);
          },
        );
      }
    };
    const context: FlowdocRequestContext = {
      signal: controller.signal,
      acquire: () => semaphore.acquire(controller.signal),
      direction,
      limit,
      ttlMs: maxRequestDurationMs + 30_000,
      markSlotAcquired: () => {
        slotAcquired = true;
        if (slotReleaseRequested) {
          releaseSlot();
        }
      },
      setLeaseId: (acquiredLeaseId) => {
        leaseId = acquiredLeaseId;
        if (leaseReleaseRequested) {
          releaseLease();
        }
      },
      releaseSlot,
      releaseLease,
    };
    res.locals.flowdocRequest = context;

    const removeListeners = (): void => {
      req.removeListener('aborted', abort);
      res.removeListener('close', close);
      res.removeListener('finish', finish);
    };
    const releaseAll = (): void => {
      releaseSlot();
      releaseLease();
    };
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      removeListeners();
      releaseAll();
    };
    const close = (): void => {
      controller.abort();
      finish();
    };
    const abort = (): void => {
      controller.abort();
      releaseAll();
    };
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      controller.abort();
      removeListeners();
      releaseAll();
      if (!req.destroyed) {
        req.destroy();
      }
      if (!res.destroyed) {
        res.destroy();
      }
    }, maxRequestDurationMs);
    timer.unref();

    req.once('aborted', abort);
    res.once('close', close);
    res.once('finish', finish);
    next();
  };
}

function requestContext(res: Response): FlowdocRequestContext {
  return res.locals.flowdocRequest as FlowdocRequestContext;
}

function occupy(): RequestHandler {
  return (_req, res, next) => {
    const context = requestContext(res);
    if (context.signal.aborted || res.destroyed) {
      return;
    }

    context.acquire().then(async () => {
      context.markSlotAcquired();
      if (context.signal.aborted || res.destroyed) {
        context.releaseSlot();
        return;
      }
      const leaseId = await acquireFlowdocLease({
        direction: context.direction,
        leaseId: randomUUID(),
        limit: context.limit,
        ttlMs: context.ttlMs,
      });
      if (leaseId === null) {
        context.releaseSlot();
        if (!context.signal.aborted && !res.destroyed) {
          next(serviceUnavailable());
        }
        return;
      }
      context.setLeaseId(leaseId);
      if (context.signal.aborted || res.destroyed) {
        context.releaseSlot();
        context.releaseLease();
        return;
      }
      next();
    }).catch((error: unknown) => {
      context.releaseSlot();
      context.releaseLease();
      if (
        error !== REQUEST_ABORTED &&
        !context.signal.aborted &&
        !res.destroyed
      ) {
        next(error);
      }
    });
  };
}

function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^A-Za-z0-9._-]/g, '_');
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function allocateKeyFor(scope: RequestScope, bucket: string) {
  return async (title: string): Promise<string> => {
    const base = validateKey(`${scope.prefix}${slugify(title)}`);
    assertTreeDestinationNamespaceAllowed(base);
    let key = base;
    let suffix = 1;
    while ((await lookupDocument(bucket, key)) !== null) {
      suffix += 1;
      if (suffix > 100) {
        throw new FlowdocError(
          409,
          'KeyAlreadyExists',
          'Could not allocate a unique key from the title',
        );
      }
      key = validateKey(`${base}-${suffix}`);
    }
    return key;
  };
}

function flowdocErrorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (res.destroyed || res.writableEnded) {
    return;
  }
  if (error instanceof multer.MulterError) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        code: 'PayloadTooLarge',
        error: 'FlowDoc archive exceeds the configured file size limit',
      });
      return;
    }
    if (
      [
        'LIMIT_UNEXPECTED_FILE',
        'LIMIT_FILE_COUNT',
        'LIMIT_PART_COUNT',
        'LIMIT_FIELD_COUNT',
        'LIMIT_FIELD_KEY',
        'LIMIT_FIELD_VALUE',
        'MISSING_FIELD_NAME',
        'INVALID_FIELD_NAME',
      ].includes(error.code)
    ) {
      res.status(400).json({
        code: 'InvalidMultipart',
        error: 'Invalid multipart upload',
      });
      return;
    }
  }
  if (error instanceof RetryableHttpError) {
    res.setHeader('Retry-After', String(error.retryAfter));
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({
      code:
        error.code ??
        (error.status === 403
          ? 'AccessDenied'
          : error.status >= 500
            ? 'InternalError'
            : 'BadRequest'),
      error: error.message,
    });
    return;
  }
  operationalLog({statusClass: '5xx',result: 'failure',errorCode: 'InternalError',latencyBucket: 'unknown'});
  res.status(500).json({code: 'InternalError', error: 'Internal server error'});
}

export function mountFlowdocRoutes(
  app: express.Express,
  deps: {
    history: HistoryRecorder;
    /**
     * Per-instance rate limiter for these expensive transfers, applied
     * before the semaphores (api.ts passes its expensive-endpoint bucket).
     * Optional so tests can mount the routes bare.
     */
    expensiveRateLimit?: RequestHandler;
  },
): void {
  const router = express.Router();
  const limits = env.FLOWDOC_LIMITS;
  const expensive =
    deps.expensiveRateLimit === undefined ? [] : [deps.expensiveRateLimit];
  const exportSemaphore = new RouteSemaphore(limits.exportConcurrency);
  const importSemaphore = new RouteSemaphore(limits.importConcurrency);
  const exportLifecycle = requestLifecycle(
    'export',
    exportSemaphore,
    limits.exportConcurrency,
    limits.maxRequestDurationMs,
  );
  const importLifecycle = requestLifecycle(
    'import',
    importSemaphore,
    limits.importConcurrency,
    limits.maxRequestDurationMs,
  );
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: limits.maxBytes,
      files: 1,
      fields: 8,
      parts: 12,
      fieldSize: 4096,
    },
  }).single('file');

  const authorizeExport = asyncRoute(async (req, res, next) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new HttpError(400, 'Invalid document id', 'InvalidKey');
    }
    const profile = readProfile(req.query.profile);
    const includeHistory = readBoolean(
      req.query.includeHistory,
      false,
      'InvalidProfileOption',
    );
    if (profile === 'content' && includeHistory) {
      throw new FlowdocError(
        400,
        'InvalidProfileOption',
        'The content profile cannot include history',
      );
    }
    const claims = await requireDocumentAccess(
      req,
      id,
      profile === 'archive' ? 'owner' : 'read',
    );
    await enforceQuota({
      actorId: claims.actor.id,
      bucket: claims.bucket,
      direction: 'export',
      documentId: id,
      includeHistory,
      profile,
    });
    res.locals.flowdocExport = {claims, id, includeHistory, profile};
    next();
  });

  router.get(
    '/api/documents/:id/export',
    ...expensive,
    exportLifecycle,
    authorizeExport,
    occupy(),
    asyncRoute(async (_req, res) => {
      const context = requestContext(res);
      const {claims, id, includeHistory, profile} = res.locals.flowdocExport;
      const result = await exportFlowdoc(
        deps.history,
        id,
        {includeHistory, limits, profile, signal: context.signal},
        claims.actor,
      );
      if (context.signal.aborted || res.destroyed) {
        return;
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Length', String(result.bytes.length));
      res.setHeader('Content-Disposition', contentDisposition(result.filename));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-FlowDoc-Format-Version', String(FLOWDOC_FORMAT_VERSION));
      res.setHeader('X-FlowDoc-Profile', result.manifest.profile);
      res.setHeader(
        'X-FlowDoc-Revision',
        result.manifest.source.revision === null
          ? ''
          : String(result.manifest.source.revision),
      );
      res.removeHeader('ETag');
      res.removeHeader('Accept-Ranges');
      res.status(200).end(result.bytes);
    }),
  );

  const authorizeImport = asyncRoute(async (req, res, next) => {
    const bucket = validateBucketName(req.params.bucket);
    const scope = await resolveScopeAccess(req, bucket);
    if (scope.documentId !== undefined) {
      throw new AccessDeniedError('Document tokens cannot import documents');
    }
    assertBucketExists(await getBucket(bucket));
    if (
      !scope.admin &&
      (scope.bucket !== bucket || !hasCapability(scope.role, 'write'))
    ) {
      throw new AccessDeniedError('Bucket write access is required');
    }
    res.locals.flowdocScope = scope;
    res.locals.flowdocBucket = bucket;
    res.locals.flowdocImportMetadata = readImportRequestMetadata(req);
    next();
  });

  const importQuota = asyncRoute(async (_req, res, next) => {
    const scope = res.locals.flowdocScope as RequestScope;
    await enforceQuota({
      actorId: scope.actor.id,
      bucket: res.locals.flowdocBucket as string,
      direction: 'import',
      documentId: null,
      includeHistory: true,
      profile: 'archive',
    });
    next();
  });

  router.post(
    '/api/buckets/:bucket/documents/import',
    ...expensive,
    importLifecycle,
    authorizeImport,
    importQuota,
    occupy(),
    upload,
    asyncRoute(async (req, res) => {
      const context = requestContext(res);
      const scope = res.locals.flowdocScope as RequestScope;
      const bucket = res.locals.flowdocBucket as string;
      const metadata = res.locals.flowdocImportMetadata as ImportRequestMetadata;
      const file = req.file;
      if (file === undefined) {
        throw new FlowdocError(400, 'MissingFile', 'A FlowDoc file is required');
      }
      const body = req.body as Record<string, unknown>;
      const mode = readField(body, 'mode') ?? 'new';
      if (mode !== 'new') {
        throw new FlowdocError(
          400,
          'UnsupportedImportMode',
          'Import mode must be "new"',
        );
      }
      const key = readField(body, 'key');
      const validatedKey = key === undefined ? undefined : validateKey(key);
      if (validatedKey !== undefined) {
        assertTreeDestinationNamespaceAllowed(validatedKey);
      }
      if (
        validatedKey !== undefined &&
        !scope.admin &&
        !scopeContains(scope, {bucket, key: validatedKey})
      ) {
        throw new AccessDeniedError('Key is outside the token scope');
      }
      const result = await importFlowdoc(
        file.buffer,
        {
          allocateKey: allocateKeyFor(scope, bucket),
          bucket,
          includeHistory: readBoolean(body.includeHistory, true, 'InvalidMultipart'),
          ...(validatedKey === undefined ? {} : {key: validatedKey}),
          limits,
          mode,
          signal: context.signal,
          ...metadata,
          ...(readField(body, 'title') === undefined
            ? {}
            : {title: readField(body, 'title')}),
        },
        scope.actor,
      );
      if (context.signal.aborted || res.destroyed) {
        return;
      }
      res.status(201).json(result);
    }),
  );

  router.use(flowdocErrorHandler);
  app.use(router);
}
