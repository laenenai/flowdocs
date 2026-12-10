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
import { ApiError } from '../api/client';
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
  updateSectionTitle,
  type TreeAuthoringHint,
  type TreeNode,
  type TreeSnapshot,
} from '../api/trees';
import {
  getContentVersion,
  listContentHistory,
  listTreeHistory,
  restoreContentVersion,
} from '../api/history';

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
    blocks?: unknown;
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
  token: 'tree-token' as string | null,
  error: null as Error | null,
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
    return {
      token: treeTokenCapture.token,
      error: treeTokenCapture.error,
      refresh: treeTokenCapture.refresh,
    };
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
  onEvent: null as
    | ((event: { type: string; labelOnly?: boolean }) => void)
    | null,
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
    revision?: number;
  }) => (
    <div
      data-testid="section-preview"
      data-content={props.contentDocumentId}
      data-revision={String(props.revision ?? 0)}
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
    updateSectionTitle: vi.fn(),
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
  useTreeEvents: (
    documentId: string,
    onEvent: (event: { type: string; labelOnly?: boolean }) => void,
  ) => {
    eventsCapture.documentId = documentId;
    eventsCapture.onEvent = onEvent;
    return { status: 'open' as const };
  },
}));

type FakeEntry = { target: Element; top: number; intersecting: boolean };

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly rootMargin: string;
  readonly elements = new Set<Element>();
  private active = true;
  private readonly callback: (
    entries: IntersectionObserverEntry[],
    observer: IntersectionObserver,
  ) => void;

  constructor(
    callback: (
      entries: IntersectionObserverEntry[],
      observer: IntersectionObserver,
    ) => void,
    options?: IntersectionObserverInit,
  ) {
    this.callback = callback;
    this.rootMargin = options?.rootMargin ?? '';
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    if (!this.active) return;
    this.elements.add(element);
    if (this.rootMargin === '100% 0px') {
      queueMicrotask(() => {
        this.emit([{ target: element, top: 0, intersecting: true }]);
      });
    }
  }

  unobserve(element: Element): void {
    this.elements.delete(element);
  }

  disconnect(): void {
    // A disconnected observer is dead: it must not keep delivering callbacks
    // (React has already run the effect cleanup for it).
    this.active = false;
    this.elements.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(entries: FakeEntry[]): void {
    if (!this.active) return;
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

function observerFor(rootMargin: string): FakeIntersectionObserver {
  // The hook creates an observer for the empty id set before the tree loads,
  // then replaces it once sections exist. Always drive the live observer.
  const observer = FakeIntersectionObserver.instances
    .filter((entry) => entry.rootMargin === rootMargin)
    .at(-1);
  if (observer === undefined) throw new Error(`missing observer ${rootMargin}`);
  return observer;
}

const getTreeMock = vi.mocked(getTree);
const addTreeNodeMock = vi.mocked(addTreeNode);
const renameTreeNodeMock = vi.mocked(renameTreeNode);
const moveTreeNodeMock = vi.mocked(moveTreeNode);
const removeTreeNodeMock = vi.mocked(removeTreeNode);
const updateSectionTitleMock = vi.mocked(updateSectionTitle);
const getTreeRequirementsMock = vi.mocked(getTreeRequirements);
const listContentHistoryMock = vi.mocked(listContentHistory);
const getContentVersionMock = vi.mocked(getContentVersion);
const restoreContentVersionMock = vi.mocked(restoreContentVersion);
const listTreeHistoryMock = vi.mocked(listTreeHistory);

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
const NODE_C = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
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

function introTitleInput(): HTMLInputElement {
  return within(sectionElement(NODE_A)).getByLabelText(
    'Section title',
  ) as HTMLInputElement;
}

function openIntroTitle(): HTMLInputElement {
  fireEvent.click(
    within(sectionElement(NODE_A)).getByRole('button', {
      name: 'Edit title Intro',
    }),
  );
  return introTitleInput();
}

beforeEach(() => {
  editorCapture.mounts = [];
  editorCapture.unmounts = [];
  editorCapture.props = [];
  appConfigCapture.config = { collabUrl: 'ws://collab.test', bucket: 'demo' };
  appConfigCapture.error = null;
  treeTokenCapture.token = 'tree-token';
  treeTokenCapture.error = null;
  treeTokenCapture.refresh.mockClear();
  getTreeMock.mockReset();
  addTreeNodeMock.mockReset();
  renameTreeNodeMock.mockReset();
  moveTreeNodeMock.mockReset();
  removeTreeNodeMock.mockReset();
  updateSectionTitleMock.mockReset();
  getTreeRequirementsMock.mockReset();
  getTreeMock.mockResolvedValue(snapshot);
  updateSectionTitleMock.mockResolvedValue({
    treeVersion: 8,
    node: snapshot.nodes[1]!,
  });
  getTreeRequirementsMock.mockResolvedValue(emptyRequirements);
  listContentHistoryMock.mockReset();
  getContentVersionMock.mockReset();
  restoreContentVersionMock.mockReset();
  listTreeHistoryMock.mockReset();
  listContentHistoryMock.mockResolvedValue([]);
  listTreeHistoryMock.mockResolvedValue({ versions: [], nextBeforeVersion: null });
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
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(screen.queryByTestId('section-preview')).toBeNull();
  });

  it('mounts a live editor for every editable section near the viewport', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(screen.queryByTestId('section-preview')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('releases a far section to a preview and remounts it when it returns', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    const near = observerFor('100% 0px');
    const details = sectionElement(NODE_B);
    await act(async () => {
      near.emit([{ target: details, top: 900, intersecting: false }]);
    });
    expect(screen.getAllByTestId('section-editor')).toHaveLength(1);
    expect(screen.getByTestId('section-preview').getAttribute('data-content')).toBe(CONTENT_B);

    await act(async () => {
      near.emit([{ target: details, top: 10, intersecting: true }]);
    });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
  });

  it('subscribes only to near previews and bumps only the changed preview', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_B
          ? { ...entry, capabilities: { ...entry.capabilities!, edit: false, comment: false } }
          : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    await waitFor(() => expect(contentEventsCapture.ids).toEqual([CONTENT_B]));
    const preview = () => screen.getByTestId('section-preview');
    expect(preview().getAttribute('data-revision')).toBe('0');

    await act(async () => {
      contentEventsCapture.onChanged?.(CONTENT_B);
    });
    expect(preview().getAttribute('data-revision')).toBe('1');

    // A is live, so it never receives a preview event and never remounts.
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);
  });

  it('resyncs every near preview but a single change bumps only its section', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A || entry.id === NODE_B
          ? { ...entry, capabilities: { ...entry.capabilities!, edit: false, comment: false } }
          : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(contentEventsCapture.ids).toEqual([CONTENT_A, CONTENT_B]));

    const revisions = (): Record<string, string | null> => {
      const result: Record<string, string | null> = {};
      for (const element of screen.getAllByTestId('section-preview')) {
        result[element.getAttribute('data-content') ?? ''] =
          element.getAttribute('data-revision');
      }
      return result;
    };
    expect(revisions()).toEqual({ [CONTENT_A]: '0', [CONTENT_B]: '0' });

    await act(async () => {
      contentEventsCapture.onChanged?.(CONTENT_A);
    });
    expect(revisions()).toEqual({ [CONTENT_A]: '1', [CONTENT_B]: '0' });

    await act(async () => {
      contentEventsCapture.onResync?.();
    });
    expect(revisions()).toEqual({ [CONTENT_A]: '2', [CONTENT_B]: '1' });
  });

  it('does not remount a live section when a preview event arrives', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    const mountsBefore = editorCapture.mounts.filter((id) => id === CONTENT_A).length;
    const propsForA = () =>
      editorCapture.props.filter((props) => props.contentDocumentId === CONTENT_A).at(-1);
    const propsBefore = propsForA();
    expect(propsBefore).toBeDefined();

    // The section is live, so a late preview event for its content document
    // must be ignored: remounting it would destroy the provider and publish
    // another store event, feeding a remount loop.
    await act(async () => {
      contentEventsCapture.onChanged?.(CONTENT_A);
    });

    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(mountsBefore);
    expect(editorCapture.unmounts.filter((id) => id === CONTENT_A)).toHaveLength(0);
    expect(propsForA()).toBe(propsBefore);
  });

  it('drops a far preview from the content-event subscription', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(contentEventsCapture.ids).toEqual([])); // both are live

    // Make B a preview, then move it far away.
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_B
          ? { ...entry, capabilities: { ...entry.capabilities!, edit: false, comment: false } }
          : entry,
      ),
    });
    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.changed' });
    });
    await waitFor(() => expect(contentEventsCapture.ids).toEqual([CONTENT_B]));

    await act(async () => {
      observerFor('100% 0px').emit([
        { target: sectionElement(NODE_B), top: 900, intersecting: false },
      ]);
    });
    await waitFor(() => expect(contentEventsCapture.ids).toEqual([]));
  });

  it('keeps the focused section mounted when it leaves the viewport', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    const near = observerFor('100% 0px');
    await act(async () => {
      near.emit([{ target: sectionElement(NODE_B), top: 900, intersecting: false }]);
    });

    expect(
      within(sectionElement(NODE_B))
        .getByTestId('section-editor')
        .getAttribute('data-content'),
    ).toBe(CONTENT_B);
    expect(
      screen.getByRole('button', { name: 'Select Details' }).getAttribute('aria-current'),
    ).toBe('true');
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
      expect(
        editorCapture.props.find((props) => props.contentDocumentId === CONTENT_A),
      ).toMatchObject({
        mentions: expect.any(Object),
        commands: expect.any(Object),
      }),
    );
  });

  it('gives the section editor the page socket and tree token', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    await waitFor(() =>
      expect(
        editorCapture.props.find((props) => props.contentDocumentId === CONTENT_A),
      ).toMatchObject({
        documentId: TREE_ID,
        collabUrl: 'ws://collab.test',
        collaborationSocket: sharedSocket,
        accessToken: 'tree-token',
      }),
    );
    expect(treeTokenCapture.documentId).toBe(TREE_ID);
    expect(treeTokenCapture.scope).toBe('tree');
  });

  it('passes per-block lock state to a writable live editor', async () => {
    getTreeRequirementsMock.mockResolvedValue({
      ...emptyRequirements,
      sections: [
        sectionRequirement(NODE_A, {
          blocks: [
            {
              blockId: 'block-locked',
              blockKey: 'summary',
              label: { en: 'Summary' },
              blockType: 'paragraph',
              required: true,
              present: true,
              readonly: false,
              locked: true,
              canUnlock: false,
              digest: 'd1',
              checks: [],
            },
            {
              blockId: 'block-open',
              blockKey: 'details',
              label: { en: 'Details' },
              blockType: 'paragraph',
              required: false,
              present: true,
              readonly: false,
              locked: false,
              canUnlock: false,
              digest: 'd2',
              checks: [],
            },
          ],
        }),
      ],
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    const introEditor = () =>
      editorCapture.props.find((props) => props.contentDocumentId === CONTENT_A);
    await waitFor(() => expect(introEditor()).toMatchObject({ readOnly: false }));

    expect(introEditor()).toMatchObject({
      readOnly: false,
      blocks: {
        'block-locked': {
          blockId: 'block-locked',
          label: 'Summary',
          instructions: null,
          locked: true,
        },
        'block-open': {
          blockId: 'block-open',
          label: 'Details',
          instructions: null,
          locked: false,
        },
      },
    });
    expect(within(sectionElement(NODE_A)).getByText('Locked')).toBeTruthy();
  });

  it('shows one page-level config error instead of an endless editor spinner', async () => {
    appConfigCapture.config = null;
    appConfigCapture.error = new Error('offline');
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    const configAlerts = (await screen.findAllByRole('alert')).filter((alert) =>
      alert.textContent?.includes(
        'Could not load the collaboration configuration. offline',
      ),
    );
    expect(configAlerts).toHaveLength(1);
    expect(screen.queryByText('Preparing the section editor…')).toBeNull();
    expect(screen.queryByTestId('section-editor')).toBeNull();
  });

  it('shows one page-level tree token error and retries when no token is retained', async () => {
    treeTokenCapture.token = null;
    treeTokenCapture.error = new Error('expired');
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const tokenAlerts = (await screen.findAllByRole('alert')).filter((alert) =>
      alert.textContent?.includes(
        'Could not authenticate this section editor. expired',
      ),
    );
    expect(tokenAlerts).toHaveLength(1);
    expect(screen.queryByText('Preparing the section editor…')).toBeNull();
    expect(screen.queryByTestId('section-editor')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(treeTokenCapture.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps live editors mounted when a token refresh fails but a token is retained', async () => {
    treeTokenCapture.error = new Error('refresh failed');
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(editorCapture.mounts).toContain(CONTENT_A);

    const tokenAlerts = (await screen.findAllByRole('alert')).filter((alert) =>
      alert.textContent?.includes(
        'Could not authenticate this section editor. refresh failed',
      ),
    );
    expect(tokenAlerts).toHaveLength(1);
  });

  it('keeps a writable section read-only until the requirements projection loads', async () => {
    let resolveRequirements!: (value: TreeRequirements) => void;
    const pending = new Promise<TreeRequirements>((resolve) => {
      resolveRequirements = resolve;
    });
    getTreeRequirementsMock.mockImplementation(() => pending);

    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    const introEditor = () =>
      editorCapture.props
        .filter((props) => props.contentDocumentId === CONTENT_A)
        .at(-1);

    await waitFor(() => expect(introEditor()).toBeDefined());
    expect(introEditor()).toMatchObject({ readOnly: true });

    const mountsBefore = editorCapture.mounts.filter((id) => id === CONTENT_A).length;
    await act(async () => {
      resolveRequirements(emptyRequirements);
    });

    await waitFor(() => expect(introEditor()).toMatchObject({ readOnly: false }));
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(mountsBefore);
  });

  it('keeps a writable section read-only when the requirements projection fails', async () => {
    getTreeRequirementsMock.mockRejectedValue(new Error('requirements offline'));
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    const introEditor = () =>
      editorCapture.props
        .filter((props) => props.contentDocumentId === CONTENT_A)
        .at(-1);

    await waitFor(() => expect(introEditor()).toBeDefined());
    expect(introEditor()).toMatchObject({ readOnly: true });
    // Authoring controls are independent of the editor's edit rights.
    expect(screen.getByRole('button', { name: 'Add section' })).toBeTruthy();
  });

  it('caps the preview content-event subscription at the server limit', async () => {
    const previews = Array.from({ length: 60 }, (_, index) =>
      node({
        id: `section-${index}`,
        parentId: TREE_ID,
        position: index,
        label: `Section ${index}`,
        contentDocumentId: `content-${index}`,
        capabilities: { read: true, comment: false, edit: false, review: true, manage_tree: false },
      }),
    );
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: [snapshot.nodes[0]!, ...previews],
    });

    renderTree();
    await screen.findByRole('button', { name: 'Select Section 0' });
    await waitFor(() => expect(contentEventsCapture.ids).toHaveLength(50));
  });

  it('remounts only the focused section editor after a content restore', async () => {
    const version = {
      id: 3,
      documentId: CONTENT_A,
      actor: { id: 'user-1', name: 'Ada' },
      actors: [],
      summary: 'Restored',
      createdAt: '2026-12-09T00:00:00.000Z',
    };
    listContentHistoryMock.mockResolvedValue([version]);
    getContentVersionMock.mockResolvedValue({
      version: { ...version, markdown: 'Restored body' },
    });
    restoreContentVersionMock.mockResolvedValue(undefined);

    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1),
    );
    expect(editorCapture.mounts.filter((id) => id === CONTENT_B)).toHaveLength(1);

    fireEvent.click(await screen.findByRole('button', { name: /Version 3/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Restore version 3/ }));

    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(2),
    );
    expect(editorCapture.mounts.filter((id) => id === CONTENT_B)).toHaveLength(1);
  });

  it('focus does not unmount other live editors', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));
    expect(sectionElement(NODE_A).className).toContain('is-active');
    expect(screen.getAllByTestId('section-editor')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Select Details' }));
    expect(sectionElement(NODE_B).className).toContain('is-active');
    expect(sectionElement(NODE_A).className).not.toContain('is-active');
    expect(screen.getAllByTestId('section-editor')).toHaveLength(2);
    expect(
      screen.getByRole('button', { name: 'Select Details' }).getAttribute('aria-current'),
    ).toBe('true');
    expect(editorCapture.unmounts).toEqual([]);
  });

  it('scrolls a clicked outline row into view and focuses it', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    fireEvent.click(screen.getByRole('button', { name: 'Select Intro' }));

    expect(scrollCapture.scrollIntoView).toHaveBeenCalled();
    expect(sectionElement(NODE_A).className).toContain('is-active');
    expect(
      screen.getByRole('button', { name: 'Select Intro' }).getAttribute('aria-current'),
    ).toBe('true');
  });

  it('scroll-spy highlights the visible section without switching the editor', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    const intro = sectionElement(NODE_A);
    const details = sectionElement(NODE_B);
    // Focus A without a programmatic scroll, so the spy is not suppressed.
    fireEvent.click(intro);

    const spy = observerFor('-96px 0px -55% 0px');
    await act(async () => {
      spy.emit([
        { target: intro, top: -320, intersecting: false },
        { target: details, top: -4, intersecting: true },
      ]);
    });

    expect(screen.getAllByTestId('section-editor')).toHaveLength(2);
    expect(editorCapture.unmounts).toEqual([]);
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

    await waitFor(() => expect(
      editorCapture.props.find((props) => props.contentDocumentId === CONTENT_B),
    ).toMatchObject({
      readOnly: false,
      canComment: false,
    }));
    expect(
      editorCapture.props.find((props) => props.contentDocumentId === CONTENT_A),
    ).toMatchObject({
      readOnly: true,
      canComment: true,
    });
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
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(1));

    const intro = sectionElement(NODE_A);
    expect(within(intro).queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(within(intro).getByTestId('section-preview')).toBeTruthy();
    fireEvent.click(within(intro).getByTestId('section-preview'));
    expect(within(intro).queryByTestId('section-editor')).toBeNull();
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
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'Select Launch plan' }));

    // The container is not a content section, so focusing it never adds a
    // third editor or a section element for the container row.
    expect(screen.getAllByTestId('section-editor')).toHaveLength(2);
    expect(document.getElementById(`node-${TREE_ID}`)).toBeNull();
    expect(screen.getByText(/scroll to a section/i)).toBeTruthy();
  });

  it('saves an inline title and shows the refreshed label', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));

    const updated: TreeSnapshot = {
      ...snapshot,
      treeVersion: 8,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A ? { ...entry, label: 'Overview' } : entry,
      ),
    };
    updateSectionTitleMock.mockResolvedValueOnce({
      treeVersion: 8,
      node: updated.nodes.find((entry) => entry.id === NODE_A)!,
    });
    getTreeMock.mockResolvedValueOnce(updated);

    const input = openIntroTitle();
    fireEvent.change(input, { target: { value: '  Overview  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(updateSectionTitleMock).toHaveBeenCalledWith(
        CONTENT_A,
        'Overview',
        7,
      ),
    );
    expect(
      await within(sectionElement(NODE_A)).findByRole('heading', {
        level: 2,
        name: 'Overview',
      }),
    ).toBeTruthy();
  });

  it('does not offer an inline title to a viewer without content write', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A
          ? {
              ...entry,
              capabilities: { ...entry.capabilities!, edit: false },
            }
          : entry,
      ),
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    expect(
      within(sectionElement(NODE_A)).queryByRole('button', {
        name: 'Edit title Intro',
      }),
    ).toBeNull();
  });

  it('keeps the bare root title owner-only', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    expect(
      screen.getByRole('heading', { level: 1, name: 'Launch plan' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Edit title Launch plan' }),
    ).toBeNull();
  });

  it('keeps a content-less non-root container title owner-only', async () => {
    getTreeMock.mockResolvedValue({
      ...snapshot,
      nodes: [
        ...snapshot.nodes,
        node({
          id: NODE_C,
          parentId: TREE_ID,
          position: 2,
          label: 'Hosted',
          contentDocumentId: null,
          capabilities: {
            read: true,
            comment: true,
            edit: true,
            review: true,
            manage_tree: true,
          },
        }),
      ],
    });
    renderTree();
    await screen.findByRole('button', { name: 'Select Hosted' });

    expect(
      screen.getByRole('heading', { level: 2, name: 'Hosted' }),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Edit title Hosted' }),
    ).toBeNull();
    expect(
      within(sectionElement(NODE_C)).getByText(
        /content is hosted outside the document editor/i,
      ),
    ).toBeTruthy();
  });

  it('rejects an empty inline title without calling the API', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const input = openIntroTitle();
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(within(sectionElement(NODE_A)).getByRole('alert').textContent).toBe(
      'Title cannot be empty',
    );
    expect(introTitleInput()).toBeTruthy();
    expect(updateSectionTitleMock).not.toHaveBeenCalled();
  });

  it('shows the conflict message and refreshes the tree when a title save is stale', async () => {
    updateSectionTitleMock.mockRejectedValueOnce(
      new ApiError(409, { error: 'version mismatch' }),
    );
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });

    const input = openIntroTitle();
    fireEvent.change(input, { target: { value: 'Overview' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByText(/The tree changed in another tab/)).toBeTruthy();
    await waitFor(() => expect(getTreeMock).toHaveBeenCalledTimes(2));
    expect(introTitleInput()).toBeTruthy();
  });

  it('refreshes a label-only rename without remounting live editors', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    const mountsBefore = editorCapture.mounts.length;

    const updated: TreeSnapshot = {
      ...snapshot,
      treeVersion: 8,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A ? { ...entry, label: 'Overview' } : entry,
      ),
    };
    getTreeMock.mockResolvedValueOnce(updated);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.node.renamed', labelOnly: true });
    });

    expect(
      await within(sectionElement(NODE_A)).findByRole('heading', {
        level: 2,
        name: 'Overview',
      }),
    ).toBeTruthy();
    expect(getTreeMock).toHaveBeenCalledTimes(2);
    expect(editorCapture.mounts).toHaveLength(mountsBefore);
    expect(editorCapture.unmounts).toEqual([]);
  });

  it('remounts live editors on a non-label-only rename event', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.node.renamed' });
    });

    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(2),
    );
  });

  it('remounts live editors on a structural tree event', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.node.moved' });
    });

    await waitFor(() =>
      expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(2),
    );
  });

  it('refreshes a label-only invalidation without remounting live editors', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    const mountsBefore = editorCapture.mounts.length;

    const updated: TreeSnapshot = {
      ...snapshot,
      treeVersion: 8,
      nodes: snapshot.nodes.map((entry) =>
        entry.id === NODE_A ? { ...entry, label: 'Overview' } : entry,
      ),
    };
    getTreeMock.mockResolvedValueOnce(updated);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.invalidated', labelOnly: true });
    });

    expect(
      await within(sectionElement(NODE_A)).findByRole('heading', {
        level: 2,
        name: 'Overview',
      }),
    ).toBeTruthy();
    expect(getTreeMock).toHaveBeenCalledTimes(2);
    expect(editorCapture.mounts).toHaveLength(mountsBefore);
    expect(editorCapture.unmounts).toEqual([]);
  });

  it('remounts live editors on a structural invalidation', async () => {
    renderTree();
    await screen.findByRole('button', { name: 'Select Intro' });
    await waitFor(() => expect(screen.getAllByTestId('section-editor')).toHaveLength(2));
    expect(editorCapture.mounts.filter((id) => id === CONTENT_A)).toHaveLength(1);

    await act(async () => {
      eventsCapture.onEvent?.({ type: 'tree.invalidated' });
    });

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
