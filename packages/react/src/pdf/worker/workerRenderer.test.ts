// @vitest-environment jsdom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createPdfiumRenderer} from '../pdfiumRenderer';
import type {PdfDocumentHandle} from '../renderer';
import {createWorkerPdfRenderer} from './workerRenderer';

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
  onmessage: ((event: MessageEvent<ProtocolResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: ProtocolRequest, transfer: Transferable[] = []): void {
    this.messages.push({message, transfer});
    this.transfers.push(transfer);
    if (message.op === 'close') return;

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
        result = {
          width: 1,
          height: 1,
          rgba: new Uint8Array([1, 2, 3, 255]).buffer,
        };
        break;
      case 'textPage':
        result = [
          {unicode: 65, x: 1, y: 2, w: 3, h: 4, size: 12, dir: 0},
        ];
        break;
    }
    queueMicrotask(() => {
      this.onmessage?.({
        data: {id: message.id, ok: true, result},
      } as MessageEvent<ProtocolResponse>);
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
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
});
