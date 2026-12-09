// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import {
  ApiError,
  createDocument,
  listDocuments,
  type DocumentSummary,
} from '../api/client';
import { DocumentsPage } from './DocumentsPage';

// The gallery is a separate unit with its own tests; here it is a stub that
// exposes its two callbacks as buttons.
vi.mock('../components/TemplateGallery', () => ({
  TemplateGallery: ({
    onClose,
    onCreated,
  }: {
    onClose: () => void;
    onCreated: (document: DocumentSummary) => void;
  }) => (
    <div data-testid="template-gallery">
      <button
        type="button"
        onClick={() =>
          onCreated({
            id: 'template-doc',
            bucket: 'demo-bucket',
            key: 'docs/template-doc',
            address: 'demo-bucket / docs/template-doc',
            title: 'From a template',
            createdAt: '2026-12-08T09:00:00Z',
            updatedAt: '2026-12-08T10:00:00Z',
          })
        }
      >
        Created
      </button>
      <button type="button" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));

// Only the two calls the page makes are swapped out; everything else
// (ApiError, types, the other wrappers) stays real so the mocks can throw
// genuine ApiError instances.
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    listDocuments: vi.fn(),
    createDocument: vi.fn(),
  };
});

const listDocumentsMock = vi.mocked(listDocuments);
const createDocumentMock = vi.mocked(createDocument);

function document(id: string, title: string): DocumentSummary {
  return {
    id,
    bucket: 'demo-bucket',
    key: `docs/${id}`,
    address: `demo-bucket / docs/${id}`,
    title,
    createdAt: '2026-12-08T09:00:00Z',
    updatedAt: '2026-12-08T10:00:00Z',
  };
}

/** The /doc/:id route renders a marker, so tests can see navigation land. */
function DocumentRouteMarker() {
  const { id } = useParams();
  return <div data-testid="document-page">/doc/{id}</div>;
}

function renderDocumentsPage() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/" element={<DocumentsPage />} />
        <Route path="/doc/:id" element={<DocumentRouteMarker />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  listDocumentsMock.mockReset();
  createDocumentMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('DocumentsPage list', () => {
  it('loads the documents on mount and links each one to /doc/{id}', async () => {
    listDocumentsMock.mockResolvedValue([
      document('doc-1', 'Sprint notes'),
      document('doc-2', 'Roadmap'),
    ]);

    renderDocumentsPage();

    const first = await screen.findByRole('link', { name: 'Sprint notes' });
    expect(first.getAttribute('href')).toBe('/doc/doc-1');
    const second = screen.getByRole('link', { name: 'Roadmap' });
    expect(second.getAttribute('href')).toBe('/doc/doc-2');
    expect(listDocumentsMock).toHaveBeenCalledTimes(1);
  });

  it('links to the template authoring page', () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    expect(
      screen.getByRole('link', { name: 'New template' }).getAttribute('href'),
    ).toBe('/templates/new');
  });

  it('shows a loading state before the list arrives', () => {
    listDocumentsMock.mockImplementation(
      () => new Promise<DocumentSummary[]>(() => {}),
    );

    renderDocumentsPage();

    expect(screen.getByText('Loading documents…')).toBeTruthy();
  });

  it('shows an empty state when there are no documents', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    expect(await screen.findByText('No documents yet')).toBeTruthy();
  });

  it('shows a readable error with a retry button when the load fails', async () => {
    listDocumentsMock.mockRejectedValue(new ApiError(0, undefined));

    renderDocumentsPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load documents');
    expect(screen.queryByTestId('document-page')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(listDocumentsMock).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});

describe('DocumentsPage create', () => {
  it('creates a document with the typed title and navigates to it', async () => {
    listDocumentsMock.mockResolvedValue([]);
    createDocumentMock.mockResolvedValue(document('new-id', 'Fresh ideas'));

    renderDocumentsPage();

    fireEvent.change(await screen.findByLabelText('Title'), {
      target: { value: 'Fresh ideas' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New blank document' }));

    await waitFor(() => {
      expect(screen.getByTestId('document-page').textContent).toBe(
        '/doc/new-id',
      );
    });
    expect(createDocumentMock).toHaveBeenCalledWith('Fresh ideas');
  });

  it('disables the submit button while the create request is pending', async () => {
    listDocumentsMock.mockResolvedValue([]);
    let resolveCreate!: (value: DocumentSummary) => void;
    createDocumentMock.mockImplementation(
      () =>
        new Promise<DocumentSummary>((resolve) => {
          resolveCreate = resolve;
        }),
    );

    renderDocumentsPage();

    fireEvent.change(await screen.findByLabelText('Title'), {
      target: { value: 'Q4 planning' },
    });
    const submit = screen.getByRole('button', {
      name: 'New blank document',
    }) as HTMLButtonElement;
    fireEvent.click(submit);

    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toBe('Creating…');

    resolveCreate(document('new-id', 'Q4 planning'));

    await waitFor(() => {
      expect(screen.getByTestId('document-page').textContent).toBe(
        '/doc/new-id',
      );
    });
  });

  it('shows an error and does not navigate when creating fails', async () => {
    listDocumentsMock.mockResolvedValue([document('doc-1', 'Sprint notes')]);
    createDocumentMock.mockRejectedValue(
      new ApiError(500, { error: 'bucket is read-only' }),
    );

    renderDocumentsPage();

    fireEvent.change(await screen.findByLabelText('Title'), {
      target: { value: 'Broken idea' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New blank document' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not create the document');
    expect(alert.textContent).toContain('bucket is read-only');
    expect(screen.queryByTestId('document-page')).toBeNull();
    const submit = screen.getByRole('button', {
      name: 'New blank document',
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
  });

  it('asks for a title instead of calling the API when the input is empty', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    fireEvent.click(screen.getByRole('button', { name: 'New blank document' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Enter a title');
    expect(createDocumentMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('document-page')).toBeNull();
  });
  it('explains that blank documents have no sections and points at templates', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    expect(
      await screen.findByText(/Blank documents have no sections/),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'New from template' }),
    ).toBeTruthy();
  });
});

describe('DocumentsPage template gallery', () => {
  it('is closed on mount and leaves the blank document form in place', async () => {
    listDocumentsMock.mockResolvedValue([]);
    createDocumentMock.mockResolvedValue(document('new-id', 'Fresh ideas'));

    renderDocumentsPage();

    expect(screen.queryByTestId('template-gallery')).toBeNull();

    fireEvent.change(await screen.findByLabelText('Title'), {
      target: { value: 'Fresh ideas' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New blank document' }));

    await waitFor(() => {
      expect(screen.getByTestId('document-page').textContent).toBe(
        '/doc/new-id',
      );
    });
    expect(createDocumentMock).toHaveBeenCalledWith('Fresh ideas');
  });

  it('opens the gallery when "New from template" is clicked', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    fireEvent.click(
      await screen.findByRole('button', { name: 'New from template' }),
    );

    expect(screen.getByTestId('template-gallery')).toBeTruthy();
  });

  it('navigates to the created document when the gallery reports one', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    fireEvent.click(
      await screen.findByRole('button', { name: 'New from template' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Created' }));

    await waitFor(() => {
      expect(screen.getByTestId('document-page').textContent).toBe(
        '/doc/template-doc',
      );
    });
    expect(createDocumentMock).not.toHaveBeenCalled();
  });

  it('hides the gallery when it is closed', async () => {
    listDocumentsMock.mockResolvedValue([]);

    renderDocumentsPage();

    fireEvent.click(
      await screen.findByRole('button', { name: 'New from template' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(screen.queryByTestId('template-gallery')).toBeNull();
  });
});
