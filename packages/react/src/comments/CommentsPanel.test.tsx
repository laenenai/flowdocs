// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {JSX} from 'react';
import {CommentsPanel} from './CommentsPanel';
import type {CommentThread} from './types';
import type {UseCommentsResult} from './useComments';

afterEach(cleanup);

const author = {color: '#2563eb', id: 'alice', name: 'Alice'};

const thread: CommentThread = {
  anchor: {kind: 'text'},
  author,
  body: 'Existing thread body',
  createdAt: '2026-01-01T00:00:00.000Z',
  documentId: 'doc-1',
  id: 'thread-1',
  quote: 'quoted text',
  replies: [],
  resolved: false,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function commentsResult(): UseCommentsResult {
  return {
    createThread: vi.fn(),
    error: null,
    loading: false,
    refresh: vi.fn(),
    removeThread: vi.fn(),
    reply: vi.fn(),
    setResolved: vi.fn(),
    threads: [thread],
  };
}

function renderPanel(
  canComment: boolean,
  pending: {id: string; quote: string} | null = null,
): void {
  function Panel(): JSX.Element {
    return (
      <CommentsPanel
        author={author}
        canComment={canComment}
        comments={commentsResult()}
        onCancelPending={vi.fn()}
        onClose={vi.fn()}
        onDeleteThread={vi.fn(async () => undefined)}
        onFocusThread={vi.fn()}
        onResolveThread={vi.fn(async () => undefined)}
        onSubmitPending={vi.fn(async () => undefined)}
        pending={pending}
      />
    );
  }
  render(<Panel />);
}

describe('CommentsPanel viewer mode', () => {
  it('shows threads without reply, resolve, or delete actions', () => {
    renderPanel(false);

    expect(screen.getByText('Existing thread body')).not.toBeNull();
    expect(screen.queryByLabelText('Reply to comment')).toBeNull();
    expect(screen.queryByRole('button', {name: 'Reply'})).toBeNull();
    expect(screen.queryByRole('button', {name: 'Resolve'})).toBeNull();
    expect(screen.queryByRole('button', {name: 'Delete'})).toBeNull();
  });

  it('hides the pending composer for viewers', () => {
    renderPanel(false, {id: 'pending-1', quote: 'draft quote'});

    expect(screen.queryByLabelText('Comment body')).toBeNull();
    expect(screen.queryByRole('button', {name: 'Add comment'})).toBeNull();
  });

  it('keeps mutation controls for commenters', () => {
    renderPanel(true);

    expect(screen.getByLabelText('Reply to comment')).not.toBeNull();
    expect(screen.getByRole('button', {name: 'Reply'})).not.toBeNull();
    expect(screen.getByRole('button', {name: 'Resolve'})).not.toBeNull();
    expect(screen.getByRole('button', {name: 'Delete'})).not.toBeNull();
  });
});
