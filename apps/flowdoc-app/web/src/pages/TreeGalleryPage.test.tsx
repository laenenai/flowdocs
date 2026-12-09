// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TreeGalleryPage } from './TreeGalleryPage';
import {
  createTree,
  listTreeTemplates,
  listTrees,
  type TreeSummary,
  type TreeTemplate,
} from '../api/trees';

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

vi.mock('../api/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/trees')>();
  return {
    ...actual,
    listTreeTemplates: vi.fn(),
    listTrees: vi.fn(),
    createTree: vi.fn(),
  };
});

const listTreeTemplatesMock = vi.mocked(listTreeTemplates);
const listTreesMock = vi.mocked(listTrees);
const createTreeMock = vi.mocked(createTree);

const blankTree: TreeTemplate = {
  id: 'flowdoc/blank-tree',
  version: '1.0.0',
  scope: 'deployment',
  label: { en: 'Blank tree' },
  requiredCount: 0,
  optionalCount: 0,
  kind: 'tree',
};

const structuredTree: TreeTemplate = {
  id: 'flowdoc/default-tree',
  version: '1.0.0',
  scope: 'deployment',
  label: { en: 'Default tree' },
  requiredCount: 1,
  optionalCount: 1,
  kind: 'tree',
};

const existing: TreeSummary = {
  id: '2db7472e-f902-41de-b547-ea52df68cb7d',
  bucket: 'demo-bucket',
  key: 'trees/launch',
  title: 'Launch plan',
  updatedAt: '2026-12-09T10:00:00Z',
};

function createdSummary(title: string): TreeSummary {
  return {
    id: '9f0d5f2e-1a2b-4c3d-8e4f-5a6b7c8d9e0f',
    bucket: 'demo-bucket',
    key: 'trees/created',
    title,
    updatedAt: '2026-12-09T11:00:00Z',
  };
}

function renderGallery() {
  return render(
    <MemoryRouter>
      <TreeGalleryPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  navigateMock.mockReset();
  listTreeTemplatesMock.mockReset();
  listTreesMock.mockReset();
  createTreeMock.mockReset();
  listTreeTemplatesMock.mockResolvedValue([blankTree, structuredTree]);
  listTreesMock.mockResolvedValue([existing]);
  createTreeMock.mockImplementation(async (input) => createdSummary(input.title));
});

afterEach(cleanup);

describe('TreeGalleryPage', () => {
  it('lists FlowDoc Templates and existing FlowDocs', async () => {
    renderGallery();

    expect(screen.getByRole('heading', { name: 'FlowDocs' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'FlowDoc Templates' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Your FlowDocs' })).toBeTruthy();
    expect(await screen.findByRole('option', { name: /Default tree/ })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Launch plan/ })).toBeTruthy();
    expect(screen.getByText(/1 required/)).toBeTruthy();
  });

  it('creates a blank FlowDoc from "New FlowDoc" and navigates to it', async () => {
    renderGallery();

    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: '  Untitled plan  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New FlowDoc' }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalled());
    expect(createTreeMock).toHaveBeenCalledWith({ title: 'Untitled plan' });
    expect(navigateMock).toHaveBeenCalledWith(`/doc/${createdSummary('Untitled plan').id}`);
  });

  it('creates a FlowDoc from the selected structured template pin', async () => {
    renderGallery();

    await screen.findByRole('option', { name: /Default tree/ });
    fireEvent.change(screen.getByLabelText('Title'), {
      target: { value: 'Structured plan' },
    });
    fireEvent.change(screen.getByLabelText('FlowDoc Template'), {
      target: { value: 'flowdoc/default-tree@1.0.0' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create from FlowDoc Template' }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalled());
    expect(createTreeMock).toHaveBeenCalledWith({
      title: 'Structured plan',
      templateId: 'flowdoc/default-tree',
      templateVersion: '1.0.0',
    });
  });

  it('requires a title before creating', async () => {
    renderGallery();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'New FlowDoc' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(createTreeMock).not.toHaveBeenCalled();
  });

  it('keeps the template authoring page reachable', async () => {
    renderGallery();
    expect(screen.getByRole('link', { name: 'New FlowDoc Template' })).toBeTruthy();
  });
});
