import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  clientQuery: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
}));

vi.mock('./db.js', () => ({
  pool: {
    connect: mocks.connect,
    query: mocks.query,
  },
}));

import {
  createCommentThread,
  deleteCommentThread,
  setCommentBlocking,
  setCommentResolved,
} from './comments-db.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const REVIEWER = {color: '#db2777', id: 'user-reviewer', name: 'Rae'};

type ThreadRow = {
  id: string;
  document_id: string;
  quote: string;
  body: string;
  author_id: string;
  author_name: string;
  author_color: string | null;
  anchor_kind: string | null;
  asset_id: string | null;
  asset_x: number | null;
  asset_y: number | null;
  resolved: boolean;
  block_id: string | null;
  blocking: boolean;
  blocking_marked_by: string | null;
  blocking_marked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  replies: unknown[];
};

type EventRow = {
  id: string;
  document_id: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actor_id: string;
  actor_name: string;
  reason: string | null;
  manifest_digest: string;
  snapshot: unknown;
  from_state: string | null;
  to_state: string | null;
  transition_id: string | null;
  workflow_id: string | null;
  workflow_version: number | null;
  guard_results: Record<string, boolean> | null;
  decision_context: Record<string, unknown> | null;
  created_at: Date;
};

type BlockingEventRow = {
  id: string;
  document_id: string;
  thread_id: string;
  blocking: boolean;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date;
};

let documents: Array<{
  id: string;
  created_by: string | null;
  template_id: string | null;
  template_version: string | null;
  workflow_id: string | null;
  workflow_version: number | null;
  digest_version: number;
}>;
let threads: ThreadRow[];
let events: EventRow[];
let blockingEvents: BlockingEventRow[];
let sequence: number;

function stamp(): Date {
  sequence += 1;
  return new Date(Date.UTC(2026, 11, 6, 10, 0, sequence));
}

function threadRow(overrides: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id: 'thread-1',
    document_id: DOCUMENT_ID,
    quote: 'Needs a citation',
    body: 'Please cite this',
    author_id: 'user-author',
    author_name: 'Ada',
    author_color: null,
    anchor_kind: 'text',
    asset_id: null,
    asset_x: null,
    asset_y: null,
    resolved: false,
    block_id: null,
    blocking: false,
    blocking_marked_by: null,
    blocking_marked_at: null,
    created_at: stamp(),
    updated_at: stamp(),
    replies: [],
    ...overrides,
  };
}

function eventRow(
  event: EventRow['event'],
  digest = 'a'.repeat(64),
  reason: string | null = null,
): EventRow {
  return {
    id: `event-${sequence + 1}`,
    document_id: DOCUMENT_ID,
    event,
    actor_id: event === 'submit' ? 'user-author' : REVIEWER.id,
    actor_name: event === 'submit' ? 'Ada' : REVIEWER.name,
    reason,
    manifest_digest: digest,
    snapshot: null,
    from_state: null,
    to_state: null,
    transition_id: null,
    workflow_id: null,
    workflow_version: null,
    guard_results: null,
    decision_context: null,
    created_at: stamp(),
  };
}

function installQueries(): void {
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.replace(/\s+/gu, ' ').trim();

    if (
      text === 'BEGIN' ||
      text.startsWith('BEGIN ') ||
      text === 'COMMIT' ||
      text === 'ROLLBACK'
    ) {
      return {rowCount: 0, rows: []};
    }

    if (text.startsWith('INSERT INTO comment_threads')) {
      const [
        id,
        documentId,
        quote,
        body,
        authorId,
        authorName,
        authorColor,
        anchorKind,
        assetId,
        assetX,
        assetY,
        blockId,
      ] = params as [
        string,
        string,
        string,
        string,
        string,
        string,
        string | null,
        string,
        string | null,
        number | null,
        number | null,
        string | null,
      ];
      const row = threadRow({
        id,
        document_id: documentId,
        quote,
        body,
        author_id: authorId,
        author_name: authorName,
        author_color: authorColor,
        anchor_kind: anchorKind,
        asset_id: assetId,
        asset_x: assetX,
        asset_y: assetY,
        block_id: blockId,
      });
      threads.push(row);
      return {rowCount: 1, rows: [row]};
    }

    if (text.startsWith('SELECT id FROM documents')) {
      const [documentId] = params as [string];
      const document = documents.find((row) => row.id === documentId);
      return document === undefined
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [{id: document.id}]};
    }

    if (
      text.startsWith('SELECT template_id') &&
      text.includes('FROM documents')
    ) {
      const [documentId] = params as [string];
      const document = documents.find((row) => row.id === documentId);
      return document === undefined
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [document]};
    }

    if (text.startsWith('INSERT INTO comment_blocking_events')) {
      const [
        id,
        documentId,
        threadId,
        blocking,
        actorId,
        actorName,
        reason,
      ] = params as [
        string,
        string,
        string,
        boolean,
        string,
        string,
        string | null,
      ];
      const row: BlockingEventRow = {
        id,
        document_id: documentId,
        thread_id: threadId,
        blocking,
        actor_id: actorId,
        actor_name: actorName,
        reason,
        created_at: stamp(),
      };
      blockingEvents.push(row);
      return {rowCount: 1, rows: [row]};
    }

    if (text.startsWith('INSERT INTO document_status_events')) {
      const [
        id,
        documentId,
        event,
        actorId,
        actorName,
        reason,
        digest,
        snapshot,
        fromState,
        toState,
        transitionId,
        workflowId,
        workflowVersion,
        guardResults,
        decisionContext,
      ] = params as [
        string,
        string,
        EventRow['event'],
        string,
        string,
        string | null,
        string,
        unknown,
        string | null,
        string | null,
        string | null,
        string | null,
        number | null,
        unknown,
        unknown,
      ];
      const row: EventRow = {
        id,
        document_id: documentId,
        event,
        actor_id: actorId,
        actor_name: actorName,
        reason,
        manifest_digest: digest,
        snapshot:
          typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot,
        from_state: fromState,
        to_state: toState,
        transition_id: transitionId,
        workflow_id: workflowId,
        workflow_version: workflowVersion,
        guard_results:
          typeof guardResults === 'string'
            ? (JSON.parse(guardResults) as Record<string, boolean>)
            : (guardResults as Record<string, boolean> | null),
        decision_context:
          typeof decisionContext === 'string'
            ? (JSON.parse(decisionContext) as Record<string, unknown>)
            : (decisionContext as Record<string, unknown> | null),
        created_at: stamp(),
      };
      events.push(row);
      return {rowCount: 1, rows: [row]};
    }

    if (
      text.includes('FROM document_status_events') &&
      text.includes('LIMIT 1')
    ) {
      const latest = events.at(-1);
      return latest === undefined
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [latest]};
    }

    if (text.startsWith('SELECT resolved')) {
      const [documentId, threadId] = params as [string, string];
      const row = threads.find(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      return row === undefined
        ? {rowCount: 0, rows: []}
        : {rowCount: 1, rows: [{resolved: row.resolved}]};
    }

    if (text.startsWith('SELECT blocking')) {
      const [documentId, threadId] = params as [string, string];
      const row = threads.find(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      return row === undefined
        ? {rowCount: 0, rows: []}
        : {
            rowCount: 1,
            rows: [{blocking: row.blocking, resolved: row.resolved}],
          };
    }

    if (
      text.startsWith('UPDATE comment_threads') &&
      text.includes('SET resolved') &&
      text.includes('blocking = false')
    ) {
      const [documentId, threadId, actorId] = params as [
        string,
        string,
        string,
      ];
      const row = threads.find(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      if (row === undefined) {
        return {rowCount: 0, rows: []};
      }
      row.resolved = true;
      row.blocking = false;
      row.blocking_marked_by = actorId;
      row.blocking_marked_at = stamp();
      row.updated_at = stamp();
      return {rowCount: 1, rows: []};
    }

    if (text.startsWith('UPDATE comment_threads') && text.includes('SET resolved')) {
      const [documentId, threadId, resolved] = params as [
        string,
        string,
        boolean,
      ];
      const row = threads.find(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      if (row === undefined) {
        return {rowCount: 0, rows: []};
      }
      row.resolved = resolved;
      row.updated_at = stamp();
      return {rowCount: 1, rows: []};
    }

    if (text.startsWith('UPDATE comment_threads')) {
      const [documentId, threadId, blocking, actorId] = params as [
        string,
        string,
        boolean,
        string,
      ];
      const row = threads.find(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      if (row === undefined) {
        return {rowCount: 0, rows: []};
      }
      row.blocking = blocking;
      row.blocking_marked_by = actorId;
      row.blocking_marked_at = stamp();
      row.updated_at = stamp();
      return {rowCount: 1, rows: []};
    }

    if (text.startsWith('DELETE FROM comment_threads')) {
      const [documentId, threadId] = params as [string, string];
      const index = threads.findIndex(
        (thread) =>
          thread.document_id === documentId && thread.id === threadId,
      );
      if (index === -1) {
        return {rowCount: 0, rows: []};
      }
      threads.splice(index, 1);
      return {rowCount: 1, rows: []};
    }

    if (text.includes('FROM comment_threads')) {
      const [documentId, threadId] = params as [string, string | undefined];
      const rows = threads.filter(
        (thread) =>
          thread.document_id === documentId &&
          (threadId === undefined || thread.id === threadId),
      );
      return {rowCount: rows.length, rows};
    }

    throw new Error(`Unexpected SQL in comments test: ${sql}`);
  };

  mocks.query.mockImplementation(query);
  mocks.clientQuery.mockImplementation(query);
  mocks.connect.mockImplementation(async () => ({
    query: mocks.clientQuery,
    release: mocks.release,
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  documents = [
    {
      id: DOCUMENT_ID,
      created_by: 'user-author',
      template_id: 'controlled-policy',
      template_version: '1.0.0',
      workflow_id: null,
      workflow_version: null,
      digest_version: 1,
    },
  ];
  threads = [threadRow()];
  events = [];
  blockingEvents = [];
  sequence = 0;
  installQueries();
});

describe('createCommentThread block association', () => {
  it('stores a live block id on the thread', async () => {
    const thread = await createCommentThread(DOCUMENT_ID, {
      id: 'thread-2',
      quote: 'Needs a citation',
      body: 'Please cite this',
      author: {id: 'user-author', name: 'Ada'},
      blockId: 'block-purpose',
    });

    expect(thread.blockId).toBe('block-purpose');
    expect(threads.find((row) => row.id === 'thread-2')?.block_id).toBe(
      'block-purpose',
    );
    const insert = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(insert[0]).toContain('INSERT INTO comment_threads');
    expect(insert[1].at(-1)).toBe('block-purpose');
  });

  it('leaves the block association null when none is supplied', async () => {
    const thread = await createCommentThread(DOCUMENT_ID, {
      id: 'thread-2',
      quote: 'General note',
      body: 'No block',
      author: {id: 'user-author', name: 'Ada'},
    });

    expect(thread.blockId).toBeNull();
    expect(threads.find((row) => row.id === 'thread-2')?.block_id).toBeNull();
  });
});

describe('setCommentBlocking', () => {
  it('marks a thread blocking with the acting reviewer and timestamp', async () => {
    events = [eventRow('submit')];

    const thread = await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
      reason: 'Needs a citation',
    });

    expect(thread?.blocking).toBe(true);
    expect(thread?.blockingMarkedBy).toBe(REVIEWER.id);
    expect(thread?.blockingMarkedAt).not.toBeNull();
    expect(events.map((event) => event.event)).toEqual(['submit']);
    expect(blockingEvents).toHaveLength(1);
    expect(blockingEvents[0]).toMatchObject({
      actor_id: REVIEWER.id,
      blocking: true,
      reason: 'Needs a citation',
    });

    const lock = mocks.clientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('FOR UPDATE'),
    ) as [string, unknown[]];
    expect(lock[0]).toContain('FROM documents');
    expect(lock[1]).toEqual([DOCUMENT_ID]);

    const update = mocks.clientQuery.mock.calls.find(([sql]) =>
      String(sql).includes('UPDATE comment_threads'),
    ) as [string, unknown[]];
    expect(update[1]).toEqual([
      DOCUMENT_ID,
      'thread-1',
      true,
      REVIEWER.id,
    ]);
  });

  it('records a sticky reopen when the latest event is accept', async () => {
    events = [eventRow('submit'), eventRow('accept')];

    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
      reason: 'Contrast issue',
      claims: {
        actor: REVIEWER,
        bucket: 'acme',
        prefix: '',
        role: 'reviewer',
        templateRoles: {'controlled-policy': ['policy-reviewer']},
      },
    });

    expect(events.map((event) => event.event)).toEqual([
      'submit',
      'accept',
      'reopen',
    ]);
    expect(events.at(-1)).toMatchObject({
      actor_id: REVIEWER.id,
      reason: 'Contrast issue',
      from_state: 'accepted',
      to_state: 'reopened',
      transition_id: 'reopen',
      workflow_id: 'flowdoc/single-review',
      workflow_version: 1,
      guard_results: {},
      decision_context: {
        templateId: 'controlled-policy',
        templateVersion: '1.0.0',
        workflowId: 'flowdoc/single-review',
        workflowVersion: 1,
        digestVersion: 1,
        actorRoles: {base: 'reviewer', named: ['policy-reviewer']},
      },
    });
  });

  it('does not require a reason and supplies a clear reopen reason', async () => {
    events = [eventRow('submit'), eventRow('accept')];

    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
    });

    expect(events.at(-1)?.event).toBe('reopen');
    expect(events.at(-1)?.reason).toContain('thread-1');
  });

  it('clears blocking without restoring accepted', async () => {
    events = [eventRow('submit'), eventRow('accept')];

    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
      reason: 'Contrast issue',
    });
    const before = events.map((event) => event.event);

    const thread = await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: false,
      actor: REVIEWER,
    });

    expect(thread?.blocking).toBe(false);
    expect(thread?.blockingMarkedBy).toBe(REVIEWER.id);
    expect(events.map((event) => event.event)).toEqual(before);
    expect(events.at(-1)?.event).toBe('reopen');
  });

  it('retains both mark and clear events in the append-only history', async () => {
    events = [eventRow('submit')];

    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
      reason: 'Contrast issue',
    });
    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: false,
      actor: REVIEWER,
      reason: 'Fixed',
    });

    expect(blockingEvents.map((event) => event.blocking)).toEqual([
      true,
      false,
    ]);
    expect(blockingEvents.map((event) => event.actor_id)).toEqual([
      REVIEWER.id,
      REVIEWER.id,
    ]);
    expect(blockingEvents.map((event) => event.reason)).toEqual([
      'Contrast issue',
      'Fixed',
    ]);
  });

  it('does not insert a duplicate reopen for a second post-accept mark', async () => {
    events = [eventRow('submit'), eventRow('accept')];

    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
    });
    await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: REVIEWER,
    });

    expect(events.map((event) => event.event)).toEqual([
      'submit',
      'accept',
      'reopen',
    ]);
    expect(blockingEvents).toHaveLength(2);
  });

  it('lets the document author mark a blocking comment without a self-approval gate', async () => {
    const author = {color: '#2563eb', id: 'user-author', name: 'Ada'};
    documents = [
      {
        id: DOCUMENT_ID,
        created_by: author.id,
        template_id: 'controlled-policy',
        template_version: '1.0.0',
        workflow_id: null,
        workflow_version: null,
        digest_version: 1,
      },
    ];
    events = [eventRow('submit'), eventRow('accept')];

    const thread = await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      blocking: true,
      actor: author,
      reason: 'Author spotted a regression',
    });

    expect(thread?.blocking).toBe(true);
    expect(blockingEvents.at(-1)).toMatchObject({
      actor_id: author.id,
      blocking: true,
    });
    expect(events.at(-1)).toMatchObject({
      actor_id: author.id,
      event: 'reopen',
    });
  });

  it('does not let resolving the thread restore accepted', async () => {
    events = [
      eventRow('submit'),
      eventRow('accept'),
      eventRow('reopen', 'a'.repeat(64), 'Blocking comment'),
    ];
    threads[0]!.blocking = true;

    const thread = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: true,
      actor: REVIEWER,
      canClearBlocking: true,
    });

    expect(thread?.resolved).toBe(true);
    expect(thread?.blocking).toBe(false);
    expect(events.map((event) => event.event)).toEqual([
      'submit',
      'accept',
      'reopen',
    ]);
    expect(blockingEvents.at(-1)).toMatchObject({
      actor_id: REVIEWER.id,
      blocking: false,
      reason: 'resolved',
    });
  });

  it('un-resolving later does not restore blocking', async () => {
    threads[0]!.blocking = true;

    await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: true,
      actor: REVIEWER,
      canClearBlocking: true,
    });
    const thread = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: false,
      actor: REVIEWER,
      canClearBlocking: true,
    });

    expect(thread?.resolved).toBe(false);
    expect(thread?.blocking).toBe(false);
    expect(blockingEvents.map((event) => event.blocking)).toEqual([false]);
  });

  it('refuses to let a commenter clear a reviewer blocker', async () => {
    const commenter = {color: '#2563eb', id: 'user-commenter', name: 'Cory'};
    threads[0]!.blocking = true;

    await expect(
      setCommentResolved({
        documentId: DOCUMENT_ID,
        threadId: 'thread-1',
        resolved: true,
        actor: commenter,
        canClearBlocking: false,
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Resolving a blocking comment requires review access',
    });

    expect(threads[0]!.blocking).toBe(true);
    expect(threads[0]!.resolved).toBe(false);
    expect(blockingEvents).toHaveLength(0);
  });

  it('lets a commenter resolve a non-blocking thread', async () => {
    const commenter = {color: '#2563eb', id: 'user-commenter', name: 'Cory'};

    const thread = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: true,
      actor: commenter,
      canClearBlocking: false,
    });

    expect(thread?.resolved).toBe(true);
    expect(thread?.blocking).toBe(false);
    expect(blockingEvents).toHaveLength(0);
  });

  it('does not let a commenter recreate a blocker by un-resolving', async () => {
    const commenter = {color: '#2563eb', id: 'user-commenter', name: 'Cory'};
    threads[0]!.blocking = true;

    await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: true,
      actor: REVIEWER,
      canClearBlocking: true,
    });
    const thread = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: false,
      actor: commenter,
      canClearBlocking: false,
    });

    expect(thread?.blocking).toBe(false);
    expect(blockingEvents.map((event) => event.blocking)).toEqual([false]);
    expect(blockingEvents.at(-1)?.actor_id).toBe(REVIEWER.id);
  });

  it('refuses to let a commenter delete an open blocking thread', async () => {
    const commenter = {color: '#2563eb', id: 'user-commenter', name: 'Cory'};
    threads[0]!.blocking = true;

    await expect(
      deleteCommentThread({
        documentId: DOCUMENT_ID,
        threadId: 'thread-1',
        actor: commenter,
        canDeleteBlocking: false,
      }),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Deleting a blocking comment requires review access',
    });

    expect(threads).toHaveLength(1);
    expect(threads[0]?.blocking).toBe(true);
    expect(blockingEvents).toHaveLength(0);
  });

  it('lets a reviewer delete an open blocking thread with an audit event', async () => {
    threads[0]!.blocking = true;

    const deleted = await deleteCommentThread({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      actor: REVIEWER,
      canDeleteBlocking: true,
    });

    expect(deleted).toBe(true);
    expect(threads).toHaveLength(0);
    expect(blockingEvents).toEqual([
      expect.objectContaining({
        actor_id: REVIEWER.id,
        blocking: false,
        reason: 'thread deleted',
        thread_id: 'thread-1',
      }),
    ]);
  });

  it('lets a commenter delete a non-blocking thread', async () => {
    const commenter = {color: '#2563eb', id: 'user-commenter', name: 'Cory'};

    const deleted = await deleteCommentThread({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      actor: commenter,
      canDeleteBlocking: false,
    });

    expect(deleted).toBe(true);
    expect(threads).toHaveLength(0);
    expect(blockingEvents).toHaveLength(0);
  });

  it('returns false when deleting a missing thread', async () => {
    const deleted = await deleteCommentThread({
      documentId: DOCUMENT_ID,
      threadId: 'missing-thread',
      actor: REVIEWER,
      canDeleteBlocking: true,
    });

    expect(deleted).toBe(false);
    expect(blockingEvents).toHaveLength(0);
  });

  it('returns null for a thread outside the document scope', async () => {
    events = [eventRow('submit')];

    const thread = await setCommentBlocking({
      documentId: DOCUMENT_ID,
      threadId: 'missing-thread',
      blocking: true,
      actor: REVIEWER,
    });

    expect(thread).toBeNull();
    expect(events.map((event) => event.event)).toEqual(['submit']);
  });

  it('rejects marking a resolved thread blocking', async () => {
    threads[0]!.resolved = true;
    events = [eventRow('submit')];

    await expect(
      setCommentBlocking({
        documentId: DOCUMENT_ID,
        threadId: 'thread-1',
        blocking: true,
        actor: REVIEWER,
        reason: 'Resurrect',
      }),
    ).rejects.toMatchObject({status: 409, code: 'ThreadResolved'});

    expect(threads[0]!.blocking).toBe(false);
    expect(blockingEvents).toHaveLength(0);
    expect(events.map((event) => event.event)).toEqual(['submit']);
  });

  it('keeps a thread non-blocking after resolve then un-resolve', async () => {
    threads[0]!.blocking = true;

    const resolved = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: true,
      actor: REVIEWER,
      canClearBlocking: true,
    });
    const reopened = await setCommentResolved({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: false,
      actor: REVIEWER,
      canClearBlocking: true,
    });

    expect(resolved?.blocking).toBe(false);
    expect(reopened?.blocking).toBe(false);
    expect(reopened?.resolved).toBe(false);
    expect(blockingEvents.map((event) => event.blocking)).toEqual([false]);
  });
});
