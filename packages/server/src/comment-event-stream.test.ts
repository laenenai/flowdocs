import express, {type NextFunction, type Request} from 'express';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('./auth.js', () => ({
  requireDocumentAccess: vi.fn(),
}));

import {requireDocumentAccess} from './auth.js';
import {MemoryCommentEventSource} from './comment-events.js';
import {
  DEFAULT_HEARTBEAT_MS,
  mountCommentEventStream,
} from './comment-event-stream.js';
import {HttpError} from './types.js';

const DOC = '11111111-1111-4111-8111-111111111111';
const OTHER_DOC = '22222222-2222-4222-8222-222222222222';
const AT = '2026-12-09T00:00:00.000Z';

type Started = {
  baseUrl: string;
  source: MemoryCommentEventSource;
  register(controller: AbortController): void;
  close(): Promise<void>;
};

async function startStream(
  options: {heartbeatMs?: number} = {},
): Promise<Started> {
  const source = new MemoryCommentEventSource();
  const app = express();
  // No heartbeatMs fallback here: omitting the option must exercise the
  // route's own default, or a test could never tell them apart.
  mountCommentEventStream(app, {
    source,
    ...(options.heartbeatMs === undefined
      ? {}
      : {heartbeatMs: options.heartbeatMs}),
  });
  app.use(
    (
      error: unknown,
      _req: Request,
      res: import('express').Response,
      _next: NextFunction,
    ) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          ...(error.code === undefined ? {} : {code: error.code}),
        });
        return;
      }
      res.status(500).json({error: 'internal'});
    },
  );

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Failed to bind the test server');
  }
  const controllers: AbortController[] = [];
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    source,
    register(controller: AbortController) {
      controllers.push(controller);
    },
    async close() {
      for (const controller of controllers) {
        controller.abort();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

type Stream = {
  response: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  controller: AbortController;
};

async function openStream(harness: Started, path: string): Promise<Stream> {
  const controller = new AbortController();
  harness.register(controller);
  const response = await fetch(`${harness.baseUrl}${path}`, {
    signal: controller.signal,
  });
  if (response.body === null) {
    throw new Error('SSE response has no body');
  }
  return {response, reader: response.body.getReader(), controller};
}

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 2_000,
  initial = '',
): Promise<string> {
  const decoder = new TextDecoder();
  let text = initial;
  if (predicate(text)) {
    return text;
  }
  const timeout = new Promise<'timeout'>((resolve) => {
    setTimeout(() => resolve('timeout'), timeoutMs);
  });
  for (;;) {
    const result = await Promise.race([reader.read(), timeout]);
    if (result === 'timeout') {
      throw new Error(`Timed out waiting for SSE data; received: ${text}`);
    }
    if (result.done) {
      return text;
    }
    text += decoder.decode(result.value, {stream: true});
    if (predicate(text)) {
      return text;
    }
  }
}

async function readHeadersAndConnect(
  harness: Started,
  path: string,
): Promise<Stream & {text: string}> {
  const stream = await openStream(harness, path);
  const text = await readUntil(stream.reader, (value) =>
    value.includes(': connected'),
  );
  return {...stream, text};
}

beforeEach(() => {
  vi.mocked(requireDocumentAccess).mockReset();
  vi.mocked(requireDocumentAccess).mockResolvedValue({
    role: 'viewer',
    actor: {id: 'actor-1', name: 'Viewer'},
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/documents/:id/comments/events', () => {
  it('rejects a document the caller cannot read before opening a stream', async () => {
    const harness = await startStream();
    vi.mocked(requireDocumentAccess).mockImplementation(async () => {
      throw new HttpError(404, 'Document not found', 'NoSuchKey');
    });
    try {
      const response = await fetch(
        `${harness.baseUrl}/api/documents/${DOC}/comments/events`,
        {headers: {Authorization: 'Bearer viewer-no-access'}},
      );

      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).not.toContain(
        'text/event-stream',
      );
      expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
        expect.anything(),
        DOC,
        'read',
      );
      // The denial must not leave a live subscription behind.
      expect(harness.source.hasSubscribers(DOC)).toBe(false);
      await response.arrayBuffer();
    } finally {
      await harness.close();
    }
  });

  it('streams a created event with SSE headers', async () => {
    const harness = await startStream();
    try {
      const {response, reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/documents/${DOC}/comments/events`,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      expect(response.headers.get('cache-control')).toBe(
        'no-cache, no-transform',
      );
      expect(response.headers.get('x-accel-buffering')).toBe('no');
      expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
        expect.anything(),
        DOC,
        'read',
      );

      const ready = await readUntil(
        reader,
        (value) => value.includes(': ready'),
        2_000,
        initial,
      );
      expect(harness.source.hasSubscribers(DOC)).toBe(true);

      // Publish as a raw pg_notify payload carrying fields the stream must
      // never carry: the defensive parse drops them before the wire.
      harness.source.publish(
        JSON.stringify({
          documentId: DOC,
          threadId: 'thread-1',
          kind: 'created',
          at: AT,
          annotationId: 'annotation-1',
          body: 'secret comment body',
          author: {id: 'author-1', name: 'Author'},
        }),
      );

      const chunk = await readUntil(
        reader,
        (value) => value.includes('event: comments'),
        2_000,
        ready,
      );
      expect(chunk).toContain(
        `event: comments\ndata: {"documentId":"${DOC}","threadId":"thread-1","kind":"created","at":"${AT}","annotationId":"annotation-1"}\n\n`,
      );
      expect(chunk).toContain('"kind":"created"');
      // Identifier-only: no body, author, or any other payload field.
      expect(chunk).not.toContain('secret comment body');
      expect(chunk).not.toContain('"author"');
      expect(chunk).not.toContain('"body"');
    } finally {
      await harness.close();
    }
  });

  it('emits heartbeats while idle', async () => {
    const harness = await startStream({heartbeatMs: 10});
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/documents/${DOC}/comments/events`,
      );

      const text = await readUntil(
        reader,
        (value) => value.includes(': heartbeat'),
        2_000,
        initial,
      );
      expect(text).toContain(': heartbeat');
    } finally {
      await harness.close();
    }
  });

  it('schedules the 25 second heartbeat by default and honors the override', async () => {
    // The 25 s cadence is a deliberate divergence from the tree stream's
    // 15 s (plan ruling R4). The constant is pinned outright, and the
    // scheduling is observed through the timer the route really uses, so a
    // silent default change fails here.
    expect(DEFAULT_HEARTBEAT_MS).toBe(25_000);
    const plain = await startStream();
    const fast = await startStream({heartbeatMs: 10});
    const schedule = vi.spyOn(globalThis, 'setInterval');
    try {
      const first = await readHeadersAndConnect(
        plain,
        `/api/documents/${DOC}/comments/events`,
      );
      await readUntil(
        first.reader,
        (value) => value.includes(': ready'),
        2_000,
        first.text,
      );
      expect(schedule).toHaveBeenCalledWith(
        expect.any(Function),
        25_000,
      );

      const second = await readHeadersAndConnect(
        fast,
        `/api/documents/${DOC}/comments/events`,
      );
      await readUntil(
        second.reader,
        (value) => value.includes(': ready'),
        2_000,
        second.text,
      );
      expect(schedule).toHaveBeenCalledWith(expect.any(Function), 10);
    } finally {
      await plain.close();
      await fast.close();
    }
  });

  it("delivers only the followed document's events", async () => {
    const harness = await startStream();
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/documents/${DOC}/comments/events`,
      );
      await readUntil(
        reader,
        (value) => value.includes(': ready'),
        2_000,
        initial,
      );

      harness.source.publish({
        documentId: OTHER_DOC,
        threadId: 'thread-2',
        kind: 'updated',
        at: AT,
      });

      const next = await Promise.race([
        reader.read().then((value) => ({kind: 'data' as const, value})),
        new Promise<{kind: 'timeout'}>((resolve) =>
          setTimeout(() => resolve({kind: 'timeout'}), 350),
        ),
      ]);
      expect(next.kind).toBe('timeout');
    } finally {
      await harness.close();
    }
  });

  it('unsubscribes when the client disconnects', async () => {
    const harness = await startStream();
    try {
      const {reader, controller, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/documents/${DOC}/comments/events`,
      );
      await readUntil(
        reader,
        (value) => value.includes(': ready'),
        2_000,
        initial,
      );
      expect(harness.source.hasSubscribers(DOC)).toBe(true);

      controller.abort();
      const deadline = Date.now() + 2_000;
      while (harness.source.hasSubscribers(DOC) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(harness.source.hasSubscribers(DOC)).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('closes the stream when the access token expires', async () => {
    const harness = await startStream();
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'viewer',
      actor: {id: 'actor-1', name: 'Viewer'},
      expiresAt: Date.now() + 60,
    } as never);
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/documents/${DOC}/comments/events`,
      );
      await readUntil(
        reader,
        (value) => value.includes(': ready'),
        2_000,
        initial,
      );

      const deadline = Date.now() + 2_000;
      let ended = false;
      while (Date.now() < deadline && !ended) {
        const result = await Promise.race([
          reader.read(),
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), 500),
          ),
        ]);
        if (result !== 'timeout' && result.done) {
          ended = true;
        }
      }
      expect(ended).toBe(true);
      expect(harness.source.hasSubscribers(DOC)).toBe(false);
    } finally {
      await harness.close();
    }
  });
});
