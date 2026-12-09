import {describe, expect, it} from 'vitest';

import {DEFAULT_TREE_MANIFEST} from '../templates/default-tree.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import {buildTreeTemplateUpgradePlan} from './template-upgrade.js';
import type {TreeNodeRow} from './types.js';

function manifest(version = '1.0.0'): TreeTemplateManifest {
  return structuredClone({...DEFAULT_TREE_MANIFEST, version});
}

function rootRow(overrides: Partial<TreeNodeRow> = {}): TreeNodeRow {
  return {
    id: 'root-id', documentId: 'tree-id', parentId: null, position: 0,
    kind: 'section', label: 'Tree', contentDocumentId: 'root-content',
    content: {kind: 'document'}, placementKey: 'root',
    sectionTypeKey: 'overview', blocks: [], acl: {owner: ['read', 'manage_tree']},
    ...overrides,
  };
}

describe('buildTreeTemplateUpgradePlan', () => {
  it('is deterministic and keeps the surviving root and content bond', () => {
    const target = manifest('1.1.0');
    target.tree.root.children.push({
      key: 'appendix', type: 'details', label: 'Appendix', children: [],
      authoring: {presence: 'required'},
    });
    const input = {currentManifest: manifest(), targetManifest: target, currentRows: [rootRow()]};

    const first = buildTreeTemplateUpgradePlan(input);
    const second = buildTreeTemplateUpgradePlan({
      ...input, currentRows: [...input.currentRows].reverse(),
    });

    expect(second).toEqual(first);
    expect(first.planHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.conflicts).toEqual([]);
    expect(first.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'retain', nodeId: 'root-id', placementKey: 'root'}),
      expect.objectContaining({kind: 'add', placementKey: 'appendix'}),
    ]));
    expect(first.contentConsequences).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'retain', contentDocumentId: 'root-content'}),
      expect.objectContaining({kind: 'create', placementKey: 'appendix'}),
    ]));
    expect(first.capabilityDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({placementKey: 'appendix', before: null}),
    ]));
  });

  it('rejects cross-ID plans rather than adopting a migration pin', () => {
    const target = {...manifest('2.0.0'), id: 'other/tree'};
    expect(() => buildTreeTemplateUpgradePlan({
      currentManifest: manifest(), targetManifest: target, currentRows: [rootRow()],
    })).toThrowError(/same template ID/i);
  });

  it.each([
    ['required-demoted', {presence: 'required', removal: 'subtree'} as const, false],
    ['current-forbid', {presence: 'optional', removal: 'forbid'} as const, true],
  ])('reports %s retirement honestly', (_name, policy, conflict) => {
    const current = manifest();
    current.tree.root.children.push({
      key: 'retiring', type: 'details', label: 'Retiring', children: [], authoring: policy,
    });
    const rows = [rootRow(), rootRow({
      id: 'retiring-id', parentId: 'root-id', contentDocumentId: 'retiring-content',
      placementKey: 'retiring', sectionTypeKey: 'details', position: 0,
    })];
    const plan = buildTreeTemplateUpgradePlan({
      currentManifest: current, targetManifest: manifest('1.1.0'), currentRows: rows,
    });
    expect(plan.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'remove', nodeId: 'retiring-id'}),
    ]));
    expect(plan.contentConsequences).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'retain-detached', contentDocumentId: 'retiring-content'}),
    ]));
    expect(plan.policyDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({nodeId: 'retiring-id', before: expect.any(Object), after: null}),
    ]));
    expect(plan.capabilityDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({nodeId: 'retiring-id', before: expect.any(Object), after: null}),
    ]));
    expect(plan.conflicts.length > 0).toBe(conflict);
  });

  it('retains dynamic descendants whose dynamic parent remains valid', () => {
    const rows = [
      rootRow(),
      rootRow({id: 'dynamic-parent', parentId: 'root-id', contentDocumentId: 'parent-content', placementKey: null, position: 0}),
      rootRow({id: 'dynamic-child', parentId: 'dynamic-parent', contentDocumentId: 'child-content', placementKey: null, position: 0}),
    ];
    const plan = buildTreeTemplateUpgradePlan({
      currentManifest: manifest(), targetManifest: manifest('1.1.0'), currentRows: rows,
    });
    expect(plan.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'retain', nodeId: 'dynamic-parent'}),
      expect.objectContaining({kind: 'retain', nodeId: 'dynamic-child'}),
    ]));
    expect(plan.operations).not.toEqual(expect.arrayContaining([
      expect.objectContaining({kind: 'remove', nodeId: 'dynamic-child'}),
    ]));
  });

  it('includes whole-map policy and capability changes for stable nodes', () => {
    const target = manifest('1.2.0');
    target.sectionTypes.overview!.authoring = {renamable: false};
    target.tree.root.authoring = {...target.tree.root.authoring, renamable: false};
    target.acl = {owner: {label: 'Owner', capabilities: ['read', 'manage_tree']}};
    const plan = buildTreeTemplateUpgradePlan({
      currentManifest: manifest(), targetManifest: target, currentRows: [rootRow()],
    });
    expect(plan.policyDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({nodeId: 'root-id', before: expect.any(Object), after: expect.objectContaining({renamable: false})}),
    ]));
    expect(plan.capabilityDiff).toEqual(expect.arrayContaining([
      expect.objectContaining({nodeId: 'root-id', after: {owner: ['read', 'manage_tree']}}),
    ]));
    expect(plan.planHash).not.toBe(buildTreeTemplateUpgradePlan({
      currentManifest: manifest(), targetManifest: manifest('1.1.0'), currentRows: [rootRow()],
    }).planHash);
  });
});
