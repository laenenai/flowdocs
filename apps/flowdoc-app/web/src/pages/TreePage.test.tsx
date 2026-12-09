// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TreePage } from './TreePage';
import { getTreeRequirements, type TreeRequirements } from '../api/review';
import {
  addTreeNode,
  getTree,
  moveTreeNode,
  removeTreeNode,
  renameTreeNode,
  type TreeAuthoringHint,
  type TreeNode,
  type TreeSnapshot,
} from '../api/trees';

const editorCapture = vi.hoisted(() => ({
  mounts: [] as string[],
  unmounts: [] as string[],
  props: [] as Array<{
    documentId: string;
    contentDocumentId: string;
    readOnly: boolean;
    canComment: boolean;
    mentions?: unknown;
    commands?: unknown;
  }>,
}));

const authCapture = vi.hoisted(() => ({
  user: {
    id: 'dex-demo',
    name: 'Demo User',
    email: ' Demo@Flowdoc.local ',
    color: '#123456',
  },
}));

vi.mock('../auth/AuthProvider', () => ({
  useAuth: () => ({
    loading: false,
    user: authCapture.user,
    login: vi.fn(),
    logout: vi.fn(async () => {}),
  }),
}));

vi.mock('../members/useDocumentMembers', () => ({
  useDocumentMembers: () => ({
    members: [],
    canManage: false,
    isMember: true,
    loading: false,
    error: null,
    refresh: async () => {},
    add: async () => {},
    remove: async () => {},
  }),
}));

vi.mock('../mentions/useMentionCandidates', () => ({
  useMentionCandidates: () => ({
    config: { search: async () => [] },
    notAMember: false,
    error: null,
  }),
}));

vi.mock('../commands/useHostCommands', () => ({
  useHostCommands: () => ({ config: { items: [] }, error: null }),
}));

const eventsCapture = vi.hoisted(() => ({
  documentId: '',
  onEvent: null as ((event: { type: string }) => void) | null,
}));

vi.mock('../components/SectionEditor', () => ({
  SectionEditor: (props: {
    documentId: string;
    contentDocumentId: string;
    readOnly: boolean;
    canComment: boolean;
  }) => {
    editorCapture.props.push(props);
    useEffect(() => {
      editorCapture.mounts.push(props.contentDocumentId);
      return () => {
        editorCapture.unmounts.push(props.contentDocumentId);
      };
    }, [props.contentDocumentId]);
    return <div data-testid="section-editor" data-content={props.contentDocumentId} />;
  },
}));

vi.mock('../api/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/trees')>();
  return {
    ...actual,
    getTree: vi.fn(),
    addTreeNode: vi.fn(),
    renameTreeNode: vi.fn(),
    moveTreeNode: vi.fn(),
    removeTreeNode: vi.fn(),
  };
});

vi.mock('../api/review', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/review')>();
  return {
    ...actual,
    getTreeRequirements: vi.fn(),
  };
});

vi.mock('../api/history', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/history')>();
  return {
    ...actual,
    listContentHistory: vi.fn(async () => []),
    getContentVersion: vi.fn(),
    restoreContentVersion: vi.fn(),
    listTreeHistory: vi.fn(async () => ({ versions: [], nextBeforeVersion: null })),
    getTreeVersion: vi.fn(),
    restoreTreeVersion: vi.fn(),
  };
});

vi.mock('../hooks/useTreeEvents', () => ({
  useTreeEvents: (documentId: string, onEvent: (event: { type: string }) => void) => {
    eventsCapture.documentId = documentId;
    eventsCapture.onEvent = onEvent;
    return { status: 'open' as const };
  },
}));

const getTreeMock = vi.mocked(getTree);
const addTreeNodeMock = vi.mocked(addTreeNode);
const renameTreeNodeMock = vi.mocked(renameTreeNode);
const moveTreeNodeMock = vi.mocked(moveTreeNode);
const removeTreeNodeMock = vi.mocked(removeTreeNode);
const getTreeRequirementsMock = vi.mocked(getTreeRequirements);

const emptyRequirements = {
  documentId: '2db7472e-f902-41de-b547-ea52df68cb7d',
  treeVersion: 7,
  state: 'draft' as const,
  template: null,
  sections: [],
  summary: {
    requiredTotal: 0,
    requiredAccepted: 0,
    blockingFailures: 0,
    submissionMet: false,
    acceptanceMet: false,
  },
  allowedActions: [],
  latestEvent: null,
};

const TREE_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const NODE_A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const NODE_B = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
const CONTENT_A = '11111111-1111-4111-8111-111111111111';
const CONTENT_B = '22222222-2222-4222-8222-222222222222';

function authoring(overrides: Partial<TreeAuthoringHint> = {}): TreeAuthoringHint {
  return {
    presence: 'optional',
    removal: 'subtree',
    addChildren: { mode: 'none', sectionTypeKeys: [] },
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: { reorder: true, reparent: true },
    addOptions: [],
    actions: {
      addChild: false,
      rename: true,
      reorder: true,
      reparent: true,
      remove: true,
      removeReason: null,
    },
    ...overrides,
  };
}

function node(overrides: Partial<TreeNode> & Pick<TreeNode, 'id' | 'parentId' | 'position' | 'label'>): TreeNode {
  return {
    kind: 'section',
    contentDocumentId: `content-${overrides.id}`,
    sectionTypeKey: 'section',
    capabilities: { read: true, comment: true, edit: true, review: true, manage_tree: true },
    authoring: authoring(),
    ...overrides,
  };
}

const snapshot: TreeSnapshot = {
  documentId: TREE_ID,
  treeVersion: 7,
  rootId: TREE_ID,
  nodes: [
    node({
      id: TREE_ID,
      parentId: null,
      position: 0,
      label: 'Tree',
      contentDocumentId: null,
      authoring: authoring({
        addOptions: [{ sectionTypeKey: 'section', placementKey: null, label: 'Section' }],
        actions: {
          addChild: true,
          rename: true,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: 'root',
        },
      }),
    }),
    node({
      id: NODE_A,
      parentId: TREE_ID,
      position: 0,
      label: 'Intro',
      contentDocumentId: CONTENT_A,
      authoring: authoring({
        addOptions: [{ sectionTypeKey: 'section', placementKey: null, label: 'Section' }],
        actions: {
          addChild: true,
          rename: true,
          reorder: true,
          reparent: true,
          remove: true,
          removeReason: null,
        },
      }),
    }),
    node({
      id: NODE_B,
      parentId: TREE_ID,
      position: 1,
      label: 'Details',
      contentDocumentId: CONTENT_B,
      authoring: authoring(),
    }),
  ],
};

function renderTree() {
  return render(
    <MemoryRouter initialEntries={[`/doc/${TREE_ID}`]}>
      <Routes>
        <Route path="/doc/:id" element={<TreePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  editorCapture.mounts = [];
  editorCapture.unmounts = [];
  editorCapture.props = [];
  getTreeMock.mockReset();
  addTreeNodeMock.mockReset();
  renameTreeNodeMock.mockReset();
  moveTreeNodeMock.mockReset();
  removeTreeNodeMock.mockReset();
  getTreeRequirementsMock.mockReset();
  getTreeMock.mockResolvedValue(snapshot);
  getTreeRequirementsMock.mockResolvedValue(emptyRequirements);
  addTreeNodeMock.mockResolvedValue({ treeVersion: 8, node: snapshot.nodes[1]! });
  renameTreeNodeMock.mockResolvedValue({ treeVersion: 8, node: snapshot.nodes[1]! });
  moveTreeNodeMock.mockResolvedValue({ treeVersion: 8 });
  removeTreeNodeMock.mockResolvedValue({ treeVersion: 8, removedNodeIds: [NODE_A] });
});

afterEach(cleanup);

describe('TreePage', () => {
  it('loads the tree and shows the outline', async () => {
    renderTree();
    expect(await screen.findByRole('button', { name: 'Select Intro' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Select Details' })).toBeTruthy();
    expect(getTreeMock).toHaveBeenCalledWith(TREE_ID);
  });

  it('opens and closes the members dialog from the tree header', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Members' }));
    expect(await screen.findByRole('dialog', { name: 'Document members' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Document members' })).toBeNull(),
    );
  });

  it('forwards mention and command configs to the section editor', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() =>
      expect(editorCapture.props.at(-1)).toMatchObject({
        contentDocumentId: CONTENT_A,
        mentions: expect.any(Object),
        commands: expect.any(Object),
      }),
    );
  });

  it('adds a root section at the next root position', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Add section' }));

    await waitFor(() =>
      expect(addTreeNodeMock).toHaveBeenCalledWith(
        TREE_ID,
        {
          parentId: TREE_ID,
          sectionTypeKey: 'section',
          placementKey: null,
          position: 2,
        },
        7,
      ),
    );
    await waitFor(() => expect(getTreeMock).toHaveBeenCalledTimes(2));
  });

  it('sends the selected root option instead of the first one', async () => {
    getTreeMock.mockResolvedValueOnce({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === TREE_ID
          ? {
              ...entry,
              authoring: {
                ...entry.authoring!,
                addOptions: [
                  { sectionTypeKey: 'section', placementKey: null, label: 'Section' },
                  { sectionTypeKey: 'details', placementKey: 'details', label: 'Details' },
                ],
              },
            }
          : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.change(screen.getByLabelText('Root section type'), {
      target: { value: '1' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add section' }));

    await waitFor(() =>
      expect(addTreeNodeMock).toHaveBeenCalledWith(
        TREE_ID,
        {
          parentId: TREE_ID,
          sectionTypeKey: 'details',
          placementKey: 'details',
          position: 2,
        },
        7,
      ),
    );
  });

  it('adds a child under the selected node', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Add child to Intro' }));

    await waitFor(() =>
      expect(addTreeNodeMock).toHaveBeenCalledWith(
        TREE_ID,
        {
          parentId: NODE_A,
          sectionTypeKey: 'section',
          placementKey: null,
          position: 0,
        },
        7,
      ),
    );
  });

  it('renames a node with the current tree version', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Rename Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), {
      target: { value: 'Overview' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));

    await waitFor(() =>
      expect(renameTreeNodeMock).toHaveBeenCalledWith(TREE_ID, NODE_A, 'Overview', 7),
    );
  });

  it('moves a node up', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Move Details up' });

    fireEvent.click(screen.getByRole('button', { name: 'Move Details up' }));

    await waitFor(() =>
      expect(moveTreeNodeMock).toHaveBeenCalledWith(TREE_ID, NODE_B, TREE_ID, 0, 7),
    );
  });

  it('removes a node', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Remove Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Remove Intro' }));

    await waitFor(() =>
      expect(removeTreeNodeMock).toHaveBeenCalledWith(TREE_ID, NODE_A, 7),
    );
  });

  it('passes comment and edit capabilities independently to the editor', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A
          ? { ...entry, capabilities: { ...entry.capabilities!, comment: true, edit: false } }
          : entry.id === NODE_B
            ? { ...entry, capabilities: { ...entry.capabilities!, comment: false, edit: true } }
            : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() => expect(editorCapture.props.at(-1)).toMatchObject({
      contentDocumentId: CONTENT_A,
      readOnly: true,
      canComment: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
    await waitFor(() => expect(editorCapture.props.at(-1)).toMatchObject({
      contentDocumentId: CONTENT_B,
      readOnly: false,
      canComment: false,
    }));
  });

  it('mounts one section editor at a time for the selected content document', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_A),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_B),
    );

    expect(screen.getAllByTestId('section-editor')).toHaveLength(1);
    expect(editorCapture.unmounts).toContain(CONTENT_A);
    expect(editorCapture.mounts).toContain(CONTENT_B);
  });

  it('remounts the section editor when a structural mutation bumps the tree version', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_A),
    );
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);

    getTreeMock.mockResolvedValueOnce({ ...snapshot, treeVersion: 8 });
    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), {
      target: { value: 'Overview' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));

    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(2),
    );
  });

  it('does not mount an editor for the tree container', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Tree' }));

    expect(screen.queryByTestId('section-editor')).toBeNull();
    expect(screen.getByText(/select a section/i)).toBeTruthy();
  });

  it('loads the review projection into the review panel', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    expect(getTreeRequirementsMock).toHaveBeenCalledWith(TREE_ID);
    expect(screen.getByRole('complementary', { name: 'Tree review' })).toBeTruthy();
    expect(screen.getByText(/no reviewable sections/i)).toBeTruthy();
  });

  it('refreshes the outline and requirements when the tree stream emits', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    expect(getTreeMock).toHaveBeenCalledTimes(1);
    expect(getTreeRequirementsMock).toHaveBeenCalledTimes(1);

    expect(eventsCapture.documentId).toBe(TREE_ID);
    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.changed' });
    });

    await waitFor(() => expect(getTreeMock).toHaveBeenCalledTimes(2));
    expect(getTreeRequirementsMock).toHaveBeenCalledTimes(2);
  });

  it('discards an older snapshot and review projection when a newer refresh commits first', async () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    const trees = [deferred<TreeSnapshot>(), deferred<TreeSnapshot>()];
    const reviews = [deferred<TreeRequirements>(), deferred<TreeRequirements>()];
    let treeCalls = 0;
    let reviewCalls = 0;
    getTreeMock.mockImplementation(() => trees[treeCalls++]!.promise);
    getTreeRequirementsMock.mockImplementation(() => reviews[reviewCalls++]!.promise);

    renderTree();
    await waitFor(() => expect(treeCalls).toBe(1));
    expect(reviewCalls).toBe(1);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.changed' });
    });
    await waitFor(() => expect(treeCalls).toBe(2));
    expect(reviewCalls).toBe(2);

    // The newer refresh resolves first, then the older one arrives late.
    await act(async () => {
      trees[1]!.resolve({ ...snapshot, treeVersion: 9 });
      reviews[1]!.resolve({ ...emptyRequirements, treeVersion: 9, state: 'in_review' });
    });
    await waitFor(() => expect(screen.getByText('FlowDoc version 9')).toBeTruthy());
    expect(screen.getByText('in_review')).toBeTruthy();

    await act(async () => {
      trees[0]!.resolve({ ...snapshot, treeVersion: 7 });
      reviews[0]!.resolve({ ...emptyRequirements, treeVersion: 7, state: 'draft' });
    });

    expect(screen.getByText('FlowDoc version 9')).toBeTruthy();
    expect(screen.queryByText('FlowDoc version 7')).toBeNull();
    expect(screen.getByText('in_review')).toBeTruthy();
    expect(screen.queryByText('draft')).toBeNull();
  });

  it('coalesces overlapping stream refreshes', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    expect(getTreeMock).toHaveBeenCalledTimes(1);
    expect(getTreeRequirementsMock).toHaveBeenCalledTimes(1);

    const pending = new Promise<never>(() => undefined);
    getTreeMock.mockImplementationOnce(() => pending);
    getTreeRequirementsMock.mockImplementationOnce(() => pending);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.changed' });
      eventsCapture.onEvent?.({ type: 'tree.changed' });
    });
    await waitFor(() => expect(getTreeMock).toHaveBeenCalledTimes(2));
    expect(getTreeRequirementsMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.changed' });
    });
    expect(getTreeMock).toHaveBeenCalledTimes(2);
    expect(getTreeRequirementsMock).toHaveBeenCalledTimes(2);
  });
});
