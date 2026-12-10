// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createPdfiumRenderer} from '../pdfiumRenderer';
import type {PdfDocumentHandle} from '../../renderer';
import {
  createWorkerPdfRenderer,
  PDF_WORKER_REQUEST_TIMEOUT_MS,
  PdfWorkerTimeoutError,
} from './workerRenderer';

type ProtocolRequest = {
  id: number;
  op: 'open' | 'pageInfo' | 'renderTile' | 'textPage' | 'close';
  [key: string]: unknown;
};

type ProtocolResponse = {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
  fatal?: boolean;
};

class FakeImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(data: Uint8ClampedArray, width: number, height: number) {
    this.data = data;
    this.width = width;
    this.height = height;
  }
}

class FakeWorker {
  static instances: FakeWorker[] = [];

  readonly messages: Array<{
    message: ProtocolRequest;
    transfer: Transferable[];
  }> = [];
  readonly transfers: Transferable[][] = [];
  terminated = false;
  terminationCount = 0;
  silent = false;
  postError: Error | null = null;
  bitmap: ImageBitmap | null = null;
  readonly responseTransfers: Transferable[][] = [];
  private exitListener: EventListener | null = null;
  onmessage: ((event: MessageEvent<ProtocolResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: ProtocolRequest, transfer: Transferable[] = []): void {
    if (this.postError !== null) throw this.postError;
    this.messages.push({message, transfer});
    this.transfers.push(transfer);
    if (message.op === 'close' || this.silent) return;

    let result: unknown;
    switch (message.op) {
      case 'open':
        result = {pageCount: 2};
        break;
      case 'pageInfo':
        result = {
          widthPt: 612,
          heightPt: 792,
          rotation: 0,
          mediaBox: {x: 0, y: 0, w: 612, h: 792},
          cropBox: {x: 0, y: 0, w: 612, h: 792},
          userUnit: 1,
        };
        break;
      case 'renderTile':
        result = this.bitmap === null
          ? {
              width: 1,
              height: 1,
              rgba: new Uint8Array([1, 2, 3, 255]).buffer,
            }
          : {width: 1, height: 1, bitmap: this.bitmap};
        break;
      case 'textPage':
        result = [
          {unicode: 65, x: 1, y: 2, w: 3, h: 4, size: 12, dir: 0},
        ];
        break;
    }
    if (message.op === 'renderTile') {
      const tile = result as {bitmap?: ImageBitmap; rgba?: ArrayBuffer};
      this.responseTransfers.push([tile.bitmap ?? tile.rgba!]);
    }
    queueMicrotask(() => {
      this.onmessage?.({
        data: {id: message.id, ok: true, result},
      } as MessageEvent<ProtocolResponse>);
    });
  }

  terminate(): void {
    this.terminated = true;
    this.terminationCount++;
  }

  addEventListener(type: string, listener: EventListener): void {
    if (type === 'exit') this.exitListener = listener;
  }
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }

  exit(code: number): void {
    this.exitListener?.({code} as unknown as Event);
  }

  fail(message = 'PDFium worker crashed'): void {
    this.onerror?.({
      message,
      preventDefault: vi.fn(),
    } as unknown as ErrorEvent);
  }
}

function asWorker(worker: FakeWorker): Worker {
  return worker as unknown as Worker;
}

function operations(worker: FakeWorker): string[] {
  return worker.messages.map(({message}) => message.op);
}

async function openDocument(
  renderer: ReturnType<typeof createWorkerPdfRenderer>,
  signal?: AbortSignal,
): Promise<PdfDocumentHandle> {
  // Abort is a worker-renderer extension of the renderer's one-argument
  // contract. Keep the public factory return type compatible with PdfRenderer.
  const open = renderer.open as (
    bytes: ArrayBuffer | Uint8Array,
    signal?: AbortSignal,
  ) => Promise<PdfDocumentHandle>;
  return open(new Uint8Array([1, 2, 3]), signal);
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([0, 97, 115, 109]))),
  );
});

afterEach(() => {
  FakeWorker.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('createWorkerPdfRenderer', () => {
  it('runs the complete document protocol and terminates on close', async () => {
    vi.stubGlobal('ImageData', FakeImageData);
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });

    const document = await openDocument(renderer);
    const worker = FakeWorker.instances[0];
    expect(document.pageCount()).toBe(2);
    expect(await document.pageInfo(0)).toMatchObject({widthPt: 612});
    const tile = await document.renderTile(
      0,
      {x: 0, y: 0, w: 1, h: 1},
      1,
      0,
    );
    expect(tile).toBeInstanceOf(FakeImageData);
    expect((tile as unknown as FakeImageData).data).toEqual(
      new Uint8ClampedArray([1, 2, 3, 255]),
    );
    expect(await document.textPage(0)).toEqual([
      {unicode: 65, x: 1, y: 2, w: 3, h: 4, size: 12, dir: 0},
    ]);

    document.close();
    document.close();
    expect(operations(worker)).toEqual([
      'open',
      'pageInfo',
      'renderTile',
      'textPage',
      'close',
    ]);
    expect(worker.terminated).toBe(true);

    const open = worker.messages[0];
    expect(open.transfer).toHaveLength(3);
    expect(open.transfer).toContain(open.message.bytes);
    expect(open.transfer).toContain(open.message.wasmBinary);
    expect(open.transfer).toContain(open.message.facadeWasmBinary);
    expect(open.transfer[0]).toBe(open.message.bytes);
    expect(open.transfer[1]).toBe(open.message.wasmBinary);
    expect(open.transfer[2]).toBe(open.message.facadeWasmBinary);
  });

  it('rejects a worker error, discards it, and uses a fresh worker next open', async () => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });
    const document = await openDocument(renderer);
    const crashed = FakeWorker.instances[0];
    const pageInfo = document.pageInfo(0);

    crashed.fail();

    await expect(pageInfo).rejects.toThrow('PDFium worker crashed');
    expect(crashed.terminated).toBe(true);
    await expect(document.pageInfo(0)).rejects.toThrow(/worker/i);

    const replacement = await openDocument(renderer);
    expect(FakeWorker.instances).toHaveLength(2);
    expect(FakeWorker.instances[1]).not.toBe(crashed);
    replacement.close();
  });

  it.each(['messageerror', 'exit'] as const)(
    'discards pending work after %s and replaces the worker',
    async (failureKind) => {
      const renderer = createWorkerPdfRenderer({
        workerFactory: () => asWorker(new FakeWorker()),
      });
      const document = await openDocument(renderer);
      const worker = FakeWorker.instances[0];
      worker.silent = true;
      const pending = document.pageInfo(0);

      if (failureKind === 'messageerror') {
        worker.onmessageerror?.({} as MessageEvent);
      } else {
        worker.exit(1);
      }

      await expect(pending).rejects.toThrow(
        failureKind === 'messageerror'
          ? 'The PDF worker returned an unreadable message.'
          : 'The PDF worker exited with code 1.',
      );
      expect(worker.terminationCount).toBe(1);
      const replacement = await openDocument(renderer);
      expect(FakeWorker.instances).toHaveLength(2);
      replacement.close();
    },
  );

  it('rejects and terminates when postMessage fails', async () => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });
    const document = await openDocument(renderer);
    const worker = FakeWorker.instances[0];
    worker.postError = new Error('structured clone failed');

    await expect(document.pageInfo(0)).rejects.toThrow(
      'structured clone failed',
    );
    await expect(document.textPage(0)).rejects.toThrow(/no longer available/i);
    expect(worker.terminationCount).toBe(1);
  });

  it('terminates when aborted after worker construction', async () => {
    let first = true;
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => {
        const worker = new FakeWorker();
        worker.silent = first;
        first = false;
        return asWorker(worker);
      },
    });
    const controller = new AbortController();
    const opening = openDocument(renderer, controller.signal);
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));

    controller.abort();

    await expect(opening).rejects.toMatchObject({name: 'AbortError'});
    expect(FakeWorker.instances[0].terminationCount).toBe(1);
    const replacement = await openDocument(renderer);
    expect(FakeWorker.instances).toHaveLength(2);
    replacement.close();
  });

  it('ignores duplicate and late responses', async () => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });
    const document = await openDocument(renderer);
    const worker = FakeWorker.instances[0];
    const pagePromise = document.pageInfo(0);
    const pageRequest = worker.messages.find(
      ({message}) => message.op === 'pageInfo',
    )!;
    await expect(pagePromise).resolves.toMatchObject({widthPt: 612});

    const duplicate = {
      data: {
        id: pageRequest.message.id,
        ok: false,
        fatal: true,
        error: 'duplicate response must be ignored',
      },
    } as MessageEvent<ProtocolResponse>;
    worker.onmessage?.(duplicate);
    const textPromise = document.textPage(0);
    worker.onmessage?.(duplicate);
    await expect(textPromise).resolves.toEqual([
      {unicode: 65, x: 1, y: 2, w: 3, h: 4, size: 12, dir: 0},
    ]);
    expect(worker.terminationCount).toBe(0);

    document.close();
    const textRequest = worker.messages.find(
      ({message}) => message.op === 'textPage',
    )!;
    expect(() => worker.onmessage?.({
      data: {id: textRequest.message.id, ok: true, result: []},
    } as MessageEvent<ProtocolResponse>)).not.toThrow();
    expect(worker.terminationCount).toBe(1);
  });

  it('returns an ImageBitmap without copying through ImageData', async () => {
    const bitmap = {width: 1, height: 1, close: vi.fn()} as unknown as ImageBitmap;
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => {
        const worker = new FakeWorker();
        worker.bitmap = bitmap;
        return asWorker(worker);
      },
    });
    const document = await openDocument(renderer);

    const tile = await document.renderTile(
      0,
      {x: 0, y: 0, w: 1, h: 1},
      1,
      0,
    );

    expect(tile).toBe(bitmap);
    expect(FakeWorker.instances[0].responseTransfers).toEqual([[bitmap]]);
    document.close();
  });

  it.each([
    {message: 'RuntimeError: unreachable', name: 'Error', code: undefined},
    {
      message: 'ResourceLimitExceeded: decoded stream exceeds 67108864 bytes',
      name: 'ResourceLimitError',
      code: 'ResourceLimitExceeded',
    },
  ])('rejects every pending request and terminates on fatal response $message', async (fatal) => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });
    const document = await openDocument(renderer);
    const worker = FakeWorker.instances[0];
    worker.silent = true;
    vi.useFakeTimers();
    const pageInfo = document.pageInfo(0);
    const textPage = document.textPage(0);
    let textRejection: unknown;
    void textPage.catch((error: unknown) => {
      textRejection = error;
    });
    const pageRequest = worker.messages.find(
      ({message}) => message.op === 'pageInfo',
    )!;

    worker.onmessage?.({
      data: {
        id: pageRequest.message.id,
        ok: false,
        fatal: true,
        error: fatal.message,
        errorName: fatal.name,
        ...(fatal.code === undefined ? {} : {errorCode: fatal.code}),
      },
    } as unknown as MessageEvent<ProtocolResponse>);

    const expected = {
      name: fatal.name,
      message: fatal.message,
      ...(fatal.code === undefined ? {} : {code: fatal.code}),
    };
    await expect(pageInfo).rejects.toMatchObject(expected);
    await Promise.resolve();
    expect(textRejection).toBeInstanceOf(Error);
    expect(textRejection).toMatchObject(expected);
    expect(worker.terminationCount).toBe(1);

    const replacementPromise = openDocument(renderer);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = await replacementPromise;
    expect(FakeWorker.instances).toHaveLength(2);
    replacement.close();
  });

  it('keeps the worker after an ordinary operation error', async () => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });
    const document = await openDocument(renderer);
    const worker = FakeWorker.instances[0];
    worker.silent = true;
    const pageInfo = document.pageInfo(0);
    const textPage = document.textPage(0);
    const pageRequest = worker.messages.find(
      ({message}) => message.op === 'pageInfo',
    )!;
    const textRequest = worker.messages.find(
      ({message}) => message.op === 'textPage',
    )!;

    worker.onmessage?.({
      data: {
        id: pageRequest.message.id,
        ok: false,
        error: 'RenderFailed: invalid page',
      },
    } as MessageEvent<ProtocolResponse>);

    await expect(pageInfo).rejects.toThrow('RenderFailed: invalid page');
    expect(worker.terminationCount).toBe(0);
    worker.onmessage?.({
      data: {id: textRequest.message.id, ok: true, result: []},
    } as MessageEvent<ProtocolResponse>);
    await expect(textPage).resolves.toEqual([]);
    document.close();
  });

  it('never shares a worker between two documents', async () => {
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });

    const first = await openDocument(renderer);
    const second = await openDocument(renderer);

    expect(FakeWorker.instances).toHaveLength(2);
    expect(operations(FakeWorker.instances[0])).toEqual(['open']);
    expect(operations(FakeWorker.instances[1])).toEqual(['open']);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
    first.close();
    second.close();
  });

  it('rejects a pre-aborted open without creating or posting to a worker', async () => {
    const controller = new AbortController();
    controller.abort();
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => asWorker(new FakeWorker()),
    });

    await expect(openDocument(renderer, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('times out a silent open, terminates once, and replaces the worker', async () => {
    vi.useFakeTimers();
    let hangNextWorker = true;
    const renderer = createWorkerPdfRenderer({
      workerFactory: () => {
        const worker = new FakeWorker();
        worker.silent = hangNextWorker;
        hangNextWorker = false;
        return asWorker(worker);
      },
    });

    let rejection: unknown;
    const opening = openDocument(renderer);
    void opening.catch((error: unknown) => {
      rejection = error;
    });
    await vi.advanceTimersByTimeAsync(PDF_WORKER_REQUEST_TIMEOUT_MS);

    expect(rejection).toBeInstanceOf(PdfWorkerTimeoutError);
    expect(FakeWorker.instances[0].terminationCount).toBe(1);

    const replacementPromise = openDocument(renderer);
    await vi.advanceTimersByTimeAsync(0);
    const replacement = await replacementPromise;
    expect(FakeWorker.instances).toHaveLength(2);
    replacement.close();
  });

  it.each(['pageInfo', 'renderTile', 'textPage'] as const)(
    'times out a silent %s request and terminates once',
    async (operation) => {
      const renderer = createWorkerPdfRenderer({
        workerFactory: () => asWorker(new FakeWorker()),
      });
      const document = await openDocument(renderer);
      const worker = FakeWorker.instances[0];
      worker.silent = true;
      vi.useFakeTimers();

      let rejection: unknown;
      const pending = operation === 'pageInfo'
        ? document.pageInfo(0)
        : operation === 'renderTile'
          ? document.renderTile(0, {x: 0, y: 0, w: 1, h: 1}, 1, 0)
          : document.textPage(0);
      void pending.catch((error: unknown) => {
        rejection = error;
      });
      await vi.advanceTimersByTimeAsync(PDF_WORKER_REQUEST_TIMEOUT_MS);

      expect(rejection).toBeInstanceOf(PdfWorkerTimeoutError);
      expect(worker.terminationCount).toBe(1);
    },
  );

  it('is the default PDFium renderer when Worker is supported', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const loadModule = vi.fn(async () => {
      throw new Error('the main-thread engine must not load');
    });
    const renderer = createPdfiumRenderer({loadModule});

    const document = await openDocument(renderer);

    expect(FakeWorker.instances).toHaveLength(1);
    expect(loadModule).not.toHaveBeenCalled();
    document.close();
  });

  it('keeps an explicit main-thread PDFium fallback', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const module = {
      open_document: () => ({
        page_count: () => 1,
        page_info: vi.fn(),
        render_tile: vi.fn(),
        text_page: () => [],
        free: vi.fn(),
      }),
    };
    const loadModule = vi.fn(async () => module);
    const renderer = createPdfiumRenderer({
      loadModule,
      worker: false,
      workerFactory: () => asWorker(new FakeWorker()),
    });

    const document = await renderer.open(new Uint8Array([1]));

    expect(document.pageCount()).toBe(1);
    expect(loadModule).toHaveBeenCalledTimes(1);
    expect(FakeWorker.instances).toHaveLength(0);
    document.close();
  });

  it('uses explicit worker, engine, and facade URLs', async () => {
    const constructed: string[] = [];
    vi.stubGlobal(
      'Worker',
      function (url: string | URL) {
        constructed.push(String(url));
        return new FakeWorker();
      } as unknown as typeof Worker,
    );
    const renderer = createWorkerPdfRenderer({
      workerUrl: 'https://cdn.test/pdfWorker.js',
      engineWasmUrl: 'https://cdn.test/pdfium.wasm',
      facadeWasmUrl: 'https://cdn.test/facade.wasm',
    });

    const document = await openDocument(renderer);

    expect(constructed).toEqual(['https://cdn.test/pdfWorker.js']);
    expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toEqual([
      'https://cdn.test/pdfium.wasm',
      'https://cdn.test/facade.wasm',
    ]);
    document.close();
  });

  it('resolves the default worker and engine assets next to the package', async () => {
    const constructed: string[] = [];
    const fetched: string[] = [];
    vi.stubGlobal(
      'Worker',
      function (url: string | URL) {
        constructed.push(String(url));
        return new FakeWorker();
      } as unknown as typeof Worker,
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        fetched.push(String(input));
        return new Response(new Uint8Array([0, 97, 115, 109]));
      }),
    );

    const document = await openDocument(createWorkerPdfRenderer());

    expect(constructed[0]).toMatch(/pdfWorker\.js$/);
    expect(fetched.map((url) => new URL(url).pathname)).toEqual([
      expect.stringMatching(/\/engine\/pdfium\.wasm$/),
      expect.stringMatching(/\/engine\/pdfium_wasm_bg\.wasm$/),
    ]);
    document.close();
  });
});
