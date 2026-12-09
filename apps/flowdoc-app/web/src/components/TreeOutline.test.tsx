// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
    selectedId: null,
    onSelect: vi.fn(),
    onAdd: vi.fn(),
    onRename: vi.fn(),
    onMove: vi.fn(),
    onRemove: vi.fn(),
    ...overrides,
  };
  render(<TreeOutline {...props} />);
  return props;
}

describe('TreeOutline', () => {
  it('renders root-first order regardless of the nodes array order', () => {
    const root = node({
      id: 'root',
      parentId: null,
      position: 0,
      label: 'Tree',
      authoring: authoring(),
    });
    const second = node({ id: 'second', parentId: 'root', position: 1, label: 'Second' });
    const first = node({ id: 'first', parentId: 'root', position: 0, label: 'First' });
    renderOutline({ nodes: [second, root, first] });

    const labels = screen.getAllByRole('listitem').map((item) => item.textContent ?? '');
    expect(labels[0]).toContain('Tree');
    expect(labels[1]).toContain('First');
    expect(labels[2]).toContain('Second');
  });

  it('selects a node', () => {
    const root = node({ id: 'root', parentId: null, position: 0, label: 'Tree', authoring: authoring() });
    const props = renderOutline({ nodes: [root] });

    fireEvent.click(screen.getByRole('button', { name: 'Select Tree' }));
    expect(props.onSelect).toHaveBeenCalledWith('root');
  });

  it('adds a child with the server-declared option and next position', () => {
    const root = node({
      id: 'root',
      parentId: null,
      position: 0,
      label: 'Tree',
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
    });
    const child = node({ id: 'child', parentId: 'root', position: 0, label: 'Intro' });
    const props = renderOutline({ nodes: [root, child] });

    fireEvent.click(screen.getByRole('button', { name: 'Add child to Tree' }));
    expect(props.onAdd).toHaveBeenCalledWith('root', 'section', null, 1);
  });

  it('renames a node through the inline editor', () => {
    const child = node({
      id: 'child',
      parentId: 'root',
      position: 0,
      label: 'Intro',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: true,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: null,
        },
      }),
    });
    const props = renderOutline({ nodes: [child] });

    fireEvent.click(screen.getByRole('button', { name: 'Rename Intro' }));
    fireEvent.change(screen.getByLabelText('New name for Intro'), {
      target: { value: '  Introduction  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save name for Intro' }));

    expect(props.onRename).toHaveBeenCalledWith('child', 'Introduction');
  });

  it('moves a node up using its parent and previous position', () => {
    const child = node({
      id: 'child',
      parentId: 'root',
      position: 1,
      label: 'Intro',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: true,
          reparent: false,
          remove: false,
          removeReason: null,
        },
      }),
    });
    const props = renderOutline({ nodes: [child] });

    fireEvent.click(screen.getByRole('button', { name: 'Move Intro up' }));
    expect(props.onMove).toHaveBeenCalledWith('child', 'root', 0);
  });

  it('reparents a node through the server-allowed parent and position controls', () => {
    const root = node({
      id: 'root',
      parentId: null,
      position: 0,
      label: 'Tree',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: 'root',
        },
      }),
    });
    const intro = node({
      id: 'intro',
      parentId: 'root',
      position: 0,
      label: 'Intro',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: false,
          reparent: true,
          remove: false,
          removeReason: null,
        },
      }),
    });
    const details = node({ id: 'details', parentId: 'root', position: 1, label: 'Details' });
    const props = renderOutline({ nodes: [root, intro, details] });

    fireEvent.change(screen.getByLabelText('New parent for Intro'), {
      target: { value: 'details' },
    });
    fireEvent.change(screen.getByLabelText('New position for Intro'), {
      target: { value: '2' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Move Intro to parent' }));

    expect(props.onMove).toHaveBeenCalledWith('intro', 'details', 2);
  });

  it('does not render reparent controls when the server omits the action', () => {
    const child = node({
      id: 'child',
      parentId: 'root',
      position: 0,
      label: 'Intro',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: null,
        },
      }),
    });
    renderOutline({ nodes: [child] });

    expect(screen.queryByLabelText('New parent for Intro')).toBeNull();
    expect(screen.queryByLabelText('New position for Intro')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Move Intro to parent' })).toBeNull();
  });

  it('removes a node only when the server allows it', () => {
    const removable = node({
      id: 'removable',
      parentId: 'root',
      position: 0,
      label: 'Removable',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: false,
          reparent: false,
          remove: true,
          removeReason: null,
        },
      }),
    });
    const fixed = node({
      id: 'fixed',
      parentId: 'root',
      position: 1,
      label: 'Fixed',
      authoring: authoring({
        actions: {
          addChild: false,
          rename: false,
          reorder: false,
          reparent: false,
          remove: false,
          removeReason: 'required',
        },
      }),
    });
    const props = renderOutline({ nodes: [removable, fixed] });

    fireEvent.click(screen.getByRole('button', { name: 'Remove Removable' }));
    expect(props.onRemove).toHaveBeenCalledWith('removable');
    expect(screen.queryByRole('button', { name: 'Remove Fixed' })).toBeNull();
  });

  it('renders no authoring actions when the server omits the hint', () => {
    const child = node({ id: 'child', parentId: 'root', position: 0, label: 'Read only' });
    renderOutline({ nodes: [child] });

    expect(screen.queryByRole('button', { name: /^Add child/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Rename/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });
});
