// @vitest-environment jsdom
// Tests use only existing React DOM and testing-library packages.
import {act, cleanup, fireEvent, render, renderHook, screen} from '@testing-library/react';
import {useState} from 'react';
import {renderToString} from 'react-dom/server';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as api from '../api';
import type {ProjectedTreeNode, ProjectedDocumentTreeSnapshot, MigrationGrantPreview} from '../api';
import {useTreeAuthoring} from './useTreeAuthoring';
import {TreeOutline} from './TreeOutline';
import {RemoveNodeDialog} from './RemoveNodeDialog';
import {GrantReviewDialog} from './GrantReviewDialog';

const CAPS = {read: true, comment: true, edit: true, review: false, manage_tree: true};
function authoring(overrides: Partial<NonNullable<ProjectedTreeNode['authoring']>> = {}): NonNullable<ProjectedTreeNode['authoring']> {
  return {
    presence: 'optional', removal: 'subtree', minChildren: 0, maxChildren: null,
    renamable: true, movable: {reorder: true, reparent: true},
    addChildren: {mode: 'any', sectionTypeKeys: ['document']},
    addOptions: [{sectionTypeKey: 'document', placementKey: null, label: 'Section'}],
    actions: {addChild: true, rename: true, reorder: true, reparent: true, remove: true, removeReason: null},
    ...overrides,
  };
}
function node(id: string, parentId: string | null | undefined, position = 0, overrides: Partial<ProjectedTreeNode> = {}): ProjectedTreeNode {
  return {
    id, parentId, position, kind: 'section', label: id,
    contentDocumentId: `content-${id}`, sectionTypeKey: 'document', placementKey: null,
    capabilities: {...CAPS}, authoring: authoring(), ...overrides,
  };
}
function ownerSnapshot(nodes: ProjectedTreeNode[]): ProjectedDocumentTreeSnapshot {
  return {documentId: 'tree', treeVersion: 4, rootId: 'root', nodes};
}
function defaultNodes(): ProjectedTreeNode[] {
  return [
    node('root', null, 0, {label: 'Root', authoring: authoring({presence: 'required', removal: 'forbid', actions: {addChild: true, rename: true, reorder: false, reparent: false, remove: false, removeReason: 'root'}})}),
    node('child', 'root', 0, {label: 'Child'}),
    node('second', 'root', 1, {label: 'Second'}),
  ];
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TreeOutline SSR and accessible controls', () => {
  it('renders server actions with accessible names and disabled/reason states', () => {
    const nodes = defaultNodes();
    nodes[1] = node('child', 'root', 0, {label: 'Locked', authoring: authoring({renamable: false, actions: {addChild: false, rename: false, reorder: false, reparent: false, remove: false, removeReason: 'policy-forbidden'}})});
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(nodes)} selectedNodeId="root" />);
    expect(html).toContain('aria-label="Outline"');
    expect(html).toContain('aria-current="true"');
    expect(html).not.toContain('aria-selected=');
    expect(html).toContain('Add child to Root');
    expect(html).toContain('Rename Root');
    expect(html).toContain('Move Second');
    expect(html).toContain('Removal is forbidden by this template');
    expect(html).not.toContain('Delete Root');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
  });

  it('renders only bound read-only rows for a scoped non-owner', () => {
    const scoped: ProjectedDocumentTreeSnapshot = {
      scope: 'section', target: {treeId: 'tree', nodeId: 'bound', documentId: 'internal-doc'}, rootId: null,
      nodes: [node('bound', undefined, undefined, {label: 'Bound', contentDocumentId: 'internal-doc', authoring: undefined, capabilities: {...CAPS, edit: true, manage_tree: false}})],
    };
    const html = renderToString(<TreeOutline snapshot={scoped} selectedNodeId="bound" />);
    expect(html).toContain('Bound');
    expect(html).not.toContain('Add child');
    expect(html).not.toContain('Rename Bound');
    expect(html).not.toContain('Move Bound');
    expect(html).not.toContain('Delete Bound');
    expect(html).not.toContain('parentId');
  });

  it('escapes malicious labels/templates/config/comments and mounts no host renderer', () => {
    const hostile = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const nodes = [node('root', null, 0, {
      label: hostile,
      contentDocumentId: null,
      content: {kind: 'host', hostType: hostile, hostConfig: {comment: hostile, template: hostile}},
    })];
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(nodes)} selectedNodeId="root" />);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('dangerouslySetInnerHTML');
  });

  it('renders migration/offline/stale/payload-limit states as live bounded text', () => {
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} notice="Tree migration is required; retry after 30 seconds. The payload is too large. Refresh after a stale write. You are offline." />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('30 seconds');
    expect(html).toContain('too large');
    expect(html).toContain('stale');
    expect(html).toContain('offline');
    expect(html.match(/Tree migration is required/g)).toHaveLength(1);
    expect(html).toContain('3 visible nodes');
  });

  it('announces informational notices once through polite status', () => {
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} notice="Outline synchronized." noticeTone="info" />);
    expect(html).toContain('Outline synchronized.');
    expect(html.match(/Outline synchronized\./g)).toHaveLength(1);
    expect(html).not.toContain('role="alert"');
  });

  it('does not offer sibling creation from options when the parent denies addChild', () => {
    const nodes = defaultNodes();
    nodes[0] = node('root', null, 0, {
      label: 'Root',
      authoring: authoring({
        actions: {addChild: false, rename: true, reorder: false, reparent: false, remove: false, removeReason: 'root'},
      }),
    });
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(nodes)} selectedNodeId="child" />);
    expect(html).not.toContain('Add sibling to Child');
    expect(nodes[0]?.authoring?.addOptions).toHaveLength(1);
  });

  it('keeps native drag grips out of button semantics and tab order', () => {
    const html = renderToString(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} selectedNodeId="child" />);
    expect(html).not.toContain('role="button" tabindex="0" class="tree-outline-drag"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="tree-outline-drag"');
  });
});

describe('TreeOutline interactions', () => {
  it('commits one inline rename on Enter and cancels on Escape with focus restoration', () => {
    const onRename = vi.fn();
    render(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} selectedNodeId="child" onRename={onRename} />);
    fireEvent.click(screen.getByRole('button', {name: 'Rename Child'}));
    const input = screen.getByRole('textbox', {name: 'New label for Child'});
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, {target: {value: 'Renamed'}});
    fireEvent.keyDown(input, {key: 'Enter'});
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('child', 'Renamed');

    fireEvent.click(screen.getByRole('button', {name: 'Rename Child'}));
    const cancelled = screen.getByRole('textbox', {name: 'New label for Child'});
    fireEvent.change(cancelled, {target: {value: 'Discard me'}});
    fireEvent.keyDown(cancelled, {key: 'Escape'});
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox', {name: 'New label for Child'})).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Rename Child'}));
  });

  it('adds child and siblings using only returned parent/type/placement/position fields', () => {
    const onAdd = vi.fn();
    render(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} selectedNodeId="child" onAdd={onAdd} />);
    fireEvent.change(screen.getByRole('combobox', {name: 'Add child to Child'}), {target: {value: '0'}});
    expect(onAdd).toHaveBeenLastCalledWith({parentId: 'child', sectionTypeKey: 'document', placementKey: null, position: 0});
    fireEvent.change(screen.getByRole('combobox', {name: 'Add sibling to Child'}), {target: {value: 'after:0'}});
    expect(onAdd).toHaveBeenLastCalledWith({parentId: 'root', sectionTypeKey: 'document', placementKey: null, position: 1});
    expect(onAdd.mock.calls.every(([input]) => !('role' in input) && !('content' in input) && !('authoring' in input))).toBe(true);
  });

  it('offers menu move operations using the same command as drag', () => {
    const onMove = vi.fn();
    render(<TreeOutline snapshot={ownerSnapshot(defaultNodes())} selectedNodeId="child" onMove={onMove} />);
    fireEvent.change(screen.getByRole('combobox', {name: 'Move Child'}), {target: {value: 'down'}});
    expect(onMove).toHaveBeenCalledWith({nodeId: 'child', parentId: 'root', position: 1});
  });

  it('keeps 128 row DOM nodes keyed across refresh and preserves selection/scroll', () => {
    const many = [node('root', null), ...Array.from({length: 127}, (_, index) => node(`n-${index}`, 'root', index))];
    const view = render(<div data-testid="viewport"><TreeOutline snapshot={ownerSnapshot(many)} selectedNodeId="n-100" /></div>);
    const before = Array.from(view.container.querySelectorAll('[data-node-id]'));
    const viewport = view.getByTestId('viewport');
    viewport.scrollTop = 456;
    view.rerender(<div data-testid="viewport"><TreeOutline snapshot={ownerSnapshot(many.map((entry) => ({...entry})))} selectedNodeId="n-100" /></div>);
    const after = Array.from(view.container.querySelectorAll('[data-node-id]'));
    expect(after).toHaveLength(128);
    after.forEach((row, index) => expect(row).toBe(before[index]));
    expect(viewport.scrollTop).toBe(456);
  });
});

describe('confirmation and migration review dialogs', () => {
  it('cycles trapped focus and restores the opener on cancel', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>Open removal dialog</button>
        {open ? <RemoveNodeDialog snapshot={ownerSnapshot(defaultNodes())} nodeId="child" onCancel={() => setOpen(false)} onConfirm={() => {}} /> : null}
      </>;
    }
    render(<Harness />);
    const opener = screen.getByRole('button', {name: 'Open removal dialog'});
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog');
    const cancel = screen.getByRole('button', {name: 'Cancel'});
    const remove = screen.getByRole('button', {name: 'Remove section'});
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(dialog, {key: 'Tab'});
    expect(document.activeElement).toBe(cancel);
    fireEvent.keyDown(dialog, {key: 'Tab', shiftKey: true});
    expect(document.activeElement).toBe(remove);
    fireEvent.click(cancel);
    expect(document.activeElement).toBe(opener);
  });

  it('disables an open removal when refreshed server actions revoke permission', () => {
    const onConfirm = vi.fn();
    const view = render(<RemoveNodeDialog snapshot={ownerSnapshot(defaultNodes())} nodeId="child" onCancel={() => {}} onConfirm={onConfirm} />);
    const revoked = defaultNodes();
    revoked[1] = node('child', 'root', 0, {
      label: 'Child',
      authoring: authoring({actions: {addChild: true, rename: true, reorder: true, reparent: true, remove: false, removeReason: 'policy-forbidden'}}),
    });
    view.rerender(<RemoveNodeDialog snapshot={ownerSnapshot(revoked)} nodeId="child" onCancel={() => {}} onConfirm={onConfirm} />);

    const confirm = screen.getByRole('button', {name: 'Remove section'}) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(screen.getByText(/Removal is forbidden by this template/)).not.toBeNull();
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('moves focus to the next surviving row after removal instead of a detached opener', () => {
    function Harness() {
      const [nodes, setNodes] = useState(defaultNodes());
      const [open, setOpen] = useState(false);
      return <>
        <TreeOutline snapshot={ownerSnapshot(nodes)} selectedNodeId="child" onRemove={() => setOpen(true)} />
        {open ? <RemoveNodeDialog
          snapshot={ownerSnapshot(nodes)}
          nodeId="child"
          onCancel={() => setOpen(false)}
          onConfirm={() => {
            setNodes((current) => current.filter((entry) => entry.id !== 'child'));
            setOpen(false);
          }}
        /> : null}
      </>;
    }
    render(<Harness />);
    const opener = screen.getByRole('button', {name: 'Delete Child'});
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(screen.getByRole('button', {name: 'Remove section'}));

    expect(screen.queryByRole('button', {name: 'Child'})).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Second'}));
  });

  it('explains subtree counts and finite retention and traps the initial focus', () => {
    const onConfirm = vi.fn();
    render(<RemoveNodeDialog snapshot={ownerSnapshot(defaultNodes())} nodeId="child" onCancel={() => {}} onConfirm={onConfirm} />);
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Remove section'}));
    expect(screen.getByText(/90 days/)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'Remove section'}));
    expect(onConfirm).toHaveBeenCalledWith('child');
  });

  it('explains promotion counts without offering a removal-mode override', () => {
    const nodes = defaultNodes();
    nodes[1] = node('child', 'root', 0, {authoring: authoring({removal: 'promote'})});
    nodes.push(node('grandchild', 'child', 0));
    render(<RemoveNodeDialog snapshot={ownerSnapshot(nodes)} nodeId="child" onCancel={() => {}} onConfirm={() => {}} />);
    expect(screen.getByText(/1 direct child/)).not.toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('requires affirmative review and sends exact target/diff only', async () => {
    const preview: MigrationGrantPreview = {
      target: {id: 'flowdoc/default-tree', version: '1.0.0', manifestHash: 'hash'},
      diffHash: 'diff-hash',
      diff: {nodes: [{nodeId: 'child', principal: 'role:editor', old: ['read'], next: ['read', 'edit'], oldVisible: true, nextVisible: true, gained: ['edit'], lost: []}]},
    };
    const onApprove = vi.fn();
    render(<GrantReviewDialog preview={preview} onCancel={() => {}} onApprove={onApprove} />);
    expect(screen.getByText(/private to authorized reviewers/i)).not.toBeNull();
    expect(screen.getByRole('list', {name: 'Capability gains and losses'}).textContent).toMatch(/gains edit/i);
    const approve = screen.getByRole('button', {name: 'Approve migration grants'});
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', {name: /I reviewed this exact target and every gain and loss/}));
    expect((approve as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(approve);
    expect(onApprove).toHaveBeenCalledWith({
      target: {id: preview.target.id, version: preview.target.version},
      diffHash: 'diff-hash',
      approve: true,
    });
  });

  it('focuses an enabled control inside a reviewed grant dialog and wraps Tab both ways', () => {
    const preview: MigrationGrantPreview = {
      target: {id: 'flowdoc/default-tree', version: '1.0.0', manifestHash: 'hash'},
      diffHash: 'diff-hash',
      diff: {nodes: []},
    };
    render(<GrantReviewDialog preview={preview} onCancel={() => {}} onApprove={() => {}} />);
    const dialog = screen.getByRole('dialog');
    const cancel = screen.getByRole('button', {name: 'Cancel'});
    const reviewed = screen.getByRole('checkbox', {name: /I reviewed this exact target/});
    expect(document.activeElement).toBe(cancel);
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, {key: 'Tab'});
    expect(document.activeElement).toBe(reviewed);
    fireEvent.keyDown(dialog, {key: 'Tab', shiftKey: true});
    expect(document.activeElement).toBe(cancel);
  });

  it('surfaces stale migration drift instead of approving an old diff', () => {
    const preview: MigrationGrantPreview = {target: {id: 'tree', version: '1.0.0', manifestHash: 'hash'}, diffHash: 'old', diff: {nodes: []}};
    render(<GrantReviewDialog preview={preview} error="The reviewed migration diff changed. Refresh and review again." onCancel={() => {}} onApprove={() => {}} />);
    expect(screen.getByRole('alert').textContent).toMatch(/review again/);
    expect((screen.getByRole('button', {name: 'Approve migration grants'}) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('useTreeAuthoring generation and preflight', () => {
  it('discards a late create result after an authorization generation change', async () => {
    let resolveAdd!: (value: api.AddTreeNodeResult) => void;
    vi.spyOn(api, 'addTreeNode').mockReturnValue(new Promise((resolve) => { resolveAdd = resolve; }));
    const refresh = vi.fn().mockResolvedValue(undefined);
    const initial = ownerSnapshot(defaultNodes());
    const view = renderHook(
      ({snapshot}) => useTreeAuthoring({treeId: 'tree', snapshot, generation: 0, refresh}),
      {initialProps: {snapshot: initial}},
    );
    let pending!: Promise<api.AddTreeNodeResult | null>;
    await act(async () => {
      pending = view.result.current.add({parentId: 'root', sectionTypeKey: 'document', placementKey: null, position: 2});
      await Promise.resolve();
    });
    view.rerender({snapshot: {...initial, treeVersion: 5}});
    await act(async () => {
      resolveAdd({treeVersion: 5, node: defaultNodes()[1]!, nodes: [defaultNodes()[1]!]});
      expect(await pending).toBeNull();
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(view.result.current.busy).toBe(false);
  });

  it('discards a create result when the generation changes while refresh is pending', async () => {
    let resolveRefresh!: () => void;
    vi.spyOn(api, 'addTreeNode').mockResolvedValue({
      treeVersion: 5,
      node: defaultNodes()[1]!,
      nodes: [defaultNodes()[1]!],
    });
    const refresh = vi.fn(() => new Promise<void>((resolve) => { resolveRefresh = resolve; }));
    const initial = ownerSnapshot(defaultNodes());
    const view = renderHook(
      ({generation}) => useTreeAuthoring({treeId: 'tree', snapshot: initial, generation, refresh}),
      {initialProps: {generation: 0}},
    );
    let pending!: Promise<api.AddTreeNodeResult | null>;
    await act(async () => {
      pending = view.result.current.add({parentId: 'root', sectionTypeKey: 'document', placementKey: null, position: 2});
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender({generation: 1});
    await act(async () => {
      resolveRefresh();
      expect(await pending).toBeNull();
    });
  });

  it('clears stale grant-preview busy state without accepting its result', async () => {
    const preview: MigrationGrantPreview = {
      target: {id: 'tree', version: '1.0.0', manifestHash: 'hash'},
      diffHash: 'stale',
      diff: {nodes: []},
    };
    let resolvePreview!: (value: MigrationGrantPreview) => void;
    vi.spyOn(api, 'previewMigrationGrantChange').mockReturnValue(new Promise((resolve) => { resolvePreview = resolve; }));
    const initial = ownerSnapshot(defaultNodes());
    const view = renderHook(
      ({snapshot}) => useTreeAuthoring({treeId: 'tree', snapshot, generation: 0, refresh: vi.fn()}),
      {initialProps: {snapshot: initial}},
    );
    let pending!: Promise<MigrationGrantPreview | null>;
    await act(async () => {
      pending = view.result.current.previewGrants({id: 'tree', version: '1.0.0'});
      await Promise.resolve();
    });
    expect(view.result.current.busy).toBe(true);

    view.rerender({snapshot: {...initial, treeVersion: 5}});
    await act(async () => {
      resolvePreview(preview);
      expect(await pending).toBeNull();
    });
    expect(view.result.current.busy).toBe(false);
    expect(view.result.current.grantPreview).toBeNull();
  });

  it('requests canonical reauthorization after an expired mutation token', async () => {
    vi.spyOn(api, 'renameTreeNode').mockRejectedValue(new api.ApiError(401, 'private', {code: 'Unauthorized'}));
    const onAuthorizationExpired = vi.fn();
    const view = renderHook(() => useTreeAuthoring({
      treeId: 'tree', snapshot: ownerSnapshot(defaultNodes()), generation: 0,
      refresh: vi.fn().mockResolvedValue(undefined), onAuthorizationExpired,
    }));
    await act(async () => {
      expect(await view.result.current.rename('child', 'After expiry')).toBeNull();
    });
    expect(onAuthorizationExpired).toHaveBeenCalledTimes(1);
    expect(view.result.current.error).toMatch(/session expired/i);
  });

  it('uses byte preflight only as early abort before an API call', async () => {
    const add = vi.spyOn(api, 'addTreeNode');
    const view = renderHook(() => useTreeAuthoring({
      treeId: 'tree', snapshot: ownerSnapshot(defaultNodes()), generation: 0,
      refresh: vi.fn().mockResolvedValue(undefined),
    }));
    let result: api.AddTreeNodeResult | null = null;
    await act(async () => {
      result = await view.result.current.add({
        parentId: 'root', sectionTypeKey: 'document', placementKey: null, position: 2,
        label: 'x'.repeat(257),
      });
    });
    expect(result).toBeNull();
    expect(add).not.toHaveBeenCalled();
    expect(view.result.current.error).toMatch(/256/);
  });
});
