import type {PdfDocumentHandle, PdfRenderer} from '../../renderer';
import type {PdfPageInfo, PdfTextChar} from '../../types';
import {
  errorMessage,
  type PdfWorkerRequest,
  type PdfWorkerResponse,
  type PdfWorkerTileResult,
} from './protocol';

const DEFAULT_ENGINE_WASM_URL = new URL('./engine/pdfium.wasm', import.meta.url);
const DEFAULT_FACADE_WASM_URL = new URL(
  './engine/pdfium_wasm_bg.wasm',
  import.meta.url,
);

export const PDF_WORKER_REQUEST_TIMEOUT_MS = 30_000;

export class PdfWorkerTimeoutError extends Error {
  readonly code = 'PdfWorkerTimeout';

  constructor(readonly operation: PdfWorkerRequest['op']) {
    super(
      `PDF worker ${operation} timed out after ${PDF_WORKER_REQUEST_TIMEOUT_MS} ms.`,
    );
    this.name = 'PdfWorkerTimeoutError';
  }
}

export type CreateWorkerPdfRendererOptions = {
  workerFactory?: () => Worker;
  /** Overrides the packaged module worker (`dist/pdfWorker.js`). */
  workerUrl?: string | URL;
  /** Overrides the packaged PDFium engine binary. */
  engineWasmUrl?: string | URL;
  /** Overrides the packaged Rust facade binary. */
  facadeWasmUrl?: string | URL;
};

type EngineBinaries = {
  wasmBinary: ArrayBuffer;
  facadeWasmBinary: ArrayBuffer;
};

type WorkerRequestWithoutId = PdfWorkerRequest extends infer Request
  ? Request extends PdfWorkerRequest
    ? Omit<Request, 'id'>
    : never
  : never;

// Keep the default worker construction statically analyzable: Vite only emits
// and rewrites a worker when it sees `new Worker(new URL(...), ...)` with a
// literal path. The override path is the host's responsibility.
function defaultWorkerFactory(): Worker {
  return new Worker(new URL('./pdfWorker.js', import.meta.url), {
    type: 'module',
  });
}

async function fetchBinary(url: string | URL): Promise<ArrayBuffer> {
  const response = await fetch(url, {credentials: 'same-origin'});
  if (!response.ok) {
    throw new Error(`Unable to fetch PDFium WASM: HTTP ${response.status}`);
  }
  return response.arrayBuffer();
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(String(reason));
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

class WorkerConnection {
  private readonly pending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 0;
  private discarded = false;

  constructor(private readonly worker: Worker) {
    worker.onmessage = (event: MessageEvent<PdfWorkerResponse>) => {
      const response = event.data;
      const request = this.pending.get(response.id);
      if (request === undefined) return;
      this.pending.delete(response.id);
      clearTimeout(request.timeout);
      if (response.ok) {
        request.resolve(response.result);
      } else {
        const failure = new Error(
          response.error ?? 'The PDF worker operation failed.',
        );
        if (response.errorName !== undefined) failure.name = response.errorName;
        if (response.errorCode !== undefined) {
          Object.assign(failure, {code: response.errorCode});
        }
        request.reject(failure);
        if (response.fatal) {
          this.discard(failure);
        }
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      event.preventDefault();
      this.discard(new Error(event.message || 'The PDF worker crashed.'));
    };
    worker.onmessageerror = () => {
      this.discard(new Error('The PDF worker returned an unreadable message.'));
    };
    // Web Workers do not currently expose Node-style exit events, but hosts
    // that do can surface a non-zero exit through the same recovery path.
    worker.addEventListener('exit', ((event: Event & {code?: number}) => {
      if (event.code !== undefined && event.code !== 0) {
        this.discard(new Error(`The PDF worker exited with code ${event.code}.`));
      }
    }) as EventListener);
  }

  request<T>(
    request: WorkerRequestWithoutId,
    transfer: Transferable[] = [],
  ): Promise<T> {
    if (this.discarded) {
      return Promise.reject(new Error('The PDF worker is no longer available.'));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.discard(new PdfWorkerTimeoutError(request.op));
      }, PDF_WORKER_REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (result) => resolve(result as T),
        reject,
        timeout,
      });
      try {
        this.worker.postMessage({...request, id} as PdfWorkerRequest, transfer);
      } catch (error: unknown) {
        clearTimeout(timeout);
        this.pending.delete(id);
        const failure = new Error(errorMessage(error));
        this.discard(failure);
        reject(failure);
      }
    });
  }

  close(): void {
    if (this.discarded) return;
    try {
      this.worker.postMessage({id: ++this.nextId, op: 'close'});
    } finally {
      this.discard(new Error('The PDF document is closed.'));
    }
  }

  discard(error: Error): void {
    if (this.discarded) return;
    this.discarded = true;
    this.worker.terminate();
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.pending.clear();
  }
}

/** Creates one isolated PDFium worker for every opened document. */
export function createWorkerPdfRenderer(
  options: CreateWorkerPdfRendererOptions = {},
): PdfRenderer {
  const workerFactory =
    options.workerFactory ??
    (options.workerUrl === undefined
      ? defaultWorkerFactory
      : () => new Worker(options.workerUrl!, {type: 'module'}));
  const engineWasmUrl = options.engineWasmUrl ?? DEFAULT_ENGINE_WASM_URL;
  const facadeWasmUrl = options.facadeWasmUrl ?? DEFAULT_FACADE_WASM_URL;
  let binariesPromise: Promise<EngineBinaries> | null = null;

  const ensureBinaries = (): Promise<EngineBinaries> => {
    if (binariesPromise === null) {
      binariesPromise = Promise.all([
        fetchBinary(engineWasmUrl),
        fetchBinary(facadeWasmUrl),
      ])
        .then(([wasmBinary, facadeWasmBinary]) => ({
          wasmBinary,
          facadeWasmBinary,
        }))
        .catch((error: unknown) => {
          binariesPromise = null;
          throw error;
        });
    }
    return binariesPromise;
  };

  return {
    async open(bytes: ArrayBuffer | Uint8Array, signal?: AbortSignal) {
      // In particular, a pre-aborted open must not even construct a worker.
      throwIfAborted(signal);
      const binaries = await ensureBinaries();
      throwIfAborted(signal);

      const data = bytes instanceof ArrayBuffer
        ? bytes.slice(0)
        : new Uint8Array(bytes).buffer;
      const connection = new WorkerConnection(workerFactory());
      const abort = () => connection.discard(abortError(signal!));
      signal?.addEventListener('abort', abort, {once: true});
      try {
        // The renderer fetches once, but transfer requires a fresh copy for
        // each document because posting detaches these exact source buffers.
        const wasmBinary = binaries.wasmBinary.slice(0);
        const facadeWasmBinary = binaries.facadeWasmBinary.slice(0);
        const opened = await connection.request<{pageCount: number}>(
          {
            op: 'open',
            bytes: data,
            wasmBinary,
            facadeWasmBinary,
          },
          [data, wasmBinary, facadeWasmBinary],
        );
        throwIfAborted(signal);

        let closed = false;
        const assertOpen = (operation: string): void => {
          if (closed) {
            throw new Error(`The PDF document is closed; ${operation} is unavailable.`);
          }
        };
        const handle: PdfDocumentHandle = {
          pageCount() {
            assertOpen('pageCount');
            return opened.pageCount;
          },
          async pageInfo(page) {
            assertOpen('pageInfo');
            return connection.request<PdfPageInfo>({op: 'pageInfo', page});
          },
          async renderTile(page, clip, scale, rotation) {
            assertOpen('renderTile');
            const result = await connection.request<PdfWorkerTileResult>({
              op: 'renderTile',
              page,
              clip,
              scale,
              rotation,
            });
            if (result.bitmap !== undefined) return result.bitmap;
            if (result.rgba === undefined) {
              throw new Error('The PDF worker returned no tile data.');
            }
            const rgba = new Uint8Array(result.rgba);
            if (rgba.byteLength !== result.width * result.height * 4) {
              throw new Error('The PDF worker returned invalid tile data.');
            }
            return new ImageData(
              new Uint8ClampedArray(rgba),
              result.width,
              result.height,
            );
          },
          async textPage(page) {
            assertOpen('textPage');
            return connection.request<PdfTextChar[]>({op: 'textPage', page});
          },
          close() {
            if (closed) return;
            closed = true;
            signal?.removeEventListener('abort', abort);
            connection.close();
          },
        };
        signal?.removeEventListener('abort', abort);
        return handle;
      } catch (error: unknown) {
        signal?.removeEventListener('abort', abort);
        connection.discard(
          error instanceof Error ? error : new Error(String(error)),
        );
        throw error;
      }
    },
  };
}
