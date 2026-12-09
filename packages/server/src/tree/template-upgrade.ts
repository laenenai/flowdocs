import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import {selectExactNodeAcl} from '../templates/exact-acl.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import {resolveTreeAuthoring} from '../templates/tree-policy.js';
import type {
  TreeAuthoringPolicy,
  TreeContentDescriptor,
  TreePlacement,
  TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import type {TemplateBlock} from '../templates/types.js';
import type {TreeDiff} from './snapshot.js';
import type {NodeAcl, TreeNodeRow} from './types.js';

export type TreeTemplateUpgradeOperation = {
  kind: 'retain' | 'add' | 'remove' | 'repin';
  nodeId?: string;
  placementKey?: string;
  sectionTypeKey?: string;
  parentPlacementKey?: string | null;
};

export type TreeTemplateUpgradeContentConsequence = {
  kind: 'retain' | 'retain-detached' | 'create' | 'detach-host';
  nodeId?: string;
  placementKey?: string;
  contentDocumentId?: string;
  descriptor: TreeContentDescriptor;
};

export type TreeTemplateUpgradePolicyDiff = {
  nodeId?: string;
  placementKey: string | null;
  before: TreeAuthoringPolicy | null;
  after: TreeAuthoringPolicy | null;
};

export type TreeTemplateUpgradeCapabilityDiff = {
  nodeId?: string;
  placementKey: string | null;
  before: NodeAcl | null;
  after: NodeAcl | null;
};

export type TreeTemplateUpgradeConflict = {
  code:
    | 'current-removal-forbid'
    | 'unknown-type'
    | 'unknown-block-key'
    | 'duplicate-placement'
    | 'content-bond'
    | 'invalid-graph';
  nodeId?: string;
  placementKey?: string;
};

export type TreeSectionChange = {
  nodeId: string;
  sectionTypeKey: string;
  blocksAdded: string[];
  blocksRemoved: string[];
  blocksUpdated: string[];
  blocksLockedChanged: string[];
  checksChanged: boolean;
  reviewChanged: boolean;
  workflowChanged: boolean;
  structureChanged: boolean;
};

export type TreeTemplateUpgradePlan = {
  target: {id: string; version: string};
  operations: TreeTemplateUpgradeOperation[];
  contentConsequences: TreeTemplateUpgradeContentConsequence[];
  policyDiff: TreeTemplateUpgradePolicyDiff[];
  capabilityDiff: TreeTemplateUpgradeCapabilityDiff[];
  sectionChanges: TreeSectionChange[];
  conflicts: TreeTemplateUpgradeConflict[];
  diff: TreeDiff;
  planHash: string;
};

type PlacementEntry = {
  placement: TreePlacement;
  parentKey: string | null;
  position: number;
};

function placementIndex(manifest: TreeTemplateManifest): Map<string, PlacementEntry> {
  const result = new Map<string, PlacementEntry>();
  const visit = (placement: TreePlacement, parentKey: string | null): void => {
    placement.children.forEach((child, position) => {
      result.set(child.key, {placement: child, parentKey: placement.key, position});
      visit(child, placement.key);
    });
  };
  result.set(manifest.tree.root.key, {placement: manifest.tree.root, parentKey: null, position: 0});
  visit(manifest.tree.root, null);
  return result;
}

function included(entry: PlacementEntry, manifest: TreeTemplateManifest, present: boolean): boolean {
  if (entry.parentKey === null || present) return true;
  if (entry.placement.authoring?.initial !== undefined) {
    return entry.placement.authoring.initial === 'included';
  }
  return true;
}

function descriptor(manifest: TreeTemplateManifest, placementKey: string | null, sectionTypeKey: string): TreeContentDescriptor | null {
  const type = manifest.sectionTypes[sectionTypeKey];
  if (type === undefined) return null;
  if (placementKey === null) return type.content;
  return type.content;
}

function syntheticNode(manifest: TreeTemplateManifest, placementKey: string | null, sectionTypeKey: string, id = '__policy') {
  return {
    id, parentId: placementKey === null ? 'parent' : null, position: 0,
    placementKey, sectionTypeKey,
    // Policy resolution intentionally does not inspect bond contents.
    content: {kind: 'document'} as TreeContentBond,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) as string;
}

export function treeTemplateUpgradePlanHash(
  plan: Omit<TreeTemplateUpgradePlan, 'planHash'> & {planHash?: string},
): string {
  const {planHash: _ignored, ...authenticatedPlan} = plan;
  return `sha256:${createHash('sha256').update(canonical(authenticatedPlan)).digest('hex')}`;
}

function conflictLess(plan: Omit<TreeTemplateUpgradePlan, 'planHash'>): TreeTemplateUpgradePlan {
  return {...plan, planHash: treeTemplateUpgradePlanHash(plan)};
}

export function sealTreeTemplateUpgradePlan<Plan extends TreeTemplateUpgradePlan>(
  plan: Plan,
): Plan {
  return {...plan, planHash: treeTemplateUpgradePlanHash(plan)};
}

/** A pure deterministic same-ID plan; registry hashes are attached at preview time. */
export function buildTreeTemplateUpgradePlan(input: {
  currentManifest: TreeTemplateManifest;
  targetManifest: TreeTemplateManifest;
  currentRows: readonly TreeNodeRow[];
}): TreeTemplateUpgradePlan {
  const {currentManifest, targetManifest} = input;
  if (currentManifest.id !== targetManifest.id) {
    throw new Error('Template upgrades require the same template ID; cross-ID adoption is migration');
  }
  const currentIndex = placementIndex(currentManifest);
  const targetIndex = placementIndex(targetManifest);
  const rows = [...input.currentRows].sort((left, right) => left.id.localeCompare(right.id));
  const currentByPlacement = new Map<string, TreeNodeRow[]>();
  for (const row of rows) {
    if (row.placementKey == null) continue;
    const list = currentByPlacement.get(row.placementKey) ?? [];
    list.push(row);
    currentByPlacement.set(row.placementKey, list);
  }

  const operations: TreeTemplateUpgradeOperation[] = [];
  const contentConsequences: TreeTemplateUpgradeContentConsequence[] = [];
  const conflicts: TreeTemplateUpgradeConflict[] = [];
  const retained = new Set<string>();
  const removed = new Set<string>();
  const addedPlacements = new Set<string>();

  for (const [key, duplicates] of currentByPlacement) {
    if (duplicates.length > 1) conflicts.push({code: 'duplicate-placement', placementKey: key});
  }
  const currentById = new Map(rows.map((row) => [row.id, row]));
  const supportedCache = new Map<string, boolean>();
  const supportedParent = (row: TreeNodeRow, visiting = new Set<string>()): boolean => {
    if (row.parentId === null) return true;
    const parent = currentById.get(row.parentId);
    if (parent === undefined) return false;
    if (supportedCache.has(parent.id)) return supportedCache.get(parent.id)!;
    if (visiting.has(parent.id)) return false;
    visiting.add(parent.id);
    let supported: boolean;
    if (parent.placementKey == null) {
      supported = targetManifest.sectionTypes[parent.sectionTypeKey ?? ''] !== undefined && supportedParent(parent, visiting);
    } else {
      const entry = targetIndex.get(parent.placementKey);
      supported = entry !== undefined && included(entry, targetManifest, true) &&
        !conflicts.some((conflict) => conflict.code === 'duplicate-placement' && conflict.placementKey === parent.placementKey);
    }
    supportedCache.set(parent.id, supported);
    return supported;
  };

  for (const row of rows) {
    const key = row.placementKey ?? null;
    const targetEntry = key === null ? undefined : targetIndex.get(key);
    const targetTypeExists = targetManifest.sectionTypes[row.sectionTypeKey ?? ''] !== undefined;
    const targetIncluded = targetEntry !== undefined && included(targetEntry, targetManifest, true);
    const parentRetained = supportedParent(row);
    const survives = key === null
      ? targetTypeExists && parentRetained
      : targetIncluded && !conflicts.some((entry) => entry.code === 'duplicate-placement' && entry.placementKey === key);

    if (survives) {
      retained.add(row.id);
      operations.push({
        kind: 'retain', nodeId: row.id, sectionTypeKey: row.sectionTypeKey ?? undefined,
        ...(key === null ? {} : {placementKey: key}),
        ...(targetEntry === undefined ? {} : {parentPlacementKey: targetEntry.parentKey}),
      });
      const expected = descriptor(targetManifest, key, row.sectionTypeKey!);
      if (expected === null || row.content === null || row.content === undefined) {
        conflicts.push({code: 'unknown-type', nodeId: row.id, ...(key === null ? {} : {placementKey: key})});
      } else {
        if (!descriptorMatchesStoredBond(expected, row.content)) {
          conflicts.push({code: 'content-bond', nodeId: row.id, ...(key === null ? {} : {placementKey: key})});
        }
        contentConsequences.push({
          kind: 'retain', nodeId: row.id, ...(key === null ? {} : {placementKey: key}),
          contentDocumentId: row.contentDocumentId ?? undefined, descriptor: expected,
        });
      }
      continue;
    }

    removed.add(row.id);
    operations.push({
      kind: 'remove', nodeId: row.id, sectionTypeKey: row.sectionTypeKey ?? undefined,
      ...(key === null ? {} : {placementKey: key}),
    });
    let forbidden = false;
    try {
      forbidden = resolveTreeAuthoring(currentManifest, {
        ...syntheticNode(currentManifest, key, row.sectionTypeKey!), id: row.id, parentId: row.parentId,
      }).removal === 'forbid';
    } catch {
      conflicts.push({code: 'unknown-type', nodeId: row.id, ...(key === null ? {} : {placementKey: key})});
      forbidden = true;
    }
    if (forbidden) conflicts.push({code: 'current-removal-forbid', nodeId: row.id, ...(key === null ? {} : {placementKey: key})});
    const oldDescriptor = descriptor(currentManifest, key, row.sectionTypeKey ?? '');
    if (oldDescriptor !== null) {
      contentConsequences.push({
        kind: oldDescriptor.kind === 'host' ? 'detach-host' : 'retain-detached',
        nodeId: row.id, ...(key === null ? {} : {placementKey: key}),
        contentDocumentId: row.contentDocumentId ?? undefined, descriptor: oldDescriptor,
      });
    }
  }

  for (const [key, entry] of [...targetIndex].sort(([left], [right]) => left.localeCompare(right))) {
    if (!included(entry, targetManifest, currentByPlacement.has(key)) || currentByPlacement.has(key)) continue;
    addedPlacements.add(key);
    operations.push({
      kind: 'add', placementKey: key, sectionTypeKey: entry.placement.type,
      parentPlacementKey: entry.parentKey,
    });
    contentConsequences.push({
      kind: 'create', placementKey: key, descriptor: descriptor(targetManifest, key, entry.placement.type)!,
    });
  }

  if (
    currentManifest.version !== targetManifest.version ||
    canonical(currentManifest) !== canonical(targetManifest)
  ) operations.push({kind: 'repin'});

  const policyDiff: TreeTemplateUpgradePolicyDiff[] = [];
  const capabilityDiff: TreeTemplateUpgradeCapabilityDiff[] = [];
  const stableAndAdded: Array<{row: TreeNodeRow | null; key: string | null}> = rows
    .filter((row) => retained.has(row.id))
    .map((row) => ({row, key: row.placementKey ?? null}));
  for (const entry of targetIndex.values()) {
    if (!addedPlacements.has(entry.placement.key)) continue;
    stableAndAdded.push({row: null, key: entry.placement.key});
  }
  for (const row of rows) {
    if (removed.has(row.id)) stableAndAdded.push({row, key: row.placementKey ?? null});
  }
  for (const {row, key} of stableAndAdded) {
    const sectionTypeKey = row?.sectionTypeKey ?? targetIndex.get(key!)!.placement.type;
    let beforePolicy: TreeAuthoringPolicy | null = null;
    let beforeAcl: NodeAcl | null = null;
    let afterPolicy: TreeAuthoringPolicy | null = null;
    let afterAcl: NodeAcl | null = null;
    if (row !== null) {
      try {
        beforePolicy = resolveTreeAuthoring(currentManifest, {
          ...syntheticNode(currentManifest, key, sectionTypeKey), id: row.id, parentId: row.parentId,
        });
        beforeAcl = selectExactNodeAcl(currentManifest, {placementKey: key, sectionTypeKey});
      } catch { /* a conflict already names an unreadable current reference */ }
    }
    if (row === null || !removed.has(row.id)) {
      try {
        afterPolicy = resolveTreeAuthoring(targetManifest, {
          ...syntheticNode(targetManifest, key, sectionTypeKey),
          id: row?.id ?? '__added', parentId: key === targetManifest.tree.root.key ? null : row?.parentId ?? '__parent',
        });
        afterAcl = selectExactNodeAcl(targetManifest, {placementKey: key, sectionTypeKey});
      } catch { /* preview conflict/graph validation reports malformed targets */ }
    }
    if (!isDeepStrictEqual(beforePolicy, afterPolicy)) {
      policyDiff.push({nodeId: row?.id, placementKey: key, before: beforePolicy, after: afterPolicy});
    }
    if (!isDeepStrictEqual(beforeAcl, afterAcl)) {
      capabilityDiff.push({nodeId: row?.id, placementKey: key, before: beforeAcl, after: afterAcl});
    }
  }

  const workflowChanged = !isDeepStrictEqual(
    currentManifest.workflow,
    targetManifest.workflow,
  );
  const sectionChanges: TreeSectionChange[] = [];
  for (const row of rows) {
    if (removed.has(row.id)) continue;
    const entry = row.placementKey == null ? undefined : targetIndex.get(row.placementKey);
    const sectionTypeKey = entry?.placement.type ?? row.sectionTypeKey;
    if (sectionTypeKey == null) continue;
    const currentType = row.sectionTypeKey == null
      ? undefined
      : currentManifest.sectionTypes[row.sectionTypeKey];
    const targetType = targetManifest.sectionTypes[sectionTypeKey];
    if (targetType === undefined) continue;
    const currentBlocks = row.blocks ?? [];
    const currentKeys = new Set((currentType?.blocks ?? []).map((block) => block.key));
    const targetKeys = new Set((targetType.blocks ?? []).map((block) => block.key));
    const currentPlacement = row.placementKey == null
      ? undefined
      : currentIndex.get(row.placementKey);
    const structureChanged =
      row.sectionTypeKey !== sectionTypeKey ||
      (entry !== undefined &&
        currentPlacement !== undefined &&
        (currentPlacement.parentKey !== entry.parentKey ||
          currentPlacement.position !== entry.position));
    for (const block of currentBlocks) {
      if (!currentKeys.has(block.blockKey) && !targetKeys.has(block.blockKey)) {
        conflicts.push({
          code: 'unknown-block-key',
          nodeId: row.id,
          ...(row.placementKey === null ? {} : {placementKey: row.placementKey}),
        });
      }
    }
    const change = sectionChange({
      nodeId: row.id,
      sectionTypeKey,
      currentBlocks,
      targetBlocks: targetType.blocks ?? [],
      checksChanged: !isDeepStrictEqual(currentType?.checks ?? [], targetType.checks ?? []),
      reviewChanged: currentType?.review !== targetType.review,
      workflowChanged,
      structureChanged,
    });
    if (change !== null) sectionChanges.push(change);
  }
  for (const key of [...addedPlacements].sort()) {
    const entry = targetIndex.get(key)!;
    const targetType = targetManifest.sectionTypes[entry.placement.type];
    if (targetType === undefined) continue;
    const change = sectionChange({
      nodeId: `__add-${key}`,
      sectionTypeKey: entry.placement.type,
      currentBlocks: [],
      targetBlocks: targetType.blocks ?? [],
      checksChanged: (targetType.checks ?? []).length > 0,
      reviewChanged: targetType.review !== 'none',
      workflowChanged,
    });
    if (change !== null) sectionChanges.push(change);
  }
  sectionChanges.sort((left, right) => left.nodeId.localeCompare(right.nodeId));

  operations.sort((left, right) => canonical(left).localeCompare(canonical(right)));
  contentConsequences.sort((left, right) => canonical(left).localeCompare(canonical(right)));
  policyDiff.sort((left, right) => canonical(left).localeCompare(canonical(right)));
  capabilityDiff.sort((left, right) => canonical(left).localeCompare(canonical(right)));
  conflicts.sort((left, right) => canonical(left).localeCompare(canonical(right)));
  const addedRows = rows.filter((row) => retained.has(row.id));
  const moved = addedRows.filter((row) => {
    const targetEntry = row.placementKey == null ? undefined : targetIndex.get(row.placementKey);
    return targetEntry !== undefined && (
      currentIndex.get(row.placementKey!)?.parentKey !== targetEntry.parentKey ||
      currentIndex.get(row.placementKey!)?.position !== targetEntry.position
    );
  }).map((row) => row.id);
  const diff: TreeDiff = {
    added: [...addedPlacements].sort(), removed: [...removed].sort(), moved: moved.sort(), renamed: [],
    contentChanged: conflicts.filter((entry) => entry.code === 'content-bond').map((entry) => entry.nodeId!).sort(),
    templateChanged: currentManifest.version !== targetManifest.version || canonical(currentManifest) !== canonical(targetManifest),
    policyChanged: policyDiff.map((entry) => entry.nodeId ?? entry.placementKey!).sort(),
    capabilitiesChanged: capabilityDiff.map((entry) => entry.nodeId ?? entry.placementKey!).sort(),
  };
  return conflictLess({
    target: {id: targetManifest.id, version: targetManifest.version},
    operations, contentConsequences, policyDiff, capabilityDiff, sectionChanges, conflicts, diff,
  });
}

function descriptorMatchesStoredBond(descriptor: TreeContentDescriptor, bond: TreeContentBond): boolean {
  if (descriptor.kind === 'host') return isDeepStrictEqual(descriptor, bond);
  return bond.kind === 'document';
}

function blockRowDiffers(
  current: TreeNodeRow['blocks'][number],
  target: TemplateBlock,
  ordinal: number,
): boolean {
  return current.blockType !== target.type ||
    current.ordinal !== ordinal ||
    current.required !== target.required ||
    current.readonly !== (target.readonly ?? false) ||
    !isDeepStrictEqual(current.label, target.label) ||
    !isDeepStrictEqual(current.instructions, target.instructions ?? null);
}

function sectionChange(input: {
  nodeId: string;
  sectionTypeKey: string;
  currentBlocks: readonly TreeNodeRow['blocks'][number][];
  targetBlocks: readonly TemplateBlock[];
  checksChanged: boolean;
  reviewChanged: boolean;
  workflowChanged: boolean;
  structureChanged?: boolean;
}): TreeSectionChange | null {
  const structureChanged = input.structureChanged === true;
  const currentByKey = new Map(input.currentBlocks.map((block) => [block.blockKey, block]));
  const targetKeys = new Set(input.targetBlocks.map((block) => block.key));
  const blocksAdded = input.targetBlocks
    .filter((block) => !currentByKey.has(block.key))
    .map((block) => block.key)
    .sort();
  const blocksRemoved = [...currentByKey.keys()]
    .filter((key) => !targetKeys.has(key))
    .sort();
  const blocksUpdated: string[] = [];
  const blocksLockedChanged: string[] = [];
  input.targetBlocks.forEach((target, ordinal) => {
    const current = currentByKey.get(target.key);
    if (current === undefined) return;
    if (blockRowDiffers(current, target, ordinal)) blocksUpdated.push(target.key);
    if (current.locked !== (target.readonly ?? false)) {
      blocksLockedChanged.push(target.key);
    }
  });
  if (
    blocksAdded.length === 0 &&
    blocksRemoved.length === 0 &&
    blocksUpdated.length === 0 &&
    blocksLockedChanged.length === 0 &&
    !input.checksChanged &&
    !input.reviewChanged &&
    !input.workflowChanged &&
    !structureChanged
  ) {
    return null;
  }
  return {
    nodeId: input.nodeId,
    sectionTypeKey: input.sectionTypeKey,
    blocksAdded,
    blocksRemoved,
    blocksUpdated: blocksUpdated.sort(),
    blocksLockedChanged: blocksLockedChanged.sort(),
    checksChanged: input.checksChanged,
    reviewChanged: input.reviewChanged,
    workflowChanged: input.workflowChanged,
    structureChanged,
  };
}

export function treeTemplateUpgradePlanHasChanges(plan: TreeTemplateUpgradePlan): boolean {
  return plan.operations.some((operation) => operation.kind !== 'retain') ||
    plan.policyDiff.length > 0 || plan.capabilityDiff.length > 0;
}
