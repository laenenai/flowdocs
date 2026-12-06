import type {PoolClient} from 'pg';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import {readStoredState} from './document-store.js';
import {
  assertDocumentBaseCurrent,
  blocksFromYState,
  createYStateFromMarkdown,
  markdownFromYState,
} from './markdown.js';

// The base check reads the latest stored state through the transactional
// store; the unit tests control it without a live database.
vi.mock('./document-store.js', () => ({
  readStoredState: vi.fn(),
  resolveDocumentKey: vi.fn(),
  writeStoredState: vi.fn(),
}));

// The base check must read on the caller's (lock-held) client; the store
// itself is mocked, so a minimal stand-in suffices.
const STORE_CLIENT = {query: vi.fn()} as unknown as Pick<
  PoolClient,
  'query'
>;

const SAMPLE = [
  '# Hello',
  '',
  'This is **bold** and *italic*.',
  '',
  '- one',
  '- two',
  '',
  '| A | B |',
  '| --- | --- |',
  '| 1 | 2 |',
].join('\n');

describe('markdown conversion', () => {
  it('round-trips commonmark and GFM tables', () => {
    const state = createYStateFromMarkdown(SAMPLE);
    const markdown = markdownFromYState(state);

    expect(markdown).toContain('# Hello');
    expect(markdown).toContain('**bold**');
    expect(markdown).toContain('- one');
    expect(markdown).toContain('| A');
  });

  it('gives every top-level block a stable id', () => {
    const blocks = blocksFromYState(createYStateFromMarkdown(SAMPLE));
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length);
    expect(blocks.map((block) => block.type)).toEqual(
      expect.arrayContaining(['heading', 'paragraph', 'list', 'table']),
    );
  });
});

describe('assertDocumentBaseCurrent', () => {
  beforeEach(() => {
    vi.mocked(readStoredState).mockResolvedValue(null);
  });

  it('returns a retryable error when the live document is older than the stored state', async () => {
    const local = new Y.Doc();
    local.getText('t').insert(0, 'old');
    // The stored snapshot holds the live room's history plus a later edit
    // from another instance that this room has not received yet.
    const stored = new Y.Doc();
    Y.applyUpdate(stored, Y.encodeStateAsUpdate(local));
    stored.getText('t').insert(0, 'newer ');
    vi.mocked(readStoredState).mockResolvedValue(
      Y.encodeStateAsUpdate(stored),
    );

    await expect(
      assertDocumentBaseCurrent({documentId: 'doc-1', document: local, client: STORE_CLIENT}),
    ).rejects.toMatchObject({status: 503, code: 'DocumentSyncPending'});
    // The read must run on the supplied (lock-held) client.
    expect(readStoredState).toHaveBeenCalledWith('doc-1', STORE_CLIENT);
  });

  it('returns a retryable error when the room never received the persisted peer state', async () => {
    // The initial peer sync timed out: the room has only local content and
    // knows nothing about the persisted state's clients.
    const persisted = new Y.Doc();
    persisted.getText('t').insert(0, 'persisted elsewhere');
    vi.mocked(readStoredState).mockResolvedValue(
      Y.encodeStateAsUpdate(persisted),
    );
    const local = new Y.Doc();
    local.getText('t').insert(0, 'local only');

    await expect(
      assertDocumentBaseCurrent({documentId: 'doc-1', document: local, client: STORE_CLIENT}),
    ).rejects.toMatchObject({status: 503, code: 'DocumentSyncPending'});
  });

  it('accepts the base when the live room covers the stored state', async () => {
    const persisted = new Y.Doc();
    persisted.getText('t').insert(0, 'persisted');
    const snapshot = Y.encodeStateAsUpdate(persisted);
    const live = new Y.Doc();
    Y.applyUpdate(live, snapshot);
    live.getText('t').insert(0, 'unsaved ');
    vi.mocked(readStoredState).mockResolvedValue(snapshot);

    await expect(
      assertDocumentBaseCurrent({documentId: 'doc-1', document: live, client: STORE_CLIENT}),
    ).resolves.toBeUndefined();
  });

  it('accepts the base when the live room matches the stored state exactly', async () => {
    const persisted = new Y.Doc();
    persisted.getText('t').insert(0, 'persisted');
    const snapshot = Y.encodeStateAsUpdate(persisted);
    const live = new Y.Doc();
    Y.applyUpdate(live, snapshot);
    vi.mocked(readStoredState).mockResolvedValue(snapshot);

    await expect(
      assertDocumentBaseCurrent({documentId: 'doc-1', document: live, client: STORE_CLIENT}),
    ).resolves.toBeUndefined();
  });

  it('accepts the base when nothing is stored yet', async () => {
    const live = new Y.Doc();
    live.getText('t').insert(0, 'fresh room');

    await expect(
      assertDocumentBaseCurrent({documentId: 'doc-1', document: live, client: STORE_CLIENT}),
    ).resolves.toBeUndefined();
  });
});
