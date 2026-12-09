import express, {type NextFunction, type Request} from 'express';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({
  requireDocumentAccess: vi.fn(),
}));

import {requireDocumentAccess} from '../auth.js';
import {HttpError} from '../types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {createTreeEventHub, type TreeEventRow} from './event-hub.js';
import {mountTreeEventStream} from './event-stream.js';
import type {TreeEvent, TreeSnapshot} from './types.js';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const ROOT_A = 'node-a-root';
const CHILD_A = 'node-a-child';
const HIDDEN_A = 'node-a-hidden';
const ROOT_B = 'node-b-root';
const CHILD_B = 'node-b-child';
const AT = '2026-12-08T00:00:00.000Z';

type Started = {
  baseUrl: string;
  hub: ReturnType<typeof createTreeEventHub>;
  bus: MemoryTreeEventBus;
  rows: TreeEventRow[];
  loadSnapshot: ReturnType<typeof vi.fn>;
  register(controller: AbortController): void;
  close(): Promise<void>;
};

function snapshot(
  documentId: string,
  treeVersion: number,
  ids: string[],
): TreeSnapshot {
  return {
    documentId,
    treeVersion,
    rootId: ids[0] ?? null,
    nodes: ids.map((id, position) => ({
      id,
      parentId: position === 0 ? null : ids[0]!,
      position,
      kind: 'section',
      label: id,
      contentDocumentId: `content-${id}`,
    })),
  };
}

function row(
  eventSeq: number,
  documentId: string,
  treeVersion: number,
  nodeId: string,
  position: number,
): TreeEventRow {
  return {
    eventSeq,
    documentId,
    treeVersion,
    event: {
      type: 'tree.node.moved',
      treeVersion,
      nodeId,
      parentId: ROOT_A,
      position,
      at: AT,
    } satisfies TreeEvent,
  };
}

async function startStream(
  rows: TreeEventRow[],
  options: {
    heartbeatMs?: number;
    snapshots?: Record<string, TreeSnapshot>;
    floor?: number;
    pinned?: Record<string, boolean>;
    loadTreeAccess?: boolean;
  } = {},
): Promise<Started> {
  const snapshots = options.snapshots ?? {
    [DOC_A]: snapshot(DOC_A, 1, [ROOT_A, CHILD_A]),
    [DOC_B]: snapshot(DOC_B, 1, [ROOT_B, CHILD_B]),
  };
  const bus = new MemoryTreeEventBus();
  const loadSnapshot = vi.fn(async ({documentId}: {documentId: string}) => snapshots[documentId] ?? null);
  const hub = createTreeEventHub({
    bus,
    loadEvents: async (input) =>
      rows
        .filter(
          (item) =>
            input.documentIds.includes(item.documentId) &&
            item.eventSeq > input.afterEventSeq,
        )
        .slice(0, input.limit),
    loadSnapshot,
    loadHeadEventSeq: async (documentIds) =>
      Math.max(
        0,
        ...rows
          .filter((item) => documentIds.includes(item.documentId))
          .map((item) => item.eventSeq),
      ),
    loadRetentionFloor: async () => options.floor ?? 0,
    ...(options.pinned === undefined
      ? {}
      : {isPinnedTree: async (documentId: string) => options.pinned?.[documentId] === true}),
    catchUpIntervalMs: 60_000,
  });
  await hub.start();

  const app = express();
  mountTreeEventStream(app, {
    hub,
    heartbeatMs: options.heartbeatMs ?? 15_000,
    ...(options.loadTreeAccess === true
      ? {
          loadTreeAccess: async ({documentId}: {documentId: string}) => ({
            bucket: 'default',
            key: `tree/${documentId}`,
            pinned: options.pinned?.[documentId] === true,
          }),
        }
      : {}),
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
    hub,
    bus,
    rows,
    loadSnapshot,
    register(controller: AbortController) {
      controllers.push(controller);
    },
    async close() {
      for (const controller of controllers) {
        controller.abort();
      }
      await hub.stop();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function open(
  harness: Started,
  path: string,
  headers: Record<string, string> = {},
): Promise<{response: Response; reader: ReadableStreamDefaultReader<Uint8Array>}> {
  const controller = new AbortController();
  harness.register(controller);
  const response = await fetch(`${harness.baseUrl}${path}`, {
    headers,
    signal: controller.signal,
  });
  if (response.body === null) {
    throw new Error('SSE response has no body');
  }
  return {response, reader: response.body.getReader()};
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
  headers: Record<string, string> = {},
): Promise<{
  response: Response;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  text: string;
}> {
  const {response, reader} = await open(harness, path, headers);
  const text = await readUntil(reader, (value) => value.includes(': connected'));
  return {response, reader, text};
}

beforeEach(() => {
  vi.mocked(requireDocumentAccess).mockReset();
  vi.mocked(requireDocumentAccess).mockResolvedValue({
    role: 'owner',
    actor: {id: 'actor-1', name: 'Owner'},
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /api/events', () => {
  it('serves several documents over one stream', async () => {
    const harness = await startStream([
      row(1, DOC_A, 2, CHILD_A, 1),
      row(2, DOC_B, 2, CHILD_B, 1),
    ]);
    try {
      const {
        response,
        reader,
        text: initial,
      } = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A},${DOC_B}`,
        {'Last-Event-ID': '0'},
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain(
        'text/event-stream',
      );
      expect(response.headers.get('cache-control')).toBe(
        'no-cache, no-transform',
      );
      expect(response.headers.get('x-accel-buffering')).toBe('no');
      expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
        expect.anything(),
        DOC_A,
        'read',
      );
      expect(vi.mocked(requireDocumentAccess)).toHaveBeenCalledWith(
        expect.anything(),
        DOC_B,
        'read',
      );

      const text = await readUntil(
        reader,
        (value) =>
          value.includes(DOC_A) &&
          value.includes(DOC_B) &&
          (value.match(/^data: /gm)?.length ?? 0) >= 2,
        2_000,
        initial,
      );
      expect(text).toContain('id: 1');
      expect(text).toContain('id: 2');
      expect(text).toContain('"type":"tree.node.moved"');
      expect(text).toContain(`"documentId":"${DOC_A}"`);
      expect(text).toContain(`"documentId":"${DOC_B}"`);
    } finally {
      await harness.close();
    }
  });

  it('uses the global event_seq as Last-Event-ID', async () => {
    const harness = await startStream([
      row(1, DOC_A, 2, CHILD_A, 1),
      row(2, DOC_B, 2, CHILD_B, 1),
    ]);
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A},${DOC_B}`,
        {'Last-Event-ID': '1'},
      );

      const text = await readUntil(
        reader,
        (value) => value.includes('id: 2'),
        2_000,
        initial,
      );
      expect(text).toContain('id: 2');
      expect(text).toContain(`"documentId":"${DOC_B}"`);
      expect(text).not.toContain('id: 1');
      expect(text).not.toContain(`"documentId":"${DOC_A}"`);
    } finally {
      await harness.close();
    }
  });

  it('accepts afterEventSeq as the cursor', async () => {
    const harness = await startStream([
      row(1, DOC_A, 2, CHILD_A, 1),
      row(2, DOC_A, 3, CHILD_A, 0),
    ]);
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A}&afterEventSeq=1`,
      );

      const text = await readUntil(
        reader,
        (value) => value.includes('id: 2'),
        2_000,
        initial,
      );
      expect(text).toContain('id: 2');
      expect(text).not.toContain('id: 1');
    } finally {
      await harness.close();
    }
  });

  it('emits heartbeats while idle', async () => {
    const harness = await startStream([], {heartbeatMs: 10});
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A}`,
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

  it('never puts a hidden node id, label, or position on the wire', async () => {
    const harness = await startStream([], {
      snapshots: {[DOC_A]: snapshot(DOC_A, 2, [ROOT_A, CHILD_A])},
    });
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'viewer', actor: {id: 'actor-1', name: 'Viewer'},
    } as never);
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A}`,
      );
      // Wait for the hub subscription before publishing, otherwise the live
      // notification can race the attach.
      const readyText = await readUntil(
        reader,
        (value) => value.includes(': ready'),
        2_000,
        initial,
      );

      harness.rows.push({
        eventSeq: 1,
        documentId: DOC_A,
        treeVersion: 2,
        event: {
          type: 'tree.node.moved',
          treeVersion: 2,
          nodeId: HIDDEN_A,
          parentId: ROOT_A,
          position: 42,
          at: AT,
        },
      });
      await harness.bus.publish({
        documentId: DOC_A,
        eventSeq: 1,
        treeVersion: 2,
      });

      const next = await Promise.race([
        reader.read().then((value) => ({kind: 'data' as const, value})),
        new Promise<{kind: 'timeout'}>((resolve) => setTimeout(() => resolve({kind: 'timeout'}), 350)),
      ]);
      expect(next.kind).toBe('timeout');
      expect(readyText).not.toContain(HIDDEN_A);
      expect(readyText).not.toContain('"position":42');
      expect(readyText).not.toContain('"label"');
    } finally {
      await harness.close();
    }
  });

  it('loads mixed-permission documents with their own claims and no cross-projection', async () => {
    const harness = await startStream([]);
    vi.mocked(requireDocumentAccess).mockImplementation(async (_req, id) => ({
      role: id === DOC_A ? 'viewer' : 'editor',
      actor: {id: id === DOC_A ? 'viewer-A' : 'viewer-B', name: 'Recipient'},
      treeGrants: [{
        treeId: id, bucket: 'default', prefix: '', role: id === DOC_A ? 'viewer' : 'editor',
      }],
    } as never));
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness, `/api/events?documents=${DOC_A},${DOC_B}`, {'Last-Event-ID': 'unknown'},
      );
      const text = await readUntil(reader, (value) => (value.match(/event: tree\.snapshot/g) ?? []).length >= 2, 2_000, initial);
      expect(harness.loadSnapshot).toHaveBeenCalledWith(expect.objectContaining({documentId: DOC_A, accessClaims: expect.objectContaining({actor: expect.objectContaining({id: 'viewer-A'})})}));
      expect(harness.loadSnapshot).toHaveBeenCalledWith(expect.objectContaining({documentId: DOC_B, accessClaims: expect.objectContaining({actor: expect.objectContaining({id: 'viewer-B'})})}));
      expect(text).toContain(`\"treeId\":\"${DOC_A}\"`);
      expect(text).toContain(`\"treeId\":\"${DOC_B}\"`);
      expect(text).toContain(ROOT_A);
      expect(text).toContain(ROOT_B);
      expect(text).not.toContain(`${DOC_A}\",\"rootId\":\"${ROOT_B}`);
      expect(text).not.toContain(`${DOC_B}\",\"rootId\":\"${ROOT_A}`);
    } finally {
      await harness.close();
    }
  });

  it('fails closed at admission for a grantless owner on a pinned tree', async () => {
    const harness = await startStream([], {
      pinned: {[DOC_A]: true},
      loadTreeAccess: true,
    });
    const subscribe = vi.spyOn(harness.hub, 'subscribe');
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'owner',
      actor: {id: 'actor-1', name: 'Owner'},
    } as never);
    try {
      const response = await fetch(
        `${harness.baseUrl}/api/events?documents=${DOC_A}`,
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('content-type')).not.toContain(
        'text/event-stream',
      );
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it('fails closed for a mixed stream when one pinned document has no grant', async () => {
    const harness = await startStream([], {
      pinned: {[DOC_A]: true, [DOC_B]: false},
      loadTreeAccess: true,
    });
    const subscribe = vi.spyOn(harness.hub, 'subscribe');
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'owner',
      actor: {id: 'actor-1', name: 'Owner'},
    } as never);
    try {
      const response = await fetch(
        `${harness.baseUrl}/api/events?documents=${DOC_A},${DOC_B}`,
      );
      expect(response.status).toBe(403);
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });

  it('does not replay generic activity when a pinned snapshot is unavailable', async () => {
    const harness = await startStream([row(1, DOC_A, 2, CHILD_A, 1)], {
      snapshots: {},
      pinned: {[DOC_A]: true},
      loadTreeAccess: true,
    });
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'owner',
      actor: {id: 'actor-1', name: 'Owner'},
      treeGrants: [{
        treeId: DOC_A,
        bucket: 'default',
        prefix: '',
        role: 'owner',
      }],
    } as never);
    try {
      const {reader, text: initial} = await readHeadersAndConnect(
        harness,
        `/api/events?documents=${DOC_A}`,
        {'Last-Event-ID': '0'},
      );
      let text = initial;
      const decoder = new TextDecoder();
      const deadline = Date.now() + 500;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const result = await Promise.race([
          reader.read(),
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), remaining),
          ),
        ]);
        if (result === 'timeout' || result.done) break;
        text += decoder.decode(result.value, {stream: true});
      }
      expect(text).not.toContain('tree.node.moved');
      expect(text).not.toContain('id: 1');
    } finally {
      await harness.close();
    }
  });

  it('rejects before opening the stream when any document is not readable', async () => {
    const harness = await startStream([]);
    const subscribe = vi.spyOn(harness.hub, 'subscribe');
    vi.mocked(requireDocumentAccess).mockImplementation(async (_req, id) => {
      if (id === DOC_B) {
        throw new HttpError(404, 'Document not found', 'NoSuchKey');
      }
      return {
        role: 'viewer',
        actor: {id: 'actor-1', name: 'Viewer'},
      } as never;
    });
    try {
      const response = await fetch(
        `${harness.baseUrl}/api/events?documents=${DOC_A},${DOC_B}`,
      );

      expect(response.status).toBe(404);
      expect(response.headers.get('content-type')).not.toContain(
        'text/event-stream',
      );
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      await harness.close();
    }
  });
});
