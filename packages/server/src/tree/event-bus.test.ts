import {describe, expect, it, vi} from 'vitest';

import {
  MemoryTreeEventBus,
  parseTreeNotification,
  type TreeNotification,
} from './event-bus.js';

const NOTIFICATION: TreeNotification = {
  documentId: 'doc-1',
  eventSeq: 41,
  treeVersion: 7,
};

describe('MemoryTreeEventBus', () => {
  it('delivers a published notification to every subscriber while started', async () => {
    const bus = new MemoryTreeEventBus();
    const first = vi.fn();
    const second = vi.fn();
    bus.subscribe(first);
    bus.subscribe(second);
    await bus.start();

    await bus.publish(NOTIFICATION);

    expect(first).toHaveBeenCalledWith(NOTIFICATION);
    expect(second).toHaveBeenCalledWith(NOTIFICATION);
  });

  it('does not deliver before start or after stop', async () => {
    const bus = new MemoryTreeEventBus();
    const handler = vi.fn();
    bus.subscribe(handler);

    await bus.publish(NOTIFICATION);
    expect(handler).not.toHaveBeenCalled();

    await bus.start();
    await bus.publish(NOTIFICATION);
    expect(handler).toHaveBeenCalledTimes(1);

    await bus.stop();
    await bus.publish(NOTIFICATION);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('stops delivering after unsubscribe', async () => {
    const bus = new MemoryTreeEventBus();
    const handler = vi.fn();
    const unsubscribe = bus.subscribe(handler);
    await bus.start();
    unsubscribe();

    await bus.publish(NOTIFICATION);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('parseTreeNotification', () => {
  it('parses a valid payload', () => {
    expect(parseTreeNotification(JSON.stringify(NOTIFICATION))).toEqual(
      NOTIFICATION,
    );
  });

  it('rejects malformed or incomplete payloads', () => {
    for (const payload of [
      '',
      'not-json',
      'null',
      '[]',
      JSON.stringify({documentId: 'doc-1', eventSeq: 1}),
      JSON.stringify({documentId: '', eventSeq: 1, treeVersion: 1}),
      JSON.stringify({documentId: 'doc-1', eventSeq: 0, treeVersion: 1}),
      JSON.stringify({documentId: 'doc-1', eventSeq: 1, treeVersion: 0}),
      JSON.stringify({documentId: 'doc-1', eventSeq: 1.5, treeVersion: 1}),
    ]) {
      expect(parseTreeNotification(payload)).toBeNull();
    }
  });
});
