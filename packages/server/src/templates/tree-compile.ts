import type {TreeTemplatePin} from './default-tree.js';
import type {
  LocalizedText,
} from './types.js';
import type {
  TreeAuthoringPolicy,
  TreeContentDescriptor,
  TreePlacement,
  TreeTemplateManifest,
} from './tree-manifest.js';

export type TreeContentBond =
  | {kind: 'document'; template: TreeTemplatePin | null}
  | {
      kind: 'host';
      hostType: string;
      hostConfig: Record<string, unknown>;
      hostRoleExpectations?: {read?: string[]; edit?: string[]};
    };

export type CompiledTreeNode = {
  id: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string | null;
  content: TreeContentBond;
  placementKey: string | null;
  sectionTypeKey: string;
};

type Selection = {
  includePlacements?: string[];
  excludePlacements?: string[];
};

type CompileInput = Selection & {
  manifest: TreeTemplateManifest;
  locale?: string;
  nestedTemplates: ReadonlyMap<string, TreeTemplatePin>;
  createId(kind: 'node' | 'document'): string;
};

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const MANIFEST_FIELDS = new Set([
  'schema', 'kind', 'id', 'version', 'defaultLocale', 'label', 'instructions',
  'acl', 'authoring', 'sectionTypes', 'legacyMigration', 'tree',
]);

function placementRef(id: string, version: string): string {
  return `${id}@${version}`;
}

function resolveText(
  value: LocalizedText,
  locale: string | undefined,
  defaultLocale: string,
): string {
  if (typeof value === 'string') return value;
  for (const candidate of [locale, defaultLocale, 'en']) {
    if (candidate === undefined) continue;
    const text = value[candidate as 'en' | 'ar'];
    if (text !== undefined) return text;
  }
  return '';
}

function selectedPlacements(
  manifest: TreeTemplateManifest,
  selection: Selection,
): Map<TreePlacement, boolean> {
  if (
    manifest.schema !== 3 ||
    manifest.kind !== 'tree' ||
    typeof manifest.version !== 'string' ||
    !SEMVER_RE.test(manifest.version) ||
    typeof manifest.tree?.root !== 'object' ||
    manifest.tree.root === null
  ) {
    throw new Error('An exact pinned standalone tree manifest with one root is required');
  }
  for (const key of Object.keys(manifest)) {
    if (!MANIFEST_FIELDS.has(key)) {
      throw new Error(`Unknown or unreachable manifest member ${key}`);
    }
  }

  const placements = new Map<string, TreePlacement>();
  const policies = new Map<TreePlacement, TreePlacement['authoring']>();
  const seenObjects = new Set<TreePlacement>();
  const visit = (
    placement: TreePlacement,
    ancestors: Set<TreePlacement>,
  ): void => {
    if (ancestors.has(placement)) throw new Error('Placement graph contains a cycle');
    if (seenObjects.has(placement) || placements.has(placement.key)) {
      throw new Error(`Duplicate placement key ${placement.key}`);
    }
    if (
      typeof placement.key !== 'string' || placement.key === '' ||
      !Array.isArray(placement.children) ||
      typeof placement.type !== 'string' ||
      manifest.sectionTypes[placement.type] === undefined
    ) {
      throw new Error(`Unreachable or invalid placement ${String(placement.key)}`);
    }
    seenObjects.add(placement);
    placements.set(placement.key, placement);
    policies.set(placement, placement.authoring);
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(placement);
    for (const child of placement.children) visit(child, nextAncestors);
  };
  visit(manifest.tree.root, new Set());

  const includes = new Set(selection.includePlacements ?? []);
  const excludes = new Set(selection.excludePlacements ?? []);
  for (const key of includes) {
    if (excludes.has(key)) throw new Error(`Placement ${key} is in both selection lists`);
  }
  for (const key of new Set([...includes, ...excludes])) {
    const placement = placements.get(key);
    if (placement === undefined) throw new Error(`Unknown placement selection ${key}`);
    const required =
      placement === manifest.tree.root ||
      placement.authoring?.presence === 'required' ||
      (placement.authoring?.presence === undefined &&
        manifest.sectionTypes[placement.type]?.authoring?.presence === 'required') ||
      (placement.authoring?.presence === undefined &&
        manifest.sectionTypes[placement.type]?.authoring?.presence === undefined &&
        manifest.authoring.presence === 'required');
    if (required) throw new Error(`Required placement ${key} cannot be selected`);
  }

  const selected = new Map<TreePlacement, boolean>();
  const decide = (placement: TreePlacement, ancestorIncluded: boolean): void => {
    const optional = placement.authoring?.initial !== undefined;
    const includedByDefault = !optional || placement.authoring?.initial === 'included';
    const included =
      ancestorIncluded &&
      (includes.has(placement.key) ||
        (includedByDefault && !excludes.has(placement.key)));
    selected.set(placement, included);
    for (const child of placement.children) decide(child, included);
  };
  decide(manifest.tree.root, true);
  if (selected.get(manifest.tree.root) !== true) throw new Error('Tree root is required');
  return selected;
}

function contentDescriptor(placement: TreePlacement, manifest: TreeTemplateManifest) {
  return placement.content ?? manifest.sectionTypes[placement.type]!.content;
}

export function treeContentTemplateRefs(input: Selection & {
  manifest: TreeTemplateManifest;
}): Array<{id: string; version: string}> {
  const selected = selectedPlacements(input.manifest, input);
  const refs: Array<{id: string; version: string}> = [];
  const seen = new Set<string>();
  const visit = (placement: TreePlacement): void => {
    if (selected.get(placement) !== true) return;
    const descriptor = contentDescriptor(placement, input.manifest);
    if (descriptor.kind === 'document' && descriptor.template !== undefined) {
      const {id, version} = descriptor.template;
      if (!SEMVER_RE.test(version)) throw new Error('Nested template version must be exact SemVer');
      const key = placementRef(id, version);
      if (!seen.has(key)) {
        seen.add(key);
        refs.push({id, version});
      }
    }
    for (const child of placement.children) visit(child);
  };
  visit(input.manifest.tree.root);
  return refs;
}

function resolveBond(
  descriptor: TreeContentDescriptor,
  nestedTemplates: ReadonlyMap<string, TreeTemplatePin>,
): TreeContentBond {
  if (descriptor.kind === 'host') {
    return structuredClone({
      kind: 'host',
      hostType: descriptor.hostType,
      hostConfig: descriptor.hostConfig,
      ...(descriptor.hostRoleExpectations === undefined
        ? {}
        : {hostRoleExpectations: descriptor.hostRoleExpectations}),
    });
  }
  if (descriptor.template === undefined) return {kind: 'document', template: null};
  const {id, version} = descriptor.template;
  if (!SEMVER_RE.test(version)) throw new Error('Nested pin version must be exact SemVer');
  const pin = nestedTemplates.get(placementRef(id, version));
  if (
    pin === undefined ||
    pin.id !== id ||
    pin.version !== version ||
    !SEMVER_RE.test(pin.version) ||
    typeof pin.manifestHash !== 'string' ||
    pin.manifestHash === ''
  ) {
    throw new Error(`Missing or invalid exact nested template pin ${placementRef(id, version)}`);
  }
  return {
    kind: 'document',
    template: {id: pin.id, version: pin.version, manifestHash: pin.manifestHash},
  };
}

export function compileTreeTemplate(input: CompileInput): {
  rootId: string;
  nodes: CompiledTreeNode[];
  placementMap: Record<string, string>;
} {
  const selected = selectedPlacements(input.manifest, input);
  // Validate every selected nested pin before consuming any caller ID entropy.
  treeContentTemplateRefs(input).forEach((_ref) => undefined);
  const visitForPins = (placement: TreePlacement): void => {
    if (selected.get(placement) !== true) return;
    resolveBond(contentDescriptor(placement, input.manifest), input.nestedTemplates);
    placement.children.forEach(visitForPins);
  };
  visitForPins(input.manifest.tree.root);

  const usedIds = new Set<string>();
  const createId = (kind: 'node' | 'document'): string => {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const id = input.createId(kind);
      if (typeof id === 'string' && id !== '' && !usedIds.has(id)) {
        usedIds.add(id);
        return id;
      }
    }
    throw new Error(`Could not allocate a unique ${kind} ID`);
  };

  const nodes: CompiledTreeNode[] = [];
  const placementMap: Record<string, string> = {};
  const visit = (
    placement: TreePlacement,
    parentId: string | null,
    position: number,
  ): string => {
    const id = createId('node');
    const content = resolveBond(contentDescriptor(placement, input.manifest), input.nestedTemplates);
    const contentDocumentId = content.kind === 'document' ? createId('document') : null;
    nodes.push({
      id,
      parentId,
      position,
      kind: 'section',
      label: resolveText(placement.label, input.locale, input.manifest.defaultLocale),
      contentDocumentId,
      content,
      placementKey: placement.key,
      sectionTypeKey: placement.type,
    });
    placementMap[placement.key] = id;
    let childPosition = 0;
    for (const child of placement.children) {
      if (selected.get(child) !== true) continue;
      visit(child, id, childPosition);
      childPosition += 1;
    }
    return id;
  };

  const rootId = visit(input.manifest.tree.root, null, 0);
  return {rootId, nodes, placementMap};
}

/** Effective ACL is persisted for interim snapshots; resolution remains pinned-template derived. */
export function compiledNodeAcl(
  manifest: TreeTemplateManifest,
  placementKey: string,
): Record<string, string[]> {
  const pending = [manifest.tree.root];
  while (pending.length > 0) {
    const placement = pending.shift()!;
    if (placement.key === placementKey) {
      if (placement.acl !== undefined) return structuredClone(placement.acl);
      const typeAcl = manifest.sectionTypes[placement.type]?.acl;
      if (typeAcl !== undefined) return structuredClone(typeAcl);
      return Object.fromEntries(
        Object.entries(manifest.acl).map(([role, value]) => [role, [...value.capabilities]]),
      );
    }
    pending.push(...placement.children);
  }
  throw new Error(`Unknown compiled placement ${placementKey}`);
}

/** Re-resolves policy for later authoring; no independently authored policy column is stored. */
export function compiledNodePolicy(
  manifest: TreeTemplateManifest,
  placementKey: string,
): TreeAuthoringPolicy {
  const pending = [manifest.tree.root];
  while (pending.length > 0) {
    const placement = pending.shift()!;
    if (placement.key === placementKey) {
      const merged = Object.assign(
        {},
        manifest.authoring,
        manifest.sectionTypes[placement.type]?.authoring,
        placement.authoring,
      ) as TreeAuthoringPolicy & {initial?: 'included' | 'omitted'};
      delete merged.initial;
      return merged;
    }
    pending.push(...placement.children);
  }
  throw new Error(`Unknown compiled placement ${placementKey}`);
}
