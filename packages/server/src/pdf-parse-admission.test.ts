import {Worker} from 'node:worker_threads';

import {afterEach, describe, expect, test, vi} from 'vitest';

import type {PdfLimits} from './pdf-parse.js';

const limits: PdfLimits = {
  maxBytes: 15 * 1024 * 1024,
  maxPages: 500,
  parseBudgetMs: 10_000,
};
const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

const successfulOutcome = {
  ok: true as const,
  result: {
    pageCount: 1,
    width: 612,
    height: 792,
    metadata: {
      mediaBox: {x: 0, y: 0, width: 612, height: 792},
      cropBox: {x: 0, y: 0, width: 612, height: 792},
      rotation: 0,
      userUnit: 1,
    },
  },
};

type Listener = (...args: any[]) => void;

function controlledWorker() {
  const listeners = new Map<string, Listener[]>();
  const worker = {
    once(event: string, listener: Listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
      return this;
    },
    postMessage: vi.fn(),
    terminate: vi.fn(async () => 0),
  };
  return {
    worker: worker as unknown as Worker,
    terminate: worker.terminate,
    postMessage: worker.postMessage,
    emit(event: string, ...args: any[]) {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    },
    succeed() {
      this.emit('message', successfulOutcome);
    },
  };
}

type ControlledWorker = ReturnType<typeof controlledWorker>;

async function loadControlledParser(
  config: Record<string, string> = {},
  onCreate?: (worker: ControlledWorker) => void,
) {
  vi.resetModules();
  const environment: Record<string, string> = {
    PDF_PARSE_MAX_CONCURRENCY: '1',
    PDF_PARSE_QUEUE_LIMIT: '4',
    PDF_PARSE_QUEUE_TIMEOUT_MS: '1000',
    PDF_PARSE_HARD_DEADLINE_MS: '1000',
    ...config,
  };
  for (const [name, value] of Object.entries(environment)) {
    vi.stubEnv(name, value);
  }
  const [parser, errors] = await Promise.all([
    import('./pdf-parse.js'),
    import('./assets-types.js'),
  ]);
  const workers: ControlledWorker[] = [];
  parser.__setPdfParseWorkerFactoryForTests(() => {
    const worker = controlledWorker();
    workers.push(worker);
    onCreate?.(worker);
    return worker.worker;
  });
  return {parser, errors, workers};
}

async function flushWorkers(): Promise<void> {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

async function counterValue(
  registry: {metrics(): Promise<string>},
  name: string,
  labels: Record<string, string> = {},
): Promise<number> {
  const scrape = await registry.metrics();
  const line = scrape.split('\n').find((candidate) =>
    candidate.startsWith(`${name}{`) &&
    Object.entries(labels).every(([key, value]) => candidate.includes(`${key}="${value}"`)),
  );
  return line === undefined ? 0 : Number(line.slice(line.lastIndexOf(' ') + 1));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('PDF parser admission control', () => {
  test('N+2 calls run at most N workers and drain the queue', async () => {
    let active = 0;
    let maximumActive = 0;
    const {parser, workers} = await loadControlledParser(
      {PDF_PARSE_MAX_CONCURRENCY: '2'},
      (worker) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        worker.terminate.mockImplementation(async () => {
          active -= 1;
          return 0;
        });
      },
    );

    const calls = Array.from({length: 4}, () =>
      parser.parsePdfIsolated(bytes, limits),
    );
    await flushWorkers();
    expect(workers).toHaveLength(2);
    expect(maximumActive).toBe(2);

    for (let index = 0; index < calls.length; index += 1) {
      expect(workers).toHaveLength(Math.min(index + 2, 4));
      workers[index].succeed();
      await expect(calls[index]).resolves.toMatchObject({pageCount: 1});
      await flushWorkers();
    }
    await Promise.all(calls);
    expect(workers).toHaveLength(4);
    expect(maximumActive).toBe(2);
    expect(active).toBe(0);
  });

  test('queue overflow rejects busy without spawning another worker', async () => {
    const {parser, errors, workers} = await loadControlledParser({
      PDF_PARSE_QUEUE_LIMIT: '1',
    });

    const active = parser.parsePdfIsolated(bytes, limits);
    const queued = parser.parsePdfIsolated(bytes, limits);
    const overflow = parser.parsePdfIsolated(bytes, limits);

    await expect(overflow).rejects.toBeInstanceOf(errors.PdfParseBusyError);
    await flushWorkers();
    expect(workers).toHaveLength(1);
    workers[0].succeed();
    await expect(active).resolves.toMatchObject({pageCount: 1});
    await flushWorkers();
    expect(workers).toHaveLength(2);
    workers[1].succeed();
    await expect(queued).resolves.toMatchObject({pageCount: 1});
  });

  test('a queued timeout rejects busy and frees its queue slot', async () => {
    const {parser, errors, workers} = await loadControlledParser({
      PDF_PARSE_QUEUE_LIMIT: '1',
      PDF_PARSE_QUEUE_TIMEOUT_MS: '20',
    });
    vi.useFakeTimers();

    const active = parser.parsePdfIsolated(bytes, limits);
    const timedOut = parser.parsePdfIsolated(bytes, limits);
    const timedOutExpectation = expect(timedOut).rejects.toBeInstanceOf(
      errors.PdfParseBusyError,
    );
    await flushWorkers();
    await vi.advanceTimersByTimeAsync(20);
    await timedOutExpectation;

    const replacement = parser.parsePdfIsolated(bytes, limits);
    const overflow = parser.parsePdfIsolated(bytes, limits);
    await expect(overflow).rejects.toBeInstanceOf(errors.PdfParseBusyError);
    expect(workers).toHaveLength(1);

    workers[0].succeed();
    await expect(active).resolves.toMatchObject({pageCount: 1});
    await flushWorkers();
    expect(workers).toHaveLength(2);
    workers[1].succeed();
    await expect(replacement).resolves.toMatchObject({pageCount: 1});
  });

  test('clears the queue timer when a queued parse starts', async () => {
    const {parser, workers} = await loadControlledParser({
      PDF_PARSE_QUEUE_TIMEOUT_MS: '20',
    });
    vi.useFakeTimers();

    const first = parser.parsePdfIsolated(bytes, limits);
    const second = parser.parsePdfIsolated(bytes, limits);
    await flushWorkers();
    workers[0].succeed();
    await expect(first).resolves.toMatchObject({pageCount: 1});
    await flushWorkers();
    expect(workers).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(100);
    workers[1].succeed();
    await expect(second).resolves.toMatchObject({pageCount: 1});
  });
});

const terminalCases = [
  {
    name: 'success',
    rejects: false,
    fire: (worker: ControlledWorker) => {
      worker.succeed();
      worker.emit('exit', 1);
    },
  },
  {
    name: 'protocol error',
    rejects: true,
    fire: (worker: ControlledWorker) => {
      worker.emit('message', {
        ok: false,
        code: 'MALFORMED_PDF',
        message: 'bad PDF',
      });
      worker.emit('exit', 1);
    },
  },
  {
    name: 'worker error',
    rejects: true,
    fire: (worker: ControlledWorker) => {
      worker.emit('error', new Error('crash'));
      worker.emit('exit', 1);
    },
  },
  {
    name: 'abnormal exit',
    rejects: true,
    fire: (worker: ControlledWorker) => worker.emit('exit', 1),
  },
  {
    name: 'timeout',
    rejects: true,
    fire: () => undefined,
  },
  {
    name: 'synchronous postMessage failure',
    rejects: true,
    fire: () => undefined,
  },
] as const;

describe('PDF typed-error metrics wiring', () => {
  test('worker heap exhaustion increments worker, crash, and OOM counters once', async () => {
    const {parser, errors, workers} = await loadControlledParser();
    const {metrics} = await import('./metrics.js');
    metrics.pdfParseFailures.reset();
    metrics.pdfWorkerCrashes.reset();
    metrics.pdfOom.reset();
    const before = {
      parse: await counterValue(metrics.registry, 'flowdoc_pdf_parse_failures_total', {reason: 'worker'}),
      crash: await counterValue(metrics.registry, 'flowdoc_pdf_worker_crashes_total', {kind: 'error'}),
      oom: await counterValue(metrics.registry, 'flowdoc_pdf_oom_total'),
    };

    const pending = parser.parsePdfIsolated(bytes, limits);
    await flushWorkers();
    workers[0]!.emit('error', new Error('JavaScript heap out of memory'));
    await expect(pending).rejects.toBeInstanceOf(errors.PdfParseWorkerError);

    expect(await counterValue(metrics.registry, 'flowdoc_pdf_parse_failures_total', {reason: 'worker'})).toBe(before.parse + 1);
    expect(await counterValue(metrics.registry, 'flowdoc_pdf_worker_crashes_total', {kind: 'error'})).toBe(before.crash + 1);
    expect(await counterValue(metrics.registry, 'flowdoc_pdf_oom_total')).toBe(before.oom + 1);
  });

  test('busy rejection calls the counter from the typed-error branch', async () => {
    const {parser, errors, workers} = await loadControlledParser({PDF_PARSE_QUEUE_LIMIT: '1'});
    const metricModule = await import('./metrics.js');
    const increment = vi.spyOn(metricModule, 'recordPdfParseFailure');
    const active = parser.parsePdfIsolated(bytes, limits);
    const queued = parser.parsePdfIsolated(bytes, limits);
    const overflow = parser.parsePdfIsolated(bytes, limits);

    await expect(overflow).rejects.toBeInstanceOf(errors.PdfParseBusyError);
    expect(increment).toHaveBeenCalledWith('busy');
    workers[0]!.succeed();
    await expect(active).resolves.toMatchObject({pageCount: 1});
    await flushWorkers();
    workers[1]!.succeed();
    await expect(queued).resolves.toMatchObject({pageCount: 1});
  });

  test('hard deadline calls the counter from the timeout branch', async () => {
    const {parser, errors} = await loadControlledParser({PDF_PARSE_QUEUE_TIMEOUT_MS: '5000'});
    const metricModule = await import('./metrics.js');
    const increment = vi.spyOn(metricModule, 'recordPdfParseFailure');
    vi.useFakeTimers();

    const pending = parser.parsePdfIsolated(bytes, limits);
    const rejection = expect(pending).rejects.toBeInstanceOf(errors.PdfParseTimeoutError);
    await vi.advanceTimersByTimeAsync(1000);

    await rejection;
    expect(increment).toHaveBeenCalledWith('timeout');
  });
});

describe('PDF worker terminal cleanup', () => {
  for (const terminal of terminalCases) {
    test(`${terminal.name} terminates once and releases its slot`, async () => {
      const {parser, errors, workers} = await loadControlledParser(
        terminal.name === 'timeout'
          ? {PDF_PARSE_QUEUE_TIMEOUT_MS: '5000'}
          : {},
      );
      if (terminal.name === 'timeout') vi.useFakeTimers();
      if (terminal.name === 'synchronous postMessage failure') {
        // Only the first worker fails; its successor proves slot release.
        let failNextPost = true;
        parser.__setPdfParseWorkerFactoryForTests(() => {
          const worker = controlledWorker();
          if (failNextPost) {
            failNextPost = false;
            worker.postMessage.mockImplementation(() => {
              throw new Error('post failed');
            });
          }
          workers.push(worker);
          return worker.worker;
        });
      }

      const first = parser.parsePdfIsolated(bytes, limits);
      const expectedError =
        terminal.name === 'protocol error'
          ? errors.MalformedPdfError
          : terminal.name === 'timeout'
            ? errors.PdfParseTimeoutError
            : errors.PdfParseWorkerError;
      const firstExpectation = terminal.rejects
        ? expect(first).rejects.toBeInstanceOf(expectedError)
        : expect(first).resolves.toMatchObject({pageCount: 1});
      const second =
        terminal.name === 'synchronous postMessage failure'
          ? null
          : parser.parsePdfIsolated(bytes, limits);
      await flushWorkers();
      expect(workers).toHaveLength(1);
      if (terminal.name === 'timeout') {
        await vi.advanceTimersByTimeAsync(1000);
      } else {
        terminal.fire(workers[0]);
      }

      await firstExpectation;
      expect(workers[0].terminate).toHaveBeenCalledTimes(1);
      const queued = second ?? parser.parsePdfIsolated(bytes, limits);
      await flushWorkers();
      expect(workers).toHaveLength(2);
      workers[1].succeed();
      await expect(queued).resolves.toMatchObject({pageCount: 1});
      expect(workers[1].terminate).toHaveBeenCalledTimes(1);
    });
  }
});
