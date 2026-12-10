// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TreeOutline, type TreeOutlineProps } from './TreeOutline';
import type { TreeNode, TreeAuthoringHint } from '../api/trees';

afterEach(cleanup);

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
      rename: false,
      reorder: false,
      reparent: false,
      remove: false,
      removeReason: null,
    },
    ...overrides,
  };
}

function node(overrides: Partial<TreeNode> & Pick<TreeNode, 'id' | 'parentId' | 'position' | 'label'>): TreeNode {
  return {
    kind: 'section',
    contentDocumentId: 'content-' + overrides.id,
    sectionTypeKey: 'section',
    ...overrides,
  };
}

function renderOutline(overrides: Partial<TreeOutlineProps> = {}) {
  const props: TreeOutlineProps = {
    nodes: [],
    rootId: 'root',
    activeId: null,
    visibleId: null,
    statusByNode: new Map(),
    onActivate: vi.fn(),
    onAdd: vi.fn(),
    onRename: vi.fn(),
    onMove: vi.fn(),
    onRemove: vi.fn(),
    ...overrides,
  };
  render(<TreeOutline {...props} />);
  return props;
}

function rowRect(element: Element, top = 100, height = 40): void {
  element.getBoundingClientRect = () => ({
    top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top,
    toJSON: () => ({}),
  }) as DOMRect;
}

function fireDrag(
  element: Element,
  type: 'dragstart' | 'dragover' | 'drop' | 'dragend' | 'dragleave',
  clientY = 0,
): void {
  act(() => {
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientY }));
  });
}

describe('TreeOutline', () => {
  it('renders root-first order and collapses/expands a subtree', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const second = node({ id: 'second', parentId: 'root', position: 1, label: 'Second' });
    const first = node({ id: 'first', parentId: 'root', position: 0, label: 'First' });
    renderOutline({ nodes: [second, root, first] });

    const labels = screen.getAllByRole('treeitem').map((item) => item.textContent ?? '');
    expect(labels[0]).toContain('Tree');
    expect(labels[1]).toContain('First');
    expect(labels[2]).toContain('Second');

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Tree' }));
    expect(screen.queryByText('First')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Tree' }));
    expect(screen.getByText('First')).toBeTruthy();
  });

  it('separates the visible row from the active row', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const child = node({ id: 'child', parentId: 'root', position: 0, label: 'Intro' });
    renderOutline({ nodes: [root, child], activeId: 'root', visibleId: 'child' });

    expect(screen.getByRole('button', { name: 'Select Tree' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: 'Select Intro' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('treeitem', { name: /Intro/ }).className).toContain('is-visible');
  });

  it('activates a node from the row or Enter', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const props = renderOutline({ nodes: [root] });
    const row = screen.getByRole('button', { name: 'Select Tree' });
    fireEvent.click(row);
    expect(props.onActivate).toHaveBeenCalledWith('root');
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(props.onActivate).toHaveBeenCalledTimes(2);
  });

  it('shows a status chip only when the projection has one', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const child = node({ id: 'child', parentId: 'root', position: 0, label: 'Intro' });
    renderOutline({
      nodes: [root, child],
      statusByNode: new Map([['root', { state: 'accepted', blockingFailures: 0 }], ['child', { state: 'draft', blockingFailures: 2 }]]),
    });
    expect(screen.getByText('Accepted')).toBeTruthy();
    expect(screen.getByText('Draft · 2 blocking')).toBeTruthy();
  });

  it('puts only server-allowed actions in the row menu', () => {
    const root = node({
      id: 'root', parentId: null, position: 0, label: 'Tree',
      authoring: authoring({
        addOptions: [{ sectionTypeKey: 'section', placementKey: null, label: 'Section' }],
        actions: { addChild: true, rename: true, reorder: false, reparent: false, remove: false, removeReason: 'root' },
      }),
    });
    renderOutline({ nodes: [root] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Tree' }));
    expect(screen.getByRole('button', { name: 'Add child to Tree' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rename Tree' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Remove Tree' })).toBeNull();
  });

  it('adds a child from the menu with the next position', () => {
    const root = node({
      id: 'root', parentId: null, position: 0, label: 'Tree',
      authoring: authoring({
        addOptions: [{ sectionTypeKey: 'section', placementKey: null, label: 'Section' }],
        actions: { addChild: true, rename: false, reorder: false, reparent: false, remove: false, removeReason: 'root' },
      }),
    });
    const child = node({ id: 'child', parentId: 'root', position: 0, label: 'Intro' });
    const props = renderOutline({ nodes: [root, child] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Tree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add child to Tree' }));
    expect(props.onAdd).toHaveBeenCalledWith('root', 'section', null, 1);
  });

  it('renames from the menu', () => {
    const child = node({
      id: 'child', parentId: 'root', position: 0, label: 'Intro',
      authoring: authoring({ actions: { addChild: false, rename: true, reorder: false, reparent: false, remove: false, removeReason: null } }),
    });
    const props = renderOutline({ nodes: [child] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), { target: { value: '  Introduction  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));
    expect(props.onRename).toHaveBeenCalledWith('child', 'Introduction');
  });

  it('moves and reparents from the menu', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const intro = node({
      id: 'intro', parentId: 'root', position: 1, label: 'Intro',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
    });
    const details = node({ id: 'details', parentId: 'root', position: 2, label: 'Details' });
    const props = renderOutline({ nodes: [root, intro, details] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move Intro up' }));
    expect(props.onMove).toHaveBeenCalledWith('intro', 'root', 0);

    fireEvent.click(screen.getByRole('button', { name: 'More actions for Intro' }));
    fireEvent.change(screen.getByLabelText('New parent for Intro'), { target: { value: 'details' } });
    fireEvent.change(screen.getByLabelText('New position for Intro'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move Intro to parent' }));
    expect(props.onMove).toHaveBeenLastCalledWith('intro', 'details', 2);
  });

  it('removes only when allowed', () => {
    const removable = node({
      id: 'removable', parentId: 'root', position: 0, label: 'Removable',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: false, reparent: false, remove: true, removeReason: null } }),
    });
    const fixed = node({
      id: 'fixed', parentId: 'root', position: 1, label: 'Fixed',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: false, reparent: false, remove: false, removeReason: 'required' } }),
    });
    const props = renderOutline({ nodes: [removable, fixed] });
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Removable' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Removable' }));
    expect(props.onRemove).toHaveBeenCalledWith('removable');
    expect(screen.queryByRole('button', { name: 'More actions for Fixed' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'More actions for Fixed' }));
    expect(screen.queryByRole('button', { name: 'Remove Fixed' })).toBeNull();
  });

  it('renders a single section-scoped row without inventing structure', () => {
    const only = node({ id: 'only', parentId: null, position: 0, label: 'Only section' });
    renderOutline({ nodes: [only], rootId: 'only' });
    expect(screen.getAllByRole('treeitem')).toHaveLength(1);
    expect(screen.getByText('Only section')).toBeTruthy();
  });

  it('renders a drag handle only on movable non-root rows', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const movable = node({
      id: 'intro', parentId: 'root', position: 0, label: 'Intro',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
    });
    const fixed = node({ id: 'fixed', parentId: 'root', position: 1, label: 'Fixed' });
    renderOutline({ nodes: [root, movable, fixed] });
    expect(screen.getByRole('button', { name: 'Move Intro' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Move Tree' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move Fixed' })).toBeNull();
  });

  it('uses a private drag MIME type instead of plain text', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const intro = node({
      id: 'intro', parentId: 'root', position: 0, label: 'Intro',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
    });
    renderOutline({ nodes: [root, intro] });
    const handle = screen.getByRole('button', { name: 'Move Intro' });
    const setData = vi.fn();
    act(() => {
      const event = new MouseEvent('dragstart', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', {
        value: { setData, effectAllowed: '', dropEffect: '' },
      });
      handle.dispatchEvent(event);
    });
    expect(setData).toHaveBeenCalledWith('application/x-flowdoc-section', 'intro');
    expect(setData).not.toHaveBeenCalledWith('text/plain', expect.anything());
  });

  it('drops before a sibling using the post-removal position', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
    const intro = node({ id: 'intro', parentId: 'root', position: 1, label: 'Intro', authoring: handleNode });
    const details = node({ id: 'details', parentId: 'root', position: 2, label: 'Details' });
    const props = renderOutline({ nodes: [root, intro, details] });

    const target = screen.getByRole('treeitem', { name: /Details/ });
    rowRect(target, 100, 40);
    fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
    fireDrag(target, 'dragover', 105); // top quarter -> before
    fireDrag(target, 'drop', 105);

    expect(props.onMove).toHaveBeenCalledTimes(1);
    expect(props.onMove).toHaveBeenCalledWith('intro', 'root', 0);
  });

  it('nests a drop in the middle of a row as its last child', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
    const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro', authoring: handleNode });
    const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details' });
    const child = node({ id: 'details-child', parentId: 'details', position: 0, label: 'Nested child' });
    const props = renderOutline({ nodes: [root, intro, details, child] });

    const target = screen.getByRole('treeitem', { name: /Details/ });
    rowRect(target, 100, 40);
    fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
    fireDrag(target, 'dragover', 120); // middle -> nest
    expect(screen.getByRole('status').textContent).toContain('Move Intro into Details');
    expect(target.className).toContain('is-drop-nest');
    fireDrag(target, 'drop', 120);

    expect(props.onMove).toHaveBeenCalledWith('intro', 'details', 1);
  });

  it('does not move a section onto itself or a descendant', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
    const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro', authoring: handleNode });
    const child = node({ id: 'child', parentId: 'intro', position: 0, label: 'Child' });
    const props = renderOutline({ nodes: [root, intro, child] });

    const target = screen.getByRole('treeitem', { name: /Child/ });
    rowRect(target, 100, 40);
    fireDrag(screen.getByRole('button', { name: 'Move Intro' }), 'dragstart');
    fireDrag(target, 'dragover', 120);
    fireDrag(target, 'drop', 120);

    expect(props.onMove).not.toHaveBeenCalled();
    expect(target.className).not.toMatch(/is-drop-/);
  });

  it('leaves the rendered order unchanged on drop', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const handleNode = authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } });
    const intro = node({ id: 'intro', parentId: 'root', position: 0, label: 'Intro' });
    const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details', authoring: handleNode });
    const props = renderOutline({ nodes: [root, intro, details] });

    const target = screen.getByRole('treeitem', { name: /Intro/ });
    rowRect(target, 100, 40);
    fireDrag(screen.getByRole('button', { name: 'Move Details' }), 'dragstart');
    fireDrag(target, 'dragover', 105);
    fireDrag(target, 'drop', 105);

    expect(props.onMove).toHaveBeenCalledWith('details', 'root', 0);
    const labels = screen.getAllByRole('treeitem').map((item) => item.textContent ?? '');
    expect(labels[1]).toContain('Intro');
    expect(labels[2]).toContain('Details');
  });

  it('does not start or complete a drag while busy', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const intro = node({
      id: 'intro', parentId: 'root', position: 0, label: 'Intro',
      authoring: authoring({ actions: { addChild: false, rename: false, reorder: true, reparent: true, remove: false, removeReason: null } }),
    });
    const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details' });
    const props = renderOutline({ nodes: [root, intro, details], busy: true });

    const handle = screen.getByRole('button', { name: 'Move Intro' });
    expect(handle.getAttribute('draggable')).toBe('false');
    const target = screen.getByRole('treeitem', { name: /Details/ });
    rowRect(target, 100, 40);
    fireDrag(handle, 'dragstart');
    fireDrag(target, 'dragover', 105);
    fireDrag(target, 'drop', 105);
    expect(props.onMove).not.toHaveBeenCalled();
  });
});
