// Comment event listening: an event reaches only the subscribers of its
// document, an unsubscribe stops delivery without disturbing the other
// subscriptions — even the other subscribers of the same document — and
// a document's registry entry lives from its first subscriber to its
// last unsubscribe, so per-document state cannot leak. The tests drive
// the in-memory double, which shares its registry with the Postgres
// listener, so they exercise the production fan-out.

import {describe, expect, it} from 'vitest';

import {type CommentEvent, MemoryCommentEventSource, parseCommentEvent} from './comment-events.js';

describe('comment event sources', () => {
  it('fans out only to subscribers of the event document', () => {
    const source = new MemoryCommentEventSource();
    const a: CommentEvent[] = [];
    const b: CommentEvent[] = [];
    const offA = source.subscribe('doc-a', (e) => a.push(e));
    source.subscribe('doc-b', (e) => b.push(e));
    source.publish({documentId: 'doc-a', threadId: 't', kind: 'created', at: 'now'});
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
    offA();
    source.publish({documentId: 'doc-a', threadId: 't', kind: 'created', at: 'now'});
    source.publish({documentId: 'doc-b', threadId: 't', kind: 'created', at: 'now'});
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
  });

  it('fans out to every subscriber of a document until the last unsubscribe', () => {
    const source = new MemoryCommentEventSource();
    const first: CommentEvent[] = [];
    const second: CommentEvent[] = [];
    const event: CommentEvent = {
      documentId: 'doc-a',
      threadId: 't',
      kind: 'created',
      at: 'now',
    };
    expect(source.hasSubscribers('doc-a')).toBe(false);
    const offFirst = source.subscribe('doc-a', (e) => first.push(e));
    const offSecond = source.subscribe('doc-a', (e) => second.push(e));

    // The same publish reaches both viewers of the document.
    source.publish(event);
    expect(first).toEqual([event]);
    expect(second).toEqual([event]);
    expect(source.hasSubscribers('doc-a')).toBe(true);

    // One viewer leaving must not disturb the other, nor drop the entry.
    offFirst();
    expect(source.hasSubscribers('doc-a')).toBe(true);
    source.publish(event);
    expect(first).toEqual([event]);
    expect(second).toEqual([event, event]);

    // The document entry is removed only by the last unsubscribe.
    offSecond();
    expect(source.hasSubscribers('doc-a')).toBe(false);
    source.publish(event);
    expect(first).toEqual([event]);
    expect(second).toEqual([event, event]);
  });

  it('delivers raw notification payloads through the parser', () => {
    const source = new MemoryCommentEventSource();
    const heard: CommentEvent[] = [];
    source.subscribe('doc-a', (event) => heard.push(event));
    source.publish(
      '{"documentId":"doc-a","threadId":"t","kind":"updated","at":"2026-12-09T00:00:00.000Z","annotationId":"ann-1"}',
    );
    expect(heard).toEqual([
      {
        documentId: 'doc-a',
        threadId: 't',
        kind: 'updated',
        at: '2026-12-09T00:00:00.000Z',
        annotationId: 'ann-1',
      },
    ]);
  });

  it('ignores malformed payloads without throwing', () => {
    const source = new MemoryCommentEventSource();
    const heard: CommentEvent[] = [];
    source.subscribe('doc-a', (event) => heard.push(event));
    expect(() => source.publish('not a json')).not.toThrow();
    expect(heard).toHaveLength(0);
  });

  it('parses a valid payload and rejects malformed ones', () => {
    expect(
      parseCommentEvent('{"documentId":"doc","threadId":"t","kind":"created","at":"now"}'),
    ).toEqual({documentId: 'doc', threadId: 't', kind: 'created', at: 'now'});
    expect(
      parseCommentEvent(
        '{"documentId":"doc","threadId":"t","kind":"created","at":"now","annotationId":"a1"}',
      ),
    ).toEqual({
      documentId: 'doc',
      threadId: 't',
      kind: 'created',
      at: 'now',
      annotationId: 'a1',
    });
    // An invalid optional annotationId is dropped, not fatal.
    expect(
      parseCommentEvent(
        '{"documentId":"doc","threadId":"t","kind":"created","at":"now","annotationId":42}',
      ),
    ).toEqual({documentId: 'doc', threadId: 't', kind: 'created', at: 'now'});
    expect(parseCommentEvent(undefined)).toBeNull();
    expect(parseCommentEvent('')).toBeNull();
    expect(parseCommentEvent('not a json')).toBeNull();
    expect(parseCommentEvent('[]')).toBeNull();
    expect(parseCommentEvent('{"documentId":"doc"}')).toBeNull();
    expect(
      parseCommentEvent('{"documentId":"doc","threadId":"t","kind":"created"}'),
    ).toBeNull();
    expect(
      parseCommentEvent('{"documentId":"doc","threadId":"t","kind":"exploded","at":"now"}'),
    ).toBeNull();
    expect(
      parseCommentEvent('{"documentId":42,"threadId":"t","kind":"created","at":"now"}'),
    ).toBeNull();
    expect(
      parseCommentEvent('{"documentId":"","threadId":"t","kind":"created","at":"now"}'),
    ).toBeNull();
  });
});
