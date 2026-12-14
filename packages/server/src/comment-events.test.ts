// Comment change events: every committed comment mutation publishes one
// identifier-only payload on a dedicated Postgres channel. The later SSE
// tasks replay exactly this JSON to browsers, so bodies, authors, and
// geometry must never ride the payload — a leak here is a privacy
// regression, not just a size problem.

import {describe, expect, it} from 'vitest';

import {COMMENT_EVENT_CHANNEL, notifyCommentChanged} from './comment-events.js';

describe('notifyCommentChanged', () => {
  it('publishes a parameterized identifier-only payload', async () => {
    const calls: unknown[][] = [];
    const client = {
      query: async (text: string, values?: unknown[]) => {
        calls.push([text, values]);
      },
    };
    await notifyCommentChanged(
      {
        documentId: 'doc',
        threadId: 't1',
        kind: 'created',
        at: '2026-12-09T00:00:00.000Z',
      },
      client,
    );
    expect(String(calls[0][0])).toContain('pg_notify');
    const [channel, payload] = calls[0][1] as unknown[];
    expect(channel).toBe(COMMENT_EVENT_CHANNEL);
    expect(String(payload)).not.toContain('body');
    expect(JSON.parse(String(payload))).toMatchObject({
      documentId: 'doc',
      threadId: 't1',
      kind: 'created',
    });
  });

  it('serializes the annotation id without adding annotation content', async () => {
    const calls: unknown[][] = [];
    const client = {
      query: async (text: string, values?: unknown[]) => {
        calls.push([text, values]);
      },
    };
    await notifyCommentChanged(
      {
        documentId: 'doc',
        threadId: 'pdf-thread',
        kind: 'created',
        at: '2026-12-09T00:00:00.000Z',
        annotationId: 'annotation-1',
      },
      client,
    );

    const [, payload] = calls[0][1] as unknown[];
    expect(JSON.parse(String(payload))).toEqual({
      documentId: 'doc',
      threadId: 'pdf-thread',
      kind: 'created',
      at: '2026-12-09T00:00:00.000Z',
      annotationId: 'annotation-1',
    });
    expect(String(payload)).not.toContain('geometry');
    expect(String(payload)).not.toContain('quote');
    expect(String(payload)).not.toContain('body');
  });
});
