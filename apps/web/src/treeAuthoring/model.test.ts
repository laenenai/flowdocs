// @vitest-environment node
import {describe, expect, it} from 'vitest';
import {ApiError, type ProjectedTreeNode, type ProjectedDocumentTreeSnapshot} from '../api';
import {
  canEditTreeContent,
  planScopedProviderGrants,
  preserveTreeSelection,
  preflightTreeLabel,
  removeReasonCopy,
  treeAuthoringErrorMessage,
  treeMoveTargets,
  treeRowActions,
  type TreeGrant,
} from './model';

const ALL = {read: true, comment: true, edit: true, review: true, manage_tree: true};
const NO_CAPABILITIES = {read: true, comment: false, edit: false, review: false, manage_tree: false};

function node(id: string, parentId: string | null | undefined, position = 0, overrides: Partial<ProjectedTreeNode> = {}): ProjectedTreeNode {
  return {
    id,
    parentId,
    position,
    kind: 'section',
    label: id,
    contentDocumentId: `content-${id}`,
    sectionTypeKey: 'document',
    placementKey: null,
    capabilities: {...ALL},
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
      addChildren: {mode: 'any', sectionTypeKeys: ['document']},
      addOptions: [{sectionTypeKey: 'document', placementKey: null, label: 'Section'}],
      actions: {addChild: true, rename: true, reorder: true, reparent: true, remove: true, removeReason: null},
    },
    ...overrides,
  };
}

function snapshot(nodes: ProjectedTreeNode[]): ProjectedDocumentTreeSnapshot {
  return {documentId: 'tree', treeVersion: 7, rootId: nodes[0]?.id ?? null, nodes};
}

describe('server-derived row state', () => {
  it('exposes only actions returned by the server, including disabled remove reasons', () => {
    const locked = node('locked', 'root', 0, {
      authoring: {
        ...node('temp', null).authoring!,
        actions: {addChild: false, rename: false, reorder: false, reparent: false, remove: false, removeReason: 'required-descendant'},
      },
    });
    expect(treeRowActions(locked)).toEqual({
      addChild: false,
      rename: false,
      reorder: false,
      reparent: false,
      remove: false,
      removeReason: 'required-descendant',
    });
    expect(removeReasonCopy(treeRowActions(locked).removeReason)).toMatch(/required descendant/i);
  });

  it('adapts non-owner rows to not-owner without manufacturing policy values', () => {
    const scoped = node('bound', undefined, undefined, {
      capabilities: {...NO_CAPABILITIES, edit: true},
      authoring: undefined,
      contentDocumentId: 'internal-document',
    });
    expect(treeRowActions(scoped)).toEqual({
      addChild: false, rename: false, reorder: false, reparent: false,
      remove: false, removeReason: 'not-owner',
    });
    expect(scoped.authoring).toBeUndefined();
    expect(canEditTreeContent(scoped)).toBe(true);
    expect(canEditTreeContent({...scoped, capabilities: {...NO_CAPABILITIES}})).toBe(false);
  });

  it('does not require a token for nullable host content', () => {
    const host = node('host', 'root', 0, {contentDocumentId: null, content: {kind: 'host', hostType: 'tasks', hostConfig: {}}});
    expect(canEditTreeContent(host)).toBe(true);
    expect(host.contentDocumentId).toBeNull();
  });
});

describe('treeMoveTargets', () => {
  const root = node('root', null, 0, {authoring: {...node('r', null).authoring!, presence: 'required', removal: 'forbid', actions: {addChild: true, rename: true, reorder: false, reparent: false, remove: false, removeReason: 'root'}}});
  const first = node('first', 'root', 0);
  const second = node('second', 'root', 1, {
    placementKey: 'required-static',
    authoring: {...node('s', 'root').authoring!, addOptions: [], addChildren: {mode: 'none', sectionTypeKeys: []}},
  });
  const other = node('other', 'root', 2, {authoring: {...node('o', 'root').authoring!, addOptions: []}});

  it('offers same-parent reorder independently of addChildren and addOptions', () => {
    const targets = treeMoveTargets(snapshot([root, first, second, other]), 'second');
    expect(targets.up).toEqual({parentId: 'root', position: 0});
    expect(targets.down).toEqual({parentId: 'root', position: 2});
    expect(targets.parents.some((target) => target.parentId === 'root')).toBe(false);
  });

  it('admits a static existing child cross-parent through addChildren, not addOptions', () => {
    const targets = treeMoveTargets(snapshot([root, first, second, other]), 'second');
    expect(targets.parents).toContainEqual({parentId: 'other', position: 0});
    expect(second.authoring?.addOptions).toEqual([]);
  });

  it('offers no cross-parent target for mode none and no root moves', () => {
    const targets = treeMoveTargets(snapshot([root, first, second, other]), 'first');
    expect(targets.parents.some((target) => target.parentId === 'second')).toBe(false);
    expect(treeMoveTargets(snapshot([root, first, second, other]), 'root')).toEqual({up: null, down: null, indent: null, outdent: null, parents: []});
  });

  it('excludes descendants and computes indent/outdent targets', () => {
    const child = node('child', 'first', 0);
    const targets = treeMoveTargets(snapshot([root, first, child, second]), 'first');
    expect(targets.parents.some((target) => target.parentId === 'child')).toBe(false);
    expect(targets.indent).toBeNull();
    expect(targets.outdent).toBeNull();
    const childTargets = treeMoveTargets(snapshot([root, first, child, second]), 'child');
    expect(childTargets.indent).toBeNull();
    expect(childTargets.outdent).toEqual({parentId: 'root', position: 1});
  });

  it('suppresses outdent when the destination child count is already full', () => {
    const cappedRoot = node('root', null, 0, {
      authoring: {
        ...node('capped', null).authoring!,
        maxChildren: 1,
        actions: {addChild: false, rename: true, reorder: false, reparent: false, remove: false, removeReason: 'root'},
      },
    });
    const parent = node('parent', 'root', 0);
    const child = node('child', 'parent', 0);
    expect(treeMoveTargets(snapshot([cappedRoot, parent, child]), 'child').outdent).toBeNull();
  });
});

describe('selection and scoped providers', () => {
  it('preserves valid selection and scroll across large refreshes and drops vanished selection only', () => {
    const nodes = [node('root', null), node('first', 'root', 0), node('second', 'root', 1)];
    expect(preserveTreeSelection({selectedNodeId: 'first', scrollTop: 913}, snapshot(nodes))).toEqual({selectedNodeId: 'first', scrollTop: 913});
    expect(preserveTreeSelection({selectedNodeId: 'gone', scrollTop: 913}, snapshot(nodes))).toEqual({selectedNodeId: 'root', scrollTop: 913});
  });

  it('plans independent document scopes and splits N-section grants after eight entries', () => {
    const bindings = Array.from({length: 9}, (_, index) => ({nodeId: `node-${index}`, documentId: `doc-${index}`}));
    const grant = (binding: {nodeId: string; documentId: string}): TreeGrant => ({treeId: 'tree', bucket: 'default', prefix: '', role: 'editor', ...binding});
    expect(planScopedProviderGrants('tree', 'default', '', 'editor', bindings)).toHaveLength(2);
    const batches = planScopedProviderGrants('tree', 'default', '', 'editor', bindings);
    expect(batches.map((batch) => batch.treeGrants.length)).toEqual([8, 1]);
    expect(batches[0]?.treeGrants[0]).toEqual(grant(bindings[0]!));
    expect(batches.every((batch) => batch.treeGrants.every((entry) => entry.nodeId !== undefined && entry.documentId !== undefined))).toBe(true);
    expect(bindings).toHaveLength(9);
  });
});

describe('closed errors and byte preflight', () => {
  it.each([
    [new ApiError(0, 'socket details'), /offline/i],
    [new ApiError(403, 'private', {code: 'TreeForbidden'}), /not allowed/i],
    [new ApiError(409, 'private', {code: 'TreeVersionConflict'}), /refresh/i],
    [new ApiError(409, 'private', {code: 'TreeMigrationDiffConflict'}), /review again/i],
    [new ApiError(503, 'private', {code: 'TreeMigrationRequired'}), /30 seconds/i],
    [new ApiError(503, 'private', {code: 'TreeMigrationUnrepresentable'}), /service repair/i],
    [new ApiError(413, 'private', {code: 'YjsUpdateTooLarge'}), /too large/i],
    [new ApiError(422, 'private', {code: 'TreeCycle'}), /cycle/i],
  ])('maps server failures to bounded actionable copy', (error, pattern) => {
    expect(treeAuthoringErrorMessage(error)).toMatch(pattern);
    expect(treeAuthoringErrorMessage(error).length).toBeLessThan(300);
  });

  it('does not expose unclassified server response details', () => {
    const error = new ApiError(418, 'private token and document id', {message: 'sensitive response detail'});
    expect(treeAuthoringErrorMessage(error)).toBe('The outline could not be updated. Try again.');
    expect(treeAuthoringErrorMessage(error)).not.toContain('private token');
    expect(treeAuthoringErrorMessage(error)).not.toContain('sensitive response detail');
  });

  it('aborts over-byte labels before staging while accepting exact UTF-8 boundaries', () => {
    expect(preflightTreeLabel('x'.repeat(256))).toBeNull();
    expect(preflightTreeLabel('x'.repeat(257))).toMatch(/256/);
    expect(preflightTreeLabel('é'.repeat(129))).toMatch(/256/);
    expect(preflightTreeLabel('')).toMatch(/empty/i);
  });
});
