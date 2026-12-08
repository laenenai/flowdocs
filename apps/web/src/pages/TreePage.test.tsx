// @vitest-environment jsdom
import {act, cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter, Route, Routes} from 'react-router-dom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as api from '../api';
import type {ProjectedDocumentTreeSnapshot, ProjectedTreeNode} from '../api';
import {TreePage} from './TreePage';

const treeEvents = vi.hoisted(() => ({onReady: undefined as (() => void) | undefined}));

vi.mock('flowdoc', () => ({
  CollaborativeEditor: ({documentId, readOnly}: {documentId: string; readOnly: boolean}) => (
    <div data-testid="section-editor" data-document-id={documentId} data-read-only={readOnly} />
  ),
  useCollaborationSocket: () => ({}),
}));
vi.mock('../tree-events', async () => {
  const actual = await vi.importActual<typeof import('../tree-events')>('../tree-events');
  return {
    ...actual,
    subscribeTreeEvents: vi.fn((input: {onReady?: () => void}) => {
      treeEvents.onReady = input.onReady;
      return Promise.resolve();
    }),
  };
});
vi.mock('../useLocalUser', () => ({
  useLocalUser: () => ({user: {name: 'Owner', color: '#2563eb'}}),
}));

const CAPS = {read: true, comment: true, edit: true, review: false, manage_tree: true};
function node(id: string, parentId: string | null, position = 0, overrides: Partial<ProjectedTreeNode> = {}): ProjectedTreeNode {
  return {
    id,
    parentId,
    position,
    kind: 'section',
    label: id,
    contentDocumentId: `content-${id}`,
    sectionTypeKey: 'document',
    placementKey: null,
    capabilities: {...CAPS},
    authoring: {
      presence: parentId === null ? 'required' : 'optional',
      removal: parentId === null ? 'forbid' : 'subtree',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
      addChildren: {mode: 'any', sectionTypeKeys: ['document']},
      addOptions: [{sectionTypeKey: 'document', placementKey: null, label: 'Section'}],
      actions: {
        addChild: true,
        rename: true,
        reorder: true,
        reparent: true,
        remove: parentId !== null,
        removeReason: parentId === null ? 'root' : null,
      },
    },
    ...overrides,
  };
}

function snapshot(nodes: ProjectedTreeNode[]): ProjectedDocumentTreeSnapshot {
  return {documentId: 'tree', treeVersion: 4, rootId: nodes[0]?.id ?? null, nodes};
}

let currentSnapshot: ProjectedDocumentTreeSnapshot;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/trees/tree']}>
      <Routes><Route path="/trees/:id" element={<TreePage />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  treeEvents.onReady = undefined;
  vi.spyOn(api, 'getAuthConfig').mockResolvedValue({mode: 'dev'});
  vi.spyOn(api, 'createDevToken').mockImplementation(async (documentId) => ({token: `token-${documentId}`}));
  vi.spyOn(api, 'getProjectedDocumentTree').mockImplementation(async () => currentSnapshot);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TreePage content and authoring integration', () => {
  it('escapes hostile host labels/config on the actual host-content path without mounting an editor', async () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    currentSnapshot = snapshot([node('root', null, 0, {
      label: hostile,
      contentDocumentId: null,
      content: {kind: 'host', hostType: hostile, hostConfig: {comment: hostile, template: hostile}},
    })]);
    const view = renderPage();

    await waitFor(() => expect(view.container.querySelector('.tree-host-content')).not.toBeNull());
    const host = view.container.querySelector('.tree-host-content')!;
    expect(host.innerHTML).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('script')).toBeNull();
    expect(view.container.innerHTML).not.toContain('dangerouslySetInnerHTML');
    expect(screen.queryByTestId('section-editor')).toBeNull();
  });

  it('retains every one of 128 rows and the outer editor across projection refresh', async () => {
    currentSnapshot = snapshot([
      node('root', null),
      ...Array.from({length: 127}, (_, index) => node(`n-${index}`, 'root', index)),
    ]);
    const view = renderPage();
    // 128 rows plus the token-mint effect is heavy under a loaded CI runner;
    // keep the assertion but allow enough time for the first editor mount.
    await screen.findByTestId('section-editor', {}, {timeout: 10_000});
    await waitFor(() => expect(treeEvents.onReady).toBeTypeOf('function'), {timeout: 10_000});
    const beforeRows = Array.from(view.container.querySelectorAll('[data-node-id]'));
    const beforeEditor = view.container.querySelector('.editor-card');
    expect(beforeRows).toHaveLength(128);
    expect(beforeEditor).not.toBeNull();

    currentSnapshot = {
      ...currentSnapshot,
      treeVersion: 5,
      nodes: currentSnapshot.nodes.map((entry) => ({...entry})),
    };
    await act(async () => {
      treeEvents.onReady!();
      await Promise.resolve();
    });
    await screen.findByText('tree v5', {}, {timeout: 10_000});

    const afterRows = Array.from(view.container.querySelectorAll('[data-node-id]'));
    expect(afterRows).toHaveLength(128);
    afterRows.forEach((row, index) => expect(row).toBe(beforeRows[index]));
    expect(view.container.querySelector('.editor-card')).toBe(beforeEditor);
    expect(screen.getByTestId('section-editor').getAttribute('data-document-id')).toBe('content-root');
  });

  it('announces a removal failure only in the active modal', async () => {
    currentSnapshot = snapshot([node('root', null), node('child', 'root')]);
    vi.spyOn(api, 'removeTreeNode').mockRejectedValue(new api.ApiError(503, 'private server detail'));
    renderPage();
    fireEvent.click(await screen.findByRole('button', {name: 'Delete child'}));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByRole('button', {name: 'Remove section'}));

    await waitFor(() => expect(screen.getAllByRole('alert').some((alert) =>
      alert.textContent === 'The outline service is unavailable. Try again later.',
    )).toBe(true));
    const matchingAlerts = screen.getAllByRole('alert').filter((alert) =>
      alert.textContent === 'The outline service is unavailable. Try again later.',
    );
    expect(matchingAlerts).toHaveLength(1);
    expect(dialog.contains(matchingAlerts[0]!)).toBe(true);
  });
});
