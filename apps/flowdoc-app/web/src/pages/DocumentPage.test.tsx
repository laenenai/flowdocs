// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetSummary, CollaborativeEditorProps } from 'flowdoc';
import {
  ApiError,
  fetchDocumentAsset,
  getAppConfig,
  getDocument,
  getDocumentAccess,
  getRequirements,
  uploadDocumentAsset,
  type DocumentSummary,
} from '../api/client';
import { describeRequirementsError } from '../api/requirements';
import type {
  DocumentRole,
  RequirementBlock,
  RequirementsProjection,
  RequirementSection,
} from '../api/types';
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
  return {
    ...actual,
    getDocument: vi.fn(),
    getAppConfig: vi.fn(),
    getDocumentAccess: vi.fn(),
    getRequirements: vi.fn(),
    uploadDocumentAsset: vi.fn(),
    fetchDocumentAsset: vi.fn(),
  };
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
const getDocumentAccessMock = vi.mocked(getDocumentAccess);
const getRequirementsMock = vi.mocked(getRequirements);
const uploadDocumentAssetMock = vi.mocked(uploadDocumentAsset);
const fetchDocumentAssetMock = vi.mocked(fetchDocumentAsset);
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

const EMPTY_PROJECTION: RequirementsProjection = {
  status: 'draft',
  manifestDigest: '',
  template: null,
  summary: {
    requiredTotal: 0,
    requiredMet: 0,
    requiredApproved: 0,
    blockingComments: 0,
    submissionMet: false,
  },
  blocks: [],
  checks: [],
  comments: [],
  sections: [],
  workflow: null,
  digestVersion: 1,
  reasons: [],
  latestSignoff: null,
  latestStatusEvent: null,
  allowedActions: [],
  canManageBlockingComments: false,
};

function projection(
  overrides: Partial<RequirementsProjection> = {},
): RequirementsProjection {
  return { ...EMPTY_PROJECTION, ...overrides };
}

function section(
  overrides: Partial<RequirementSection> = {},
): RequirementSection {
  return {
    key: 'finance',
    label: 'Finance',
    instructions: null,
    ordinal: 1,
    status: 'draft',
    capabilities: { read: true, comment: true, write: true, review: true },
    canUnlock: false,
    requiredTotal: 1,
    requiredMet: 0,
    ...overrides,
  };
}

function block(overrides: Partial<RequirementBlock> = {}): RequirementBlock {
  return {
    blockId: 'block-parties',
    key: null,
    label: 'Parties',
    blockType: 'paragraph',
    required: true,
    present: true,
    status: 'draft',
    instructions: 'Name both parties.',
    digest: 'b'.repeat(64),
    stale: false,
    tracked: true,
    submissionMet: false,
    latestSignoff: null,
    allowedActions: ['open'],
    sectionKey: null,
    readonly: false,
    locked: false,
    canUnlock: false,
    lastLockEvent: null,
    changedSinceAcceptance: false,
    ...overrides,
  };
}

const SECTIONED_PROJECTION: RequirementsProjection = projection({
  sections: [
    section({
      key: 'finance',
      instructions: 'Budget, assumptions, and financial risks.',
      canUnlock: true,
    }),
  ],
  blocks: [block({ key: 'parties', sectionKey: 'finance' })],
});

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
  getDocumentAccessMock.mockReset().mockResolvedValue({ role: 'owner' });
  getRequirementsMock.mockReset().mockResolvedValue(projection());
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

  it('passes the mapped section and block policies to the editor beside the panel', async () => {
    getRequirementsMock.mockResolvedValue(SECTIONED_PROJECTION);

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    expect(
      screen.getByRole('complementary', { name: 'Document requirements' }),
    ).toBeTruthy();

    await waitFor(() => {
      expect(editorProps().sections).toBeDefined();
    });

    expect(editorProps().sections).toEqual({
      finance: {
        capabilities: { read: true, comment: true, write: true, review: true },
        canUnlock: true,
        instructions: 'Budget, assumptions, and financial risks.',
        key: 'finance',
        label: 'Finance',
        requiredMet: 0,
        requiredTotal: 1,
      },
    });
    expect(editorProps().blocks).toEqual({
      'block-parties': {
        blockId: 'block-parties',
        instructions: 'Name both parties.',
        label: 'Parties',
        locked: false,
      },
    });
    expect(editorProps().readOnly).toBe(false);
    expect(getRequirementsMock).toHaveBeenCalledTimes(1);
    expect(getRequirementsMock).toHaveBeenCalledWith(DOCUMENT_ID);
  });

  it.each([
    ['viewer', true],
    ['commenter', true],
    ['editor', false],
    ['owner', false],
  ])('treats the %s role as readOnly %s', async (role, readOnly) => {
    getDocumentAccessMock.mockResolvedValue({ role: role as DocumentRole });

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    expect(editorProps().readOnly).toBe(readOnly);
  });

  it('falls back to read-only and still opens the editor when the access call fails', async () => {
    getDocumentAccessMock.mockRejectedValue(
      new ApiError(403, { error: 'no access record' }),
    );

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    expect(editorProps().readOnly).toBe(true);
  });

  it('keeps the editor available and reports a requirements failure inside the panel', async () => {
    const failure = new ApiError(403, { error: 'requirements denied' });
    getRequirementsMock.mockRejectedValue(failure);

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    const panel = screen.getByRole('complementary', {
      name: 'Document requirements',
    });
    const alert = await within(panel).findByRole('alert');
    expect(alert.textContent).toContain(describeRequirementsError(failure));
  });

  it('gives the editor an asset adapter scoped to the document', async () => {
    const uploaded: AssetSummary = {
      id: 'a1',
      documentId: DOCUMENT_ID,
      mimeType: 'image/png',
      byteSize: 6,
      width: 1,
      height: 1,
      sha256: 'c'.repeat(64),
    };
    uploadDocumentAssetMock.mockResolvedValue(uploaded);
    fetchDocumentAssetMock.mockResolvedValue(new Blob(['pixels']));

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    const assets = editorProps().assets;
    if (!assets) {
      throw new Error('the editor did not receive an assets adapter');
    }
    expect(assets.maxBytes).toBe(10 * 1024 * 1024);

    const file = new File(['pixels'], 'photo.png', { type: 'image/png' });
    await expect(assets.upload(file)).resolves.toEqual(uploaded);
    expect(uploadDocumentAssetMock).toHaveBeenCalledWith(DOCUMENT_ID, file);

    const controller = new AbortController();
    await expect(
      assets.fetch('a1', 'thumb', controller.signal),
    ).resolves.toBeInstanceOf(Blob);
    expect(fetchDocumentAssetMock).toHaveBeenCalledWith(
      DOCUMENT_ID,
      'a1',
      'thumb',
      controller.signal,
    );
  });

  it('omits sections and blocks for a flat document', async () => {
    getRequirementsMock.mockResolvedValue(projection());

    renderDocumentPage();

    await screen.findByTestId('collaborative-editor');
    const panel = screen.getByRole('complementary', {
      name: 'Document requirements',
    });
    // The empty-template copy proves the projection arrived before the
    // editor props are inspected.
    await within(panel).findByText('No template requirements');

    expect(editorProps().sections).toBeUndefined();
    expect(editorProps().blocks).toBeUndefined();
    expect(screen.getByText(/This is a blank document/)).toBeTruthy();
    expect(
      screen.getByRole('link', { name: 'Create one from a template' })
        .getAttribute('href'),
    ).toBe('/');
  });
});
