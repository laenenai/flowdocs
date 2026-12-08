// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollaborativeEditorProps } from 'flowdoc';
import { ApiError, getAppConfig, getDocument, type DocumentSummary } from '../api/client';
import { fetchCollabToken, type CollabToken } from '../api/collab';
import { useAuth } from '../auth/AuthProvider';
import { DocumentPage } from './DocumentPage';

const editorCapture = vi.hoisted(() => ({
  props: null as CollaborativeEditorProps | null,
}));

vi.mock('flowdoc', () => ({
  CollaborativeEditor: (props: CollaborativeEditorProps) => {
    editorCapture.props = props;
    return <div data-testid="collaborative-editor" />;
  },
}));

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, getDocument: vi.fn(), getAppConfig: vi.fn() };
});

vi.mock('../api/collab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/collab')>();
  return { ...actual, fetchCollabToken: vi.fn() };
});

vi.mock('../auth/AuthProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/AuthProvider')>();
  return { ...actual, useAuth: vi.fn() };
});

const getDocumentMock = vi.mocked(getDocument);
const getAppConfigMock = vi.mocked(getAppConfig);
const fetchCollabTokenMock = vi.mocked(fetchCollabToken);
const useAuthMock = vi.mocked(useAuth);

const DOCUMENT_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const summary: DocumentSummary = {
  id: DOCUMENT_ID,
  bucket: 'demo-bucket',
  key: `documents/${DOCUMENT_ID}`,
  address: `demo-bucket/documents/${DOCUMENT_ID}`,
  title: 'Shared launch plan',
  createdAt: '2026-12-08T09:00:00Z',
  updatedAt: '2026-12-08T10:00:00Z',
};

function collabToken(token: string): CollabToken {
  return {
    token,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
  };
}

function editorProps(): CollaborativeEditorProps {
  if (editorCapture.props === null) {
    throw new Error('the collaborative editor was not rendered');
  }
  return editorCapture.props;
}

function renderDocumentPage(id = DOCUMENT_ID) {
  return render(
    <MemoryRouter initialEntries={[`/doc/${id}`]}>
      <Routes>
        <Route path="/doc/:id" element={<DocumentPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  editorCapture.props = null;
  getDocumentMock.mockReset().mockResolvedValue(summary);
  getAppConfigMock.mockReset().mockResolvedValue({
    collabUrl: 'ws://localhost:1234/collaboration',
    bucket: 'demo-bucket',
  });
  fetchCollabTokenMock.mockReset().mockResolvedValue(collabToken('token-one'));
  useAuthMock.mockReset().mockReturnValue({
    loading: false,
    user: {
      id: 'user-1',
      name: 'Ada Lovelace',
      email: 'ada@example.test',
      color: '#7c3aed',
    },
    login: vi.fn(),
    logout: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DocumentPage', () => {
  it('renders the title and gives the editor its document, config, token, user, and refresh callback', async () => {
    fetchCollabTokenMock
      .mockReset()
      .mockResolvedValueOnce(collabToken('token-one'))
      .mockResolvedValueOnce(collabToken('token-two'));

    renderDocumentPage();

    expect(await screen.findByRole('heading', { name: 'Shared launch plan' })).toBeTruthy();
    await screen.findByTestId('collaborative-editor');
    expect(editorProps()).toMatchObject({
      documentId: DOCUMENT_ID,
      collabUrl: 'ws://localhost:1234/collaboration',
      accessToken: 'token-one',
      user: { name: 'Ada Lovelace', color: '#7c3aed' },
    });
    expect(editorProps().refreshAccessToken).toBeInstanceOf(Function);

    await act(async () => {
      await editorProps().refreshAccessToken?.();
    });

    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(2);
    expect(fetchCollabTokenMock).toHaveBeenLastCalledWith(DOCUMENT_ID);
    expect(editorProps().accessToken).toBe('token-two');
  });

  it('waits for a token before mounting the editor', async () => {
    fetchCollabTokenMock.mockReset().mockImplementation(
      () => new Promise<CollabToken>(() => {}),
    );

    renderDocumentPage();

    expect(await screen.findByRole('heading', { name: 'Shared launch plan' })).toBeTruthy();
    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
    expect(screen.getByText('Preparing secure editing session…')).toBeTruthy();
  });

  it('offers a return-to-document sign-in link when the token request is unauthorized', async () => {
    fetchCollabTokenMock.mockReset().mockRejectedValue(
      new ApiError(401, { error: 'session expired' }),
    );

    renderDocumentPage();

    expect(await screen.findByRole('heading', { name: 'Shared launch plan' })).toBeTruthy();
    const signIn = await screen.findByRole('link', { name: 'Sign in again' });
    expect(signIn.getAttribute('href')).toBe(
      `/bff/login?returnTo=${encodeURIComponent(`/doc/${DOCUMENT_ID}`)}`,
    );
    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
  });

  it('keeps sign-in recovery visible when document loading and token fetching both return 401', async () => {
    getDocumentMock.mockRejectedValue(
      new ApiError(401, { error: 'session expired' }),
    );
    fetchCollabTokenMock.mockReset().mockRejectedValue(
      new ApiError(401, { error: 'session expired' }),
    );

    renderDocumentPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not open this document');
    const signIn = within(alert).getByRole('link', { name: 'Sign in again' });
    expect(signIn.getAttribute('href')).toBe(
      `/bff/login?returnTo=${encodeURIComponent(`/doc/${DOCUMENT_ID}`)}`,
    );
  });

  it.each([
    [404, 'This document does not exist or may have been deleted.'],
    [403, 'You do not have permission to open this document.'],
    [0, 'The server could not be reached. Check your connection and try again.'],
  ])('shows a readable load error for HTTP %s without mounting the editor', async (status, message) => {
    getDocumentMock.mockRejectedValue(new ApiError(status, undefined));

    renderDocumentPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not open this document');
    expect(alert.textContent).toContain(message);
    expect(within(alert).getByRole('link', { name: 'Back to documents' }).getAttribute('href')).toBe('/');
    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
  });

  it('shows editor status and connection errors surfaced by the editor', async () => {
    renderDocumentPage();
    await screen.findByTestId('collaborative-editor');

    act(() => {
      editorProps().onStatusChange?.('connected');
    });
    expect(screen.getByText('Connected')).toBeTruthy();

    act(() => {
      editorProps().onError?.(new Error('websocket closed'));
    });
    expect(screen.getByRole('alert').textContent).toContain('websocket closed');
  });
});
