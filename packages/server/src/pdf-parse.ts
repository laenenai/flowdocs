import {Worker} from 'node:worker_threads';

import {
  MalformedPdfError,
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  PdfParseBusyError,
  PdfParseTimeoutError,
  PdfParseWorkerError,
  PdfTooManyPagesError,
} from './assets-types.js';
import {env} from './env.js';
import {recordPdfOom, recordPdfParseFailure, recordPdfWorkerCrash} from './metrics.js';
import {
  parsePdfCore,
  type PdfParseCoreOutcome,
  type PdfParseCoreResult,
} from './pdf-parse-core.mjs';

export class AssetTooLargeError extends Error {
  constructor(message = 'Asset is too large', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AssetTooLargeError';
  }
}

export type PdfLimits = {
  maxBytes: number;
  maxPages: number;
  /** Cooperative deadline for pdf-lib parsing, in milliseconds. */
  parseBudgetMs: number;
};

/** Default cooperative time budget for parsing one uploaded PDF. */
export const PDF_PARSE_BUDGET_MS = 10_000;

export type ProcessedPdf = PdfParseCoreResult & {
  bytes: Buffer;
};

type ReleaseParseSlot = () => void;
type QueuedParse = {
  start: () => void;
  timer: NodeJS.Timeout;
};

let activeParseWorkers = 0;
const parseQueue: QueuedParse[] = [];
let testWorkerFactory: (() => Worker) | undefined;

/** @internal Test-only worker factory; never exposed through the HTTP API. */
export function __setPdfParseWorkerFactoryForTests(
  factory: (() => Worker) | undefined,
): void {
  testWorkerFactory = factory;
}

function newSlotRelease(): ReleaseParseSlot {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeParseWorkers -= 1;
    // Synchronous FIFO promotion keeps every admission accounted for. The
    // queued timer is cleared before its parse enters the active phase.
    parseQueue.shift()?.start();
  };
}

function acquireParseSlot(): Promise<ReleaseParseSlot> {
  if (activeParseWorkers < env.PDF_PARSE_MAX_CONCURRENCY) {
    activeParseWorkers += 1;
    return Promise.resolve(newSlotRelease());
  }

  return new Promise<ReleaseParseSlot>((resolve, reject) => {
    if (parseQueue.length >= env.PDF_PARSE_QUEUE_LIMIT) {
      recordPdfParseFailure('busy');
      reject(new PdfParseBusyError('PDF parser queue is full; retry later'));
      return;
    }

    const queued: QueuedParse = {
      start: () => {
        clearTimeout(queued.timer);
        activeParseWorkers += 1;
        resolve(newSlotRelease());
      },
      timer: setTimeout(() => {
        const index = parseQueue.indexOf(queued);
        if (index !== -1) parseQueue.splice(index, 1);
        recordPdfParseFailure('busy');
        reject(
          new PdfParseBusyError(
            'PDF parser queue wait timed out; retry later',
          ),
        );
      }, env.PDF_PARSE_QUEUE_TIMEOUT_MS),
    };
    parseQueue.push(queued);
  });
}

function errorFromCode(code: string, message: string): Error {
  switch (code) {
    case 'ASSET_TOO_LARGE':
      return new AssetTooLargeError(message);
    case 'MALFORMED_PDF':
      recordPdfParseFailure('malformed');
      return new MalformedPdfError(message);
    case 'PDF_TOO_MANY_PAGES':
      recordPdfParseFailure('too_many_pages');
      return new PdfTooManyPagesError(message);
    default:
      return workerFailure(message);
  }
}

function workerFailure(message: string, options?: ErrorOptions): PdfParseWorkerError {
  recordPdfParseFailure('worker');
  return new PdfParseWorkerError(message, options);
}

function isMemoryExhaustion(error: unknown): boolean {
  const candidate = error as {code?: unknown; message?: unknown};
  return candidate?.code === 'ERR_WORKER_OUT_OF_MEMORY' ||
    (typeof candidate?.message === 'string' &&
      /(?:out of memory|heap limit|allocation failed|memory exhaustion)/i.test(candidate.message));
}

function callerBytes(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The PDF magic header, sniffed at offset 0; Content-Type is never trusted. */
export function looksLikePdf(input: Buffer): boolean {
  return (
    Buffer.isBuffer(input) &&
    input.subarray(0, 5).toString('latin1') === '%PDF-'
  );
}

/**
 * Pure synchronous-request-side parser retained for focused unit tests and
 * trusted internal imports. Untrusted uploads use parsePdfIsolated instead.
 */
export async function processPdf(
  input: Buffer,
  limits: Partial<PdfLimits> = {},
): Promise<ProcessedPdf> {
  const outcome = await parsePdfCore(input, {
    maxBytes: limits.maxBytes ?? PDF_MAX_BYTES,
    maxPages: limits.maxPages ?? PDF_MAX_PAGES,
    parseBudgetMs: limits.parseBudgetMs ?? PDF_PARSE_BUDGET_MS,
  });
  if (!outcome.ok) {
    throw errorFromCode(outcome.code, outcome.message);
  }
  return {...outcome.result, bytes: input};
}

function workerUrl(): {url: URL; typeScript: boolean} {
  const typeScript = new URL(import.meta.url).pathname.endsWith('.ts');
  return {
    typeScript,
    url: new URL(
      typeScript ? './pdf-parse-worker.ts' : './pdf-parse-worker.js',
      import.meta.url,
    ),
  };
}

/**
 * Parse one untrusted PDF in a fresh, memory-bounded worker. The input is
 * copied before its ArrayBuffer is transferred, so caller-owned bytes are
 * never detached. A hard deadline always terminates the worker; there is no
 * synchronous-parser fallback.
 */
async function runPdfWorker(
  bytes: Uint8Array,
  limits: PdfLimits,
): Promise<ProcessedPdf> {
  const transferableBytes = Uint8Array.from(bytes);
  const source = workerUrl();
  let worker: Worker;
  try {
    worker = testWorkerFactory
      ? testWorkerFactory()
      : new Worker(source.url, {
          // tsx executes source workers during development and Vitest. Compiled
          // production workers need no loader and resolve beside dist/pdf-parse.js.
          ...(source.typeScript ? {execArgv: ['--import', 'tsx']} : {}),
          resourceLimits: {
            maxOldGenerationSizeMb: env.PDF_PARSE_WORKER_MEMORY_MB,
          },
        });
  } catch (error) {
    recordPdfWorkerCrash('fatal');
    if (isMemoryExhaustion(error)) recordPdfOom();
    throw workerFailure('Unable to start PDF parse worker', {cause: error});
  }

  return new Promise<ProcessedPdf>((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      void worker.terminate();
      complete();
    };
    const deadline = setTimeout(() => {
      recordPdfParseFailure('timeout');
      settle(() =>
        reject(
          new PdfParseTimeoutError(
            `PDF parsing exceeded ${env.PDF_PARSE_HARD_DEADLINE_MS}ms`,
          ),
        ),
      );
    }, env.PDF_PARSE_HARD_DEADLINE_MS);

    worker.once('message', (outcome: PdfParseCoreOutcome) => {
      settle(() => {
        if (outcome.ok) {
          resolve({...outcome.result, bytes: callerBytes(bytes)});
        } else {
          reject(errorFromCode(outcome.code, outcome.message));
        }
      });
    });
    worker.once('error', (error) => {
      if (settled) return;
      recordPdfWorkerCrash('error');
      if (isMemoryExhaustion(error)) recordPdfOom();
      settle(() => reject(workerFailure('PDF parse worker failed', {cause: error})));
    });
    worker.once('messageerror', (error) => {
      if (settled) return;
      recordPdfWorkerCrash('messageerror');
      settle(() => reject(workerFailure('PDF parse worker response could not be deserialized', {cause: error})));
    });
    worker.once('exit', (code) => {
      if (settled) return;
      recordPdfWorkerCrash('exit');
      // 128+SIGABRT (134) and 128+SIGKILL (137) are the conventional exit
      // statuses left by an aborted heap or a cgroup OOM kill.
      if (code === 134 || code === 137) recordPdfOom();
      settle(() =>
        reject(workerFailure(`PDF parse worker exited before returning a result (code ${code})`)),
      );
    });

    try {
      worker.postMessage({bytes: transferableBytes, limits}, [
        transferableBytes.buffer,
      ]);
    } catch (error) {
      recordPdfWorkerCrash('fatal');
      if (isMemoryExhaustion(error)) recordPdfOom();
      settle(() => reject(workerFailure('Unable to send PDF to parse worker', {cause: error})));
    }
  });
}

export async function parsePdfIsolated(
  bytes: Uint8Array,
  limits: PdfLimits,
): Promise<ProcessedPdf> {
  const release = await acquireParseSlot();
  try {
    return await runPdfWorker(bytes, limits);
  } finally {
    release();
  }
}

