import {randomUUID} from 'node:crypto';

import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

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
import {FlowdocError} from './flowdoc/errors.js';
import {exportFlowdoc} from './flowdoc/export-service.js';
import {importFlowdoc} from './flowdoc/import-service.js';
import {FLOWDOC_FORMAT_VERSION, type FlowdocProfile} from './flowdoc/types.js';
import type {HistoryRecorder} from './history.js';
import {scopeContains, slugify, validateBucketName, validateKey} from './scope.js';
import {AccessDeniedError, HttpError} from './types.js';

const QUOTA_WINDOW_MS = 60 * 60 * 1000;
const IMPORT_QUOTA = 10;
const EXPORT_QUOTA = 30;
const MAX_QUEUE_WAIT_MS = 30_000;
const MAX_QUEUE_LENGTH = 100;
const MAX_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 4096;
const MAX_FIELDS = 8;
const MAX_PARTS = 12;
const REQUEST_ABORTED = Symbol('request-aborted');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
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

function occupy(semaphore: RouteSemaphore): RequestHandler {
  return (req, res, next) => {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    let acquired = false;
    let released = false;
    const release = (): void => {
      if (acquired && !released) {
        released = true;
        semaphore.release();
      }
    };
    const cleanup = (): void => {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
      res.removeListener('finish', release);
      res.removeListener('close', release);
    };

    req.once('aborted', abort);
    res.once('close', abort);
    res.once('finish', release);
    res.once('close', release);

    semaphore.acquire(controller.signal).then(
      () => {
        acquired = true;
        cleanupWaitListeners();
        next();
      },
      (error: unknown) => {
        cleanup();
        if (error !== REQUEST_ABORTED && !req.aborted && !res.destroyed) {
          next(error);
        }
      },
    );

    function cleanupWaitListeners(): void {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    }
  };
}

type MultipartFile = {buffer: Buffer};
type MultipartResult = {
  body: Record<string, string | string[]>;
  file?: MultipartFile;
};

type CurrentPart = {
  chunks: Buffer[];
  file: boolean;
  name: string;
  size: number;
};

/** Streaming multipart parser with Multer-compatible route limits. */
class MultipartParser {
  private buffer: Buffer = Buffer.alloc(0);
  private current: CurrentPart | null = null;
  private readonly delimiter: Buffer;
  private fields = 0;
  private files = 0;
  private parts = 0;
  private state: 'preamble' | 'headers' | 'body' | 'done' = 'preamble';
  private readonly result: MultipartResult = {body: {}};

  constructor(boundary: string, private readonly maxFileBytes: number) {
    this.delimiter = Buffer.from(`--${boundary}`, 'utf8');
  }

  push(chunk: Buffer): void {
    if (this.state === 'done') {
      return;
    }
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.process();
  }

  end(): MultipartResult {
    if (this.state !== 'done') {
      throw invalidMultipart('Malformed or truncated multipart body');
    }
    return this.result;
  }

  private process(): void {
    while (this.state !== 'done') {
      if (this.state === 'preamble' && !this.readPreamble()) {
        return;
      }
      if (this.state === 'headers' && !this.readHeaders()) {
        return;
      }
      if (this.state === 'body' && !this.readBody()) {
        return;
      }
    }
  }

  private readPreamble(): boolean {
    const index = this.buffer.indexOf(this.delimiter);
    if (index === -1) {
      if (this.buffer.length > this.delimiter.length + 4) {
        this.buffer = this.buffer.subarray(-this.delimiter.length);
      }
      return false;
    }
    const suffix = index + this.delimiter.length;
    if (this.buffer.length < suffix + 2) {
      return false;
    }
    if (this.buffer.subarray(suffix, suffix + 2).equals(Buffer.from('--'))) {
      this.state = 'done';
      this.buffer = Buffer.alloc(0);
      return true;
    }
    if (this.buffer.subarray(suffix, suffix + 2).equals(Buffer.from('\r\n'))) {
      this.buffer = this.buffer.subarray(suffix + 2);
      this.state = 'headers';
      return true;
    }
    throw invalidMultipart('Invalid multipart boundary');
  }

  private readHeaders(): boolean {
    const end = this.buffer.indexOf('\r\n\r\n');
    if (end === -1) {
      if (this.buffer.length > MAX_PART_HEADER_BYTES) {
        throw invalidMultipart('Multipart part headers are too large');
      }
      return false;
    }
    if (end > MAX_PART_HEADER_BYTES) {
      throw invalidMultipart('Multipart part headers are too large');
    }
    const header = this.buffer.subarray(0, end).toString('utf8');
    this.buffer = this.buffer.subarray(end + 4);
    const disposition = header
      .split('\r\n')
      .find((line) => /^content-disposition\s*:/i.test(line));
    if (disposition === undefined || !/form-data/i.test(disposition)) {
      throw invalidMultipart('Multipart part has no form-data disposition');
    }
    const name = /(?:^|;)\s*name="([^"]*)"/i.exec(disposition)?.[1];
    if (name === undefined) {
      throw invalidMultipart('Multipart part has no field name');
    }
    const file = /(?:^|;)\s*filename="[^"]*"/i.test(disposition);

    this.parts += 1;
    if (this.parts > MAX_PARTS) {
      throw invalidMultipart('Too many multipart parts');
    }
    if (file) {
      this.files += 1;
      if (this.files > 1 || name !== 'file') {
        throw invalidMultipart('Expected exactly one file part named "file"');
      }
    } else {
      this.fields += 1;
      if (this.fields > MAX_FIELDS) {
        throw invalidMultipart('Too many multipart fields');
      }
    }
    this.current = {chunks: [], file, name, size: 0};
    this.state = 'body';
    return true;
  }

  private readBody(): boolean {
    const marker = Buffer.concat([Buffer.from('\r\n'), this.delimiter]);
    let index = this.buffer.indexOf(marker);
    while (index !== -1) {
      const suffix = index + marker.length;
      if (this.buffer.length < suffix + 2) {
        if (index > 0) {
          this.append(this.buffer.subarray(0, index));
          this.buffer = this.buffer.subarray(index);
        }
        return false;
      }
      const ending = this.buffer.subarray(suffix, suffix + 2);
      if (ending.equals(Buffer.from('\r\n')) || ending.equals(Buffer.from('--'))) {
        break;
      }
      index = this.buffer.indexOf(marker, index + 1);
    }

    if (index === -1) {
      const keep = marker.length + 1;
      if (this.buffer.length > keep) {
        const emit = this.buffer.length - keep;
        this.append(this.buffer.subarray(0, emit));
        this.buffer = this.buffer.subarray(emit);
      }
      return false;
    }

    const suffix = index + marker.length;
    const ending = this.buffer.subarray(suffix, suffix + 2);
    this.append(this.buffer.subarray(0, index));
    this.finishPart();
    if (ending.equals(Buffer.from('--'))) {
      this.state = 'done';
      this.buffer = Buffer.alloc(0);
    } else {
      this.buffer = this.buffer.subarray(suffix + 2);
      this.state = 'headers';
    }
    return true;
  }

  private append(bytes: Buffer): void {
    if (this.current === null || bytes.length === 0) {
      return;
    }
    this.current.size += bytes.length;
    if (this.current.file && this.current.size > this.maxFileBytes) {
      throw new FlowdocError(
        413,
        'PayloadTooLarge',
        'FlowDoc archive exceeds the configured file size limit',
      );
    }
    if (!this.current.file && this.current.size > MAX_FIELD_BYTES) {
      throw invalidMultipart('Multipart field exceeds 4096 bytes');
    }
    this.current.chunks.push(bytes);
  }

  private finishPart(): void {
    const part = this.current;
    this.current = null;
    if (part === null) {
      return;
    }
    const bytes = Buffer.concat(part.chunks);
    if (part.file) {
      this.result.file = {buffer: bytes};
      return;
    }
    const previous = this.result.body[part.name];
    const value = bytes.toString('utf8');
    this.result.body[part.name] =
      previous === undefined
        ? value
        : Array.isArray(previous)
          ? [...previous, value]
          : [previous, value];
  }
}

function multipartBoundary(contentType: string | undefined): string {
  if (contentType === undefined || !/^multipart\/form-data\s*;/i.test(contentType)) {
    throw invalidMultipart('Expected multipart/form-data');
  }
  const match = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(
    contentType.slice(contentType.indexOf(';')),
  );
  const boundary = match?.[1] ?? match?.[2];
  if (boundary === undefined || boundary.length === 0 || boundary.length > 70) {
    throw invalidMultipart('Invalid multipart boundary');
  }
  return boundary;
}

function parseMultipart(req: Request): Promise<MultipartResult> {
  const parser = new MultipartParser(
    multipartBoundary(req.headers['content-type']),
    env.FLOWDOC_LIMITS.maxBytes,
  );
  const maxBodyBytes = env.FLOWDOC_LIMITS.maxBytes + MAX_MULTIPART_OVERHEAD_BYTES;
  let received = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const succeed = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        resolve(parser.end());
      } catch (error) {
        reject(error);
      }
    };
    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      // Discard the untrusted remainder without buffering it so the error can
      // still be returned on clients that are streaming an oversized upload.
      req.once('error', () => undefined);
      req.resume();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > maxBodyBytes) {
        fail(
          new FlowdocError(
            413,
            'PayloadTooLarge',
            'Multipart request exceeds the configured size limit',
          ),
        );
        return;
      }
      try {
        parser.push(chunk);
      } catch (error) {
        fail(error);
      }
    };
    const onEnd = (): void => succeed();
    const onError = (error: unknown): void => fail(error);
    const onAborted = (): void => fail(REQUEST_ABORTED);

    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
    req.once('aborted', onAborted);
  });
}

function upload(): RequestHandler {
  return (req, res, next) => {
    req.setTimeout(env.FLOWDOC_LIMITS.maxRequestDurationMs, () => {
      req.destroy();
    });
    parseMultipart(req).then(
      (parsed) => {
        req.body = parsed.body;
        if (parsed.file !== undefined) {
          (req as Request & {file?: MultipartFile}).file = parsed.file;
        }
        next();
      },
      (error: unknown) => {
        if (error !== REQUEST_ABORTED && !req.aborted && !res.destroyed) {
          next(error);
        }
      },
    );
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
  if (error instanceof RetryableHttpError) {
    res.setHeader('Retry-After', String(error.retryAfter));
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({
      code: error.code ?? (error.status >= 500 ? 'InternalError' : 'BadRequest'),
      error: error.message,
    });
    return;
  }
  console.error(error);
  res.status(500).json({code: 'InternalError', error: 'Internal server error'});
}

export function mountFlowdocRoutes(
  app: express.Express,
  deps: {history: HistoryRecorder},
): void {
  const router = express.Router();
  const limits = env.FLOWDOC_LIMITS;
  const exportSemaphore = new RouteSemaphore(limits.exportConcurrency);
  const importSemaphore = new RouteSemaphore(limits.importConcurrency);

  const authorizeExport = asyncRoute(async (req, res, next) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new HttpError(400, 'Invalid document id', 'NoSuchKey');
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
    authorizeExport,
    occupy(exportSemaphore),
    asyncRoute(async (_req, res) => {
      const {claims, id, includeHistory, profile} = res.locals.flowdocExport;
      const result = await exportFlowdoc(
        deps.history,
        id,
        {includeHistory, limits, profile},
        claims.actor,
      );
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
    authorizeImport,
    importQuota,
    occupy(importSemaphore),
    upload(),
    asyncRoute(async (req, res) => {
      const scope = res.locals.flowdocScope as RequestScope;
      const bucket = res.locals.flowdocBucket as string;
      const file = (req as Request & {file?: MultipartFile}).file;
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
          ...(readField(body, 'title') === undefined
            ? {}
            : {title: readField(body, 'title')}),
        },
        scope.actor,
      );
      res.status(201).json(result);
    }),
  );

  router.use(flowdocErrorHandler);
  app.use(router);
}
