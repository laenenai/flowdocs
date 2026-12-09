// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollaborativeEditorProps, CommentsConfig } from 'flowdoc';

import { SectionEditor } from './SectionEditor';
import { fetchCollabToken } from '../api/collab';
import { getAppConfig } from '../api/client';
import { useAuth } from '../auth/AuthProvider';

const editorCapture = vi.hoisted(() => ({
  props: null as CollaborativeEditorProps | null,
  mounts: [] as string[],
  unmounts: [] as string[],
}));

const commentsCapture = vi.hoisted(() => ({
  options: [] as Array<{ baseUrl: string }>,
  adapter: { list: async () => [] },
}));

vi.mock('flowdoc', () => ({
  CollaborativeEditor: (props: CollaborativeEditorProps) => {
    editorCapture.props = props;
    useEffect(() => {
      editorCapture.mounts.push(props.documentId);
      return () => {
        editorCapture.unmounts.push(props.documentId);
      };
    }, [props.documentId]);
    return <div data-testid="collaborative-editor" data-document-id={props.documentId} />;
  },
  createHttpCommentsAdapter: (options: { baseUrl: string }) => {
    commentsCapture.options.push(options);
    return commentsCapture.adapter;
  },
}));

vi.mock('../api/collab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/collab')>();
  return { ...actual, fetchCollabToken: vi.fn() };
});

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    getAppConfig: vi.fn(),
    uploadDocumentAsset: vi.fn(),
    fetchDocumentAsset: vi.fn(),
  };
});

vi.mock('../auth/AuthProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/AuthProvider')>();
  return { ...actual, useAuth: vi.fn() };
});

const fetchCollabTokenMock = vi.mocked(fetchCollabToken);
const getAppConfigMock = vi.mocked(getAppConfig);
const useAuthMock = vi.mocked(useAuth);

const TREE_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const CONTENT_ID = '9f0d5f2e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const OTHER_CONTENT_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

beforeEach(() => {
  editorCapture.props = null;
  editorCapture.mounts = [];
  editorCapture.unmounts = [];
  commentsCapture.options = [];
  fetchCollabTokenMock.mockReset();
  getAppConfigMock.mockReset();
  useAuthMock.mockReset();

  fetchCollabTokenMock.mockImplementation(async (documentId) => ({
    token: `token-${documentId}`,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  }));
  getAppConfigMock.mockResolvedValue({
    collabUrl: 'ws://collab.test',
    bucket: 'demo',
    pdfEnabled: false,
  });
  useAuthMock.mockReturnValue({
    loading: false,
    user: { id: 'u1', name: 'Ada', email: 'ada@example.com', color: '#2563eb' },
    login: vi.fn(),
    logout: vi.fn(),
  });
});

afterEach(cleanup);

describe('SectionEditor', () => {
  it('requests a collab token for the content document and mounts the editor', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly={false} canComment />);

    await waitFor(() =>
      expect(screen.getByTestId('collaborative-editor')).toBeTruthy(),
    );
    expect(fetchCollabTokenMock).toHaveBeenCalledWith(CONTENT_ID);
    expect(editorCapture.props).toMatchObject({
      documentId: CONTENT_ID,
      collabUrl: 'ws://collab.test',
      accessToken: `token-${CONTENT_ID}`,
      readOnly: false,
      user: { name: 'Ada', color: '#2563eb' },
    });
  });

  it('does not request a token for the tree container id', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly={false} canComment />);

    await waitFor(() => expect(fetchCollabTokenMock).toHaveBeenCalled());
    expect(fetchCollabTokenMock).not.toHaveBeenCalledWith(TREE_ID);
  });

  it('unmounts the previous editor when the content document changes', async () => {
    const { rerender } = render(
      <SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly={false} canComment />,
    );
    await waitFor(() =>
      expect(editorCapture.props?.documentId).toBe(CONTENT_ID),
    );

    rerender(
      <SectionEditor
        documentId={TREE_ID}
        contentDocumentId={OTHER_CONTENT_ID}
        readOnly={false}
        canComment
      />,
    );

    await waitFor(() =>
      expect(editorCapture.props?.documentId).toBe(OTHER_CONTENT_ID),
    );
    expect(fetchCollabTokenMock).toHaveBeenCalledWith(OTHER_CONTENT_ID);
    expect(editorCapture.unmounts).toContain(CONTENT_ID);
    expect(editorCapture.mounts).toContain(OTHER_CONTENT_ID);
  });

  it('mounts a same-origin comments adapter bound to the section author', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly={false} canComment />);

    await waitFor(() => expect(editorCapture.props).not.toBeNull());
    const comments = editorCapture.props?.comments as CommentsConfig;
    expect(commentsCapture.options).toContainEqual({ baseUrl: '' });
    expect(comments.adapter).toBe(commentsCapture.adapter);
    expect(comments.author).toEqual({ id: 'u1', name: 'Ada', color: '#2563eb' });
    expect(comments.canComment).toBe(true);
    // The adapter is bound to the content document, never the tree container.
    expect(fetchCollabTokenMock).toHaveBeenCalledWith(CONTENT_ID);
  });

  it('keeps the editor read-only but allows comments when comment outlives edit', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly canComment />);
    await waitFor(() => expect(editorCapture.props).not.toBeNull());
    const comments = editorCapture.props?.comments as CommentsConfig;
    expect(editorCapture.props?.readOnly).toBe(true);
    expect(comments.canComment).toBe(true);
  });

  it('keeps the editor editable but hides comment UI when edit outlives comment', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly={false} canComment={false} />);
    await waitFor(() => expect(editorCapture.props).not.toBeNull());
    const comments = editorCapture.props?.comments as CommentsConfig;
    expect(editorCapture.props?.readOnly).toBe(false);
    expect(comments.canComment).toBe(false);
  });

  it('passes the read-only flag through to the editor', async () => {
    render(<SectionEditor documentId={TREE_ID} contentDocumentId={CONTENT_ID} readOnly canComment={false} />);

    await waitFor(() => expect(editorCapture.props).not.toBeNull());
    expect(editorCapture.props?.readOnly).toBe(true);
  });
});
