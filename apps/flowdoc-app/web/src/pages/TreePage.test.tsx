// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TreePage } from './TreePage';
import {
  getTreeRequirements,
  type TreeRequirements,
  type TreeSectionRequirement,
} from '../api/review';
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
    collabUrl?: string;
    collaborationSocket?: unknown;
    accessToken?: string;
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

const scrollCapture = vi.hoisted(() => ({ scrollIntoView: null as null | ReturnType<typeof vi.fn> }));

const appConfigCapture = vi.hoisted(() => ({
  config: { collabUrl: 'ws://collab.test', bucket: 'demo' } as {
    collabUrl: string;
    bucket: string;
  } | null,
  error: null as Error | null,
}));
const treeTokenCapture = vi.hoisted(() => ({
  documentId: '',
  scope: '',
  token: 'tree-token',
  refresh: vi.fn(async () => 'tree-token'),
}));
const sharedSocket = vi.hoisted(() => ({ id: 'shared-socket' }));

vi.mock('../hooks/useAppConfig', () => ({
  useAppConfig: () => ({
    config: appConfigCapture.config,
    error: appConfigCapture.error,
  }),
}));

vi.mock('../hooks/useCollabToken', () => ({
  useCollabToken: (documentId: string, scope = 'document') => {
    treeTokenCapture.documentId = documentId;
    treeTokenCapture.scope = scope;
    return { token: treeTokenCapture.token, error: null, refresh: treeTokenCapture.refresh };
  },
}));

vi.mock('flowdoc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('flowdoc')>();
  return { ...actual, useCollaborationSocket: () => sharedSocket };
});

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

const contentEventsCapture = vi.hoisted(() => ({
  ids: [] as string[],
  onChanged: null as ((documentId: string) => void) | null,
  onResync: null as (() => void) | null,
}));

vi.mock('../hooks/useContentEvents', () => ({
  useContentEvents: (
    ids: string[],
    onChanged: (documentId: string) => void,
    onResync?: () => void,
  ) => {
    contentEventsCapture.ids = ids;
    contentEventsCapture.onChanged = onChanged;
    contentEventsCapture.onResync = onResync ?? null;
    return { status: 'open' as const };
  },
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

vi.mock('../components/SectionPreview', () => ({
  SectionPreview: (props: {
    contentDocumentId: string;
    active: boolean;
    canActivate: boolean;
    revision?: number;
    onActivate(): void;
  }) => (
    <div
      data-testid="section-preview"
      data-content={props.contentDocumentId}
      data-activatable={props.canActivate ? 'true' : 'false'}
      data-revision={String(props.revision ?? 0)}
      onClick={() => {
        if (props.canActivate) props.onActivate();
      }}
    />
  ),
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

type FakeEntry = { target: Element; top: number; intersecting: boolean };

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly elements = new Set<Element>();
  private readonly callback: (
    entries: IntersectionObserverEntry[],
    observer: IntersectionObserver,
  ) => void;

  constructor(
    callback: (
      entries: IntersectionObserverEntry[],
      observer: IntersectionObserver,
    ) => void,
  ) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.add(element);
  }

  unobserve(element: Element): void {
    this.elements.delete(element);
  }

  disconnect(): void {
    this.elements.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(entries: FakeEntry[]): void {
    this.callback(
      entries.map(
        (entry) =>
          ({
            target: entry.target,
            isIntersecting: entry.intersecting,
            boundingClientRect: { top: entry.top } as DOMRectReadOnly,
          }) as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

const getTreeMock = vi.mocked(getTree);
const addTreeNodeMock = vi.mocked(addTreeNode);
const renameTreeNodeMock = vi.mocked(renameTreeNode);
const moveTreeNodeMock = vi.mocked(moveTreeNode);
const removeTreeNodeMock = vi.mocked(removeTreeNode);
const getTreeRequirementsMock = vi.mocked(getTreeRequirements);

const emptyRequirements: TreeRequirements = {
  documentId: '2db7472e-f902-41de-b547-ea52df68cb7d',
  treeVersion: 7,
  state: 'draft',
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

function sectionRequirement(
  nodeId: string,
  overrides: Partial<TreeSectionRequirement> = {},
): TreeSectionRequirement {
  return {
    nodeId,
    label: { en: 'Section' },
    sectionTypeKey: 'section',
    review: 'required',
    state: 'draft',
    digest: 'digest',
    blocks: [],
    checks: [],
    latestSignoff: null,
    allowedActions: [],
    requiredMet: false,
    blockingChecksPass: true,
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
      label: 'Launch plan',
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

function sectionElement(nodeId: string): HTMLElement {
  const element = document.getElementById(`node-${nodeId}`);
  if (element === null) throw new Error(`missing section ${nodeId}`);
  return element;
}

beforeEach(() => {
  editorCapture.mounts = [];
  editorCapture.unmounts = [];
  editorCapture.props = [];
  appConfigCapture.config = { collabUrl: 'ws://collab.test', bucket: 'demo' };
  appConfigCapture.error = null;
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

  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  scrollCapture.scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView =
    scrollCapture.scrollIntoView as unknown as typeof Element.prototype.scrollIntoView;
  contentEventsCapture.ids = [];
  contentEventsCapture.onChanged = null;
  contentEventsCapture.onResync = null;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TreePage', () => {
  it('loads the FlowDoc and shows the outline', async () => {
    renderTree();
    expect(await screen.findByRole('button', { name: 'Select Intro' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Select Details' })).toBeTruthy();
    expect(getTreeMock).toHaveBeenCalledWith(TREE_ID);
  });

  it('renders every visible section continuously in tree order', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const headings = Array.from(
      document.querySelectorAll('.flowdoc-section-heading'),
    ).map((heading) => heading.textContent);
    expect(headings).toEqual(['Intro', 'Details']);
    expect(screen.getByRole('heading', { level: 1, name: 'Launch plan' })).toBeTruthy();
    expect(screen.getAllByTestId('section-preview')).toHaveLength(2);
    expect(screen.queryByTestId('section-editor')).toBeNull();
  });

  it('refetches only the preview for a changed content document', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    expect(contentEventsCapture.ids.sort()).toEqual([CONTENT_A, CONTENT_B].sort());
    const preview = (id: string) =>
      screen
        .getAllByTestId('section-preview')
        .find((element) => element.getAttribute('data-content') === id)!;

    expect(preview(CONTENT_A).getAttribute('data-revision')).toBe('0');
    expect(preview(CONTENT_B).getAttribute('data-revision')).toBe('0');

    await act(async () => {
      contentEventsCapture.onChanged?.(CONTENT_A);
    });

    expect(preview(CONTENT_A).getAttribute('data-revision')).toBe('1');
    expect(preview(CONTENT_B).getAttribute('data-revision')).toBe('0');
  });

  it('opens and closes the members dialog from the FlowDoc header', async () => {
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

  it('gives the section editor the page socket and tree token', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    await waitFor(() => expect(editorCapture.props.at(-1)).toMatchObject({
      documentId: TREE_ID,
      contentDocumentId: CONTENT_A,
      collabUrl: 'ws://collab.test',
      collaborationSocket: sharedSocket,
      accessToken: 'tree-token',
    }));
    expect(treeTokenCapture.documentId).toBe(TREE_ID);
    expect(treeTokenCapture.scope).toBe('tree');
  });

  it('shows a config error instead of an endless editor spinner', async () => {
    appConfigCapture.config = null;
    appConfigCapture.error = new Error('offline');
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    expect(
      await screen.findByText(
        /Could not load the collaboration configuration\. offline/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText('Preparing the section editor…')).toBeNull();
    expect(screen.queryByTestId('section-editor')).toBeNull();
  });

  it('swaps only the activated section into the editor', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_A),
    );
    expect(screen.getAllByTestId('section-preview')).toHaveLength(1);
    expect(screen.getByTestId('section-preview').getAttribute('data-content')).toBe(CONTENT_B);

    fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_B),
    );
    expect(screen.getAllByTestId('section-preview')).toHaveLength(1);
    expect(screen.getAllByTestId('section-editor')).toHaveLength(1);
    expect(editorCapture.unmounts).toContain(CONTENT_A);
    expect(editorCapture.mounts).toContain(CONTENT_B);
  });

  it('scrolls a clicked outline row into view and activates it', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    expect(scrollCapture.scrollIntoView).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_A),
    );
  });

  it('scroll-spy highlights the visible section without switching the editor', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const intro = sectionElement(NODE_A);
    const details = sectionElement(NODE_B);
    fireEvent.click(within(intro).getByRole('button', { name: 'Edit' }));
    await waitFor(() => expect(screen.getByTestId('section-editor')).toBeTruthy());

    const observer = FakeIntersectionObserver.instances.at(-1)!;
    await act(async () => {
      observer.emit([
        { target: intro, top: -320, intersecting: false },
        { target: details, top: -4, intersecting: true },
      ]);
    });

    expect(screen.getByTestId('section-editor').getAttribute('data-content')).toBe(CONTENT_A);
    expect(screen.getByRole('button', { name: 'Select Intro' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('treeitem', { name: /Details/ }).className).toContain('is-visible');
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

  it('adds a child under a node from its row menu', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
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
    await screen.findByRole('button', { name: 'More actions for Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), {
      target: { value: 'Overview' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));

    await waitFor(() =>
      expect(renameTreeNodeMock).toHaveBeenCalledWith(TREE_ID, NODE_A, 'Overview', 7),
    );
  });

  it('moves a node up from its row menu', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move Details up' }));

    await waitFor(() =>
      expect(moveTreeNodeMock).toHaveBeenCalledWith(TREE_ID, NODE_B, TREE_ID, 0, 7),
    );
  });

  it('removes a node from its row menu', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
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

  it('keeps a section with neither edit nor comment as a static preview', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A
          ? { ...entry, capabilities: { ...entry.capabilities!, comment: false, edit: false } }
          : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const intro = sectionElement(NODE_A);
    expect(within(intro).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(intro).getByTestId('section-preview').getAttribute('data-activatable')).toBe('false');
    fireEvent.click(within(intro).getByTestId('section-preview'));
    expect(screen.queryByTestId('section-editor')).toBeNull();
  });

  it('renders a section-scoped snapshot without inventing structure', async () => {
    getTreeMock.mockResolvedValue({
      scope: 'section',
      documentId: TREE_ID,
      treeVersion: 7,
      rootId: NODE_A,
      nodes: [
        node({
          id: NODE_A,
          parentId: null,
          position: 0,
          label: 'Intro',
          contentDocumentId: CONTENT_A,
          authoring: undefined,
        }),
      ],
    });
    renderTree();

    expect(await screen.findByRole('heading', { level: 2, name: 'Intro' })).toBeTruthy();
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);
    expect(screen.queryByText('Details')).toBeNull();
  });

  it('shows the add-first-section state for an empty FlowDoc', async () => {
    getTreeMock.mockResolvedValue({
      documentId: TREE_ID,
      treeVersion: 7,
      rootId: TREE_ID,
      nodes: [
        node({
          id: TREE_ID,
          parentId: null,
          position: 0,
          label: 'Launch plan',
          contentDocumentId: null,
          authoring: authoring({
            addOptions: [{ sectionTypeKey: 'section', placementKey: null, label: 'Section' }],
            actions: {
              addChild: true,
              rename: false,
              reorder: false,
              reparent: false,
              remove: false,
              removeReason: 'root',
            },
          }),
        }),
      ],
    });
    renderTree();
    await screen.findByRole('button', { name: 'Add the first section' });

    fireEvent.click(screen.getByRole('button', { name: 'Add the first section' }));
    await waitFor(() =>
      expect(addTreeNodeMock).toHaveBeenCalledWith(
        TREE_ID,
        {
          parentId: TREE_ID,
          sectionTypeKey: 'section',
          placementKey: null,
          position: 0,
        },
        7,
      ),
    );
  });

  it('shows status only for sections with review, never a fabricated chip', async () => {
    getTreeRequirementsMock.mockResolvedValue({
      ...emptyRequirements,
      sections: [
        sectionRequirement(NODE_A, { state: 'accepted' }),
        sectionRequirement(NODE_B, { review: 'none' }),
      ],
      summary: {
        ...emptyRequirements.summary,
        requiredTotal: 1,
        requiredAccepted: 1,
      },
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    expect(screen.getAllByText('Accepted').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByTestId('tree-progress').textContent).toContain('1 of 1 accepted');
    expect(within(sectionElement(NODE_B)).queryByText('Draft')).toBeNull();
  });

  it('does not mount an editor for the FlowDoc container row', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Launch plan' }));

    expect(screen.queryByTestId('section-editor')).toBeNull();
    expect(screen.getByText(/select a section/i)).toBeTruthy();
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
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), {
      target: { value: 'Overview' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));

    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(2),
    );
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
