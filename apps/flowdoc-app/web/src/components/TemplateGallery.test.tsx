// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  ApiError,
  createDocumentFromTemplate,
  getAppConfig,
  getTemplate,
  listTemplates,
  type DocumentSummary,
} from '../api/client';
import type { TemplateDetail, TemplateSummary } from '../api/types';
import { TemplateGallery } from './TemplateGallery';

// Only the four client calls the gallery makes are swapped out; everything
// else (ApiError, types, the other wrappers) stays real so the mocks can
// throw genuine ApiError instances.
vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return {
    ...actual,
    createDocumentFromTemplate: vi.fn(),
    getAppConfig: vi.fn(),
    getTemplate: vi.fn(),
    listTemplates: vi.fn(),
  };
});

const createDocumentFromTemplateMock = vi.mocked(createDocumentFromTemplate);
const getAppConfigMock = vi.mocked(getAppConfig);
const getTemplateMock = vi.mocked(getTemplate);
const listTemplatesMock = vi.mocked(listTemplates);
const onCloseMock = vi.fn();
const onCreatedMock = vi.fn();

const CONFIG = { collabUrl: 'ws://collab.example/session', bucket: 'demo-bucket' };

const TEMPLATES: TemplateSummary[] = [
  {
    id: 'vendor-policy',
    version: '1.0.0',
    scope: 'deployment',
    label: 'Vendor policy',
    requiredCount: 2,
    optionalCount: 1,
  },
  {
    id: 'mutual-nda',
    version: '2026.1',
    scope: 'bucket',
    label: { en: 'Mutual NDA', ar: 'اتفاقية عدم إفشاء' },
    requiredCount: 1,
    optionalCount: 0,
  },
];

const VENDOR_DETAIL: TemplateDetail = {
  templateId: 'vendor-policy',
  version: '1.0.0',
  scope: 'deployment',
  label: 'Vendor policy',
  manifest: {
    schema: 2,
    id: 'vendor-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Vendor policy',
    instructions: 'Complete every required section before submitting.',
    sections: [
      { key: 'finance', label: 'Finance' },
      { key: 'legal', label: 'Legal' },
    ],
    blocks: [
      {
        key: 'budget',
        type: 'table',
        label: 'Budget',
        required: true,
        instructions: 'Attach the approved budget table.',
        section: 'finance',
      },
      {
        key: 'signatures',
        type: 'paragraph',
        label: 'Signatures',
        required: true,
        instructions: 'Name the signatory for each party.',
        section: 'legal',
      },
      {
        key: 'notes',
        type: 'paragraph',
        label: 'Notes',
        required: false,
      },
    ],
    checks: [],
  },
};

const CREATED: DocumentSummary = {
  id: 'doc-1',
  bucket: 'demo-bucket',
  key: 'docs/doc-1',
  address: 'demo-bucket / docs/doc-1',
  title: 'Q4 vendor policy',
  createdAt: '2026-12-08T10:00:00Z',
  updatedAt: '2026-12-08T10:00:00Z',
};

function renderGallery() {
  return render(
    <TemplateGallery onClose={onCloseMock} onCreated={onCreatedMock} />,
  );
}

/** Opens the Vendor policy card and waits for its preview to be ready. */
async function selectVendorPolicy() {
  const card = await screen.findByRole('button', { name: /Vendor policy/ });
  fireEvent.click(card);
  await screen.findByText('Finance');
}

beforeEach(() => {
  onCloseMock.mockReset().mockReturnValue(undefined);
  onCreatedMock.mockReset().mockReturnValue(undefined);
  getAppConfigMock.mockReset().mockResolvedValue(CONFIG);
  listTemplatesMock.mockReset().mockResolvedValue(TEMPLATES);
  getTemplateMock.mockReset().mockResolvedValue(VENDOR_DETAIL);
  createDocumentFromTemplateMock.mockReset().mockResolvedValue(CREATED);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('TemplateGallery', () => {
  it('renders the dialog and lists each template with its scope and block counts', async () => {
    renderGallery();

    const dialog = await screen.findByRole('dialog', {
      name: 'New from template',
    });
    expect(getAppConfigMock).toHaveBeenCalledTimes(1);
    expect(listTemplatesMock).toHaveBeenCalledWith('demo-bucket');
    // The dialog itself takes focus when it opens.
    expect(document.activeElement).toBe(dialog);

    expect(await screen.findByText('Vendor policy')).toBeTruthy();
    expect(screen.getByText('v1.0.0')).toBeTruthy();
    expect(screen.getByText('Deployment template')).toBeTruthy();
    expect(screen.getByText('2 required · 1 optional')).toBeTruthy();
    expect(screen.getByText('Mutual NDA')).toBeTruthy();
    expect(screen.getByText('v2026.1')).toBeTruthy();
    expect(screen.getByText('Bucket template')).toBeTruthy();
    expect(screen.getByText('1 required · 0 optional')).toBeTruthy();
  });

  it('shows the empty state with the publish hint when there are no templates', async () => {
    listTemplatesMock.mockResolvedValue([]);

    renderGallery();

    expect(await screen.findByText('No templates yet')).toBeTruthy();
    expect(
      screen.getByText(
        'npm run templates:publish -- templates/vendor-policy/1.0.0.yaml --scope deployment',
      ),
    ).toBeTruthy();
  });

  it('shows the mapped load error with a retry that refetches', async () => {
    listTemplatesMock
      .mockRejectedValueOnce(new ApiError(404, undefined))
      .mockResolvedValue(TEMPLATES);

    renderGallery();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Template not found. It may have been unpublished or belong to another bucket.',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Vendor policy')).toBeTruthy();
    expect(listTemplatesMock).toHaveBeenCalledTimes(2);
    expect(getAppConfigMock).toHaveBeenCalledTimes(2);
  });

  it('shows the configuration error and never lists templates when config fails', async () => {
    getAppConfigMock.mockRejectedValue(new ApiError(0, undefined));

    renderGallery();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Could not load the app configuration.',
    );
    expect(listTemplatesMock).not.toHaveBeenCalled();
  });

  it('previews the selected template and exposes the pinned create controls', async () => {
    renderGallery();

    const card = await screen.findByRole('button', { name: /Vendor policy/ });
    fireEvent.click(card);

    expect(getTemplateMock).toHaveBeenCalledWith('vendor-policy', '1.0.0');
    expect(await screen.findByText('Finance')).toBeTruthy();
    expect(screen.getByText('Legal')).toBeTruthy();
    expect(screen.getByText('Sections (2)')).toBeTruthy();
    expect(
      screen.getByText('Complete every required section before submitting.'),
    ).toBeTruthy();
    expect(screen.getByText('Required blocks')).toBeTruthy();
    expect(screen.getByText('Optional blocks')).toBeTruthy();
    expect(screen.getByText('Budget')).toBeTruthy();
    expect(screen.getByText('Attach the approved budget table.')).toBeTruthy();
    expect(screen.getByText('Signatures')).toBeTruthy();
    expect(screen.getByText('Name the signatory for each party.')).toBeTruthy();
    expect(screen.getByText('Notes')).toBeTruthy();

    const title = screen.getByLabelText('Title') as HTMLInputElement;
    expect(title.id).toBe('template-document-title');
    // The title field takes focus once the preview is ready.
    expect(document.activeElement).toBe(title);

    const localeSelect = screen.getByLabelText('Locale') as HTMLSelectElement;
    expect(localeSelect.id).toBe('template-document-locale');
    expect(localeSelect.value).toBe('en');
    expect(
      within(localeSelect).getByRole('option', { name: 'English' }),
    ).toBeTruthy();
    expect(
      within(localeSelect).getByRole('option', { name: 'العربية' }),
    ).toBeTruthy();

    expect(
      screen.getByRole('button', { name: 'Create document' }),
    ).toBeTruthy();
  });

  it('shows the mapped error and a retry when the template detail fails to load', async () => {
    getTemplateMock
      .mockRejectedValueOnce(new ApiError(403, undefined))
      .mockResolvedValue(VENDOR_DETAIL);

    renderGallery();
    fireEvent.click(
      await screen.findByRole('button', { name: /Vendor policy/ }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'You do not have access to this template. Ask a bucket owner for permission.',
    );
    // The create form waits for a preview the reader could actually read.
    expect(screen.queryByLabelText('Title')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByText('Finance')).toBeTruthy();
    expect(screen.getByLabelText('Title')).toBeTruthy();
  });

  it('creates the document from the selected template and reports it', async () => {
    renderGallery();
    await selectVendorPolicy();

    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: '  Q4 vendor policy  ' },
    });
    fireEvent.change(screen.getByLabelText('Locale'), {
      target: { value: 'ar' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create document' }));

    await waitFor(() => expect(onCreatedMock).toHaveBeenCalledTimes(1));
    expect(createDocumentFromTemplateMock).toHaveBeenCalledTimes(1);
    expect(createDocumentFromTemplateMock).toHaveBeenCalledWith({
      bucket: 'demo-bucket',
      title: 'Q4 vendor policy',
      templateId: 'vendor-policy',
      templateVersion: '1.0.0',
      locale: 'ar',
    });
    expect(onCreatedMock).toHaveBeenCalledWith(CREATED);
    expect(onCloseMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the gallery open with the message when create fails', async () => {
    createDocumentFromTemplateMock.mockRejectedValue(
      new Error('The bucket is full.'),
    );

    renderGallery();
    await selectVendorPolicy();

    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: 'Q4 vendor policy' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create document' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The bucket is full.');
    expect(onCreatedMock).not.toHaveBeenCalled();
    expect(onCloseMock).not.toHaveBeenCalled();
    expect(
      screen.getByRole('dialog', { name: 'New from template' }),
    ).toBeTruthy();
    // The draft survives so the reader can retry immediately.
    expect((screen.getByLabelText('Title') as HTMLInputElement).value).toBe(
      'Q4 vendor policy',
    );
    expect(
      screen.getByRole('button', { name: 'Create document' }),
    ).toBeTruthy();
  });

  it('requires a title before creating and does not call create', async () => {
    renderGallery();
    await selectVendorPolicy();

    fireEvent.click(screen.getByRole('button', { name: 'Create document' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Enter a title for the new document.',
    );
    expect(createDocumentFromTemplateMock).not.toHaveBeenCalled();
    expect(onCreatedMock).not.toHaveBeenCalled();
    expect(onCloseMock).not.toHaveBeenCalled();
  });

  it('closes on the Close button and on Escape', async () => {
    renderGallery();
    const dialog = await screen.findByRole('dialog', {
      name: 'New from template',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onCloseMock).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onCloseMock).toHaveBeenCalledTimes(2);
  });

  it('ignores resubmits and Escape while a create is in flight', async () => {
    createDocumentFromTemplateMock.mockImplementation(
      () => new Promise<DocumentSummary>(() => {}),
    );

    renderGallery();
    await selectVendorPolicy();

    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: 'Q4 vendor policy' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create document' }));
    await waitFor(() =>
      expect(createDocumentFromTemplateMock).toHaveBeenCalledTimes(1),
    );

    const submit = screen.getByRole('button', {
      name: 'Creating…',
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    const form = screen.getByRole('form', {
      name: 'Create document from template',
    });
    fireEvent.submit(form);
    expect(createDocumentFromTemplateMock).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(form, { key: 'Escape' });
    expect(onCloseMock).not.toHaveBeenCalled();
    expect(onCreatedMock).not.toHaveBeenCalled();
  });
});
