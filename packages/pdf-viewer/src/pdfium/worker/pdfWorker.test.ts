// @vitest-environment node
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {PdfWorkerRequest, PdfWorkerResponse} from './protocol';

const loadPdfiumMock = vi.hoisted(() => vi.fn());
vi.mock('pdfium-wasm', () => ({loadPdfium: loadPdfiumMock}));

type PostedMessage = {message: PdfWorkerResponse; transfer: Transferable[]};

const scope = vi.hoisted(() => ({
  messages: [] as PostedMessage[],
  closed: false,
  onmessage: null as ((event: MessageEvent<PdfWorkerRequest>) => void) | null,
  postMessage(message: PdfWorkerResponse, transfer: Transferable[] = []) {
    this.messages.push({message, transfer});
  },
  close() {
    this.closed = true;
  },
}));

vi.stubGlobal('self', scope);

async function importWorker(): Promise<void> {
  vi.resetModules();
  await import('./pdfWorker');
}

function request(message: PdfWorkerRequest): void {
  scope.onmessage?.({data: message} as MessageEvent<PdfWorkerRequest>);
}

beforeEach(() => {
  scope.messages = [];
  scope.closed = false;
  scope.onmessage = null;
  loadPdfiumMock.mockReset();
});

describe('pdfWorker', () => {
  it('reports engine initialization failures to the matching open request', async () => {
    loadPdfiumMock.mockRejectedValue(new Error('WASM initialization failed'));
    await importWorker();

    request({
      id: 7,
      op: 'open',
      bytes: new Uint8Array([1]).buffer,
      wasmBinary: new ArrayBuffer(4),
      facadeWasmBinary: new ArrayBuffer(4),
    });

    await vi.waitFor(() => expect(scope.messages).toHaveLength(1));
    expect(scope.messages[0].message).toEqual({
      id: 7,
      ok: false,
      error: 'WASM initialization failed',
    });
  });

  it('serializes the resource error name and code across the worker boundary', async () => {
    loadPdfiumMock.mockRejectedValue(Object.assign(
      new RangeError('ResourceLimitExceeded: decoded stream exceeds 67108864 bytes'),
      {name: 'ResourceLimitError', code: 'ResourceLimitExceeded'},
    ));
    await importWorker();

    request({
      id: 8,
      op: 'open',
      bytes: new Uint8Array([1]).buffer,
      wasmBinary: new ArrayBuffer(4),
      facadeWasmBinary: new ArrayBuffer(4),
    });

    await vi.waitFor(() => expect(scope.messages).toHaveLength(1));
    expect(scope.messages[0].message).toMatchObject({
      id: 8,
      ok: false,
      fatal: true,
      errorName: 'ResourceLimitError',
      errorCode: 'ResourceLimitExceeded',
    });
  });

  it.each([
    ['RuntimeError', Object.assign(new Error('unreachable'), {name: 'RuntimeError'})],
    ['RangeError', new RangeError('allocation failed')],
    [
      'ResourceLimitError',
      Object.assign(new RangeError('ResourceLimitExceeded: decoded stream exceeds 67108864 bytes'), {
        name: 'ResourceLimitError',
        code: 'ResourceLimitExceeded',
      }),
    ],
    ['unreachable message', new Error('PDFium hit unreachable code')],
    ['out-of-memory message', new Error('PDFium out of memory')],
    ['memory-access message', new Error('memory access out of bounds')],
    ['Abort shape', {name: 'Abort'}],
    ['OOM shape', {code: 'OOM'}],
  ])('marks %s as a fatal engine failure', async (_name, error) => {
    loadPdfiumMock.mockRejectedValue(error);
    await importWorker();

    request({
      id: 9,
      op: 'open',
      bytes: new Uint8Array([1]).buffer,
      wasmBinary: new ArrayBuffer(4),
      facadeWasmBinary: new ArrayBuffer(4),
    });

    await vi.waitFor(() => expect(scope.messages).toHaveLength(1));
    expect(scope.messages[0].message).toMatchObject({
      id: 9,
      ok: false,
      fatal: true,
    });
  });
});
