import {describe, expect, it, vi} from 'vitest';

import {loadTemplateSource} from './authoring.js';
import {
  DENY_ALL_TREE_HOSTS,
  parseTreeTemplateManifest,
  type TreeAuthoringPolicy,
  type TreeHostRegistry,
  type TreePlacement,
  type TreeTemplateManifest,
} from './tree-manifest.js';
import {TemplateValidationError} from './types.js';
import {
  canonicalJson,
  parseTemplateManifest,
  templateManifestHash,
} from './validate.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;

function rootPolicy(): TreeAuthoringPolicy {
  return {
    presence: 'required',
    removal: 'forbid',
    addChildren: 'any',
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: {reorder: false, reparent: false},
  };
}

function manifest(): TreeTemplateManifest {
  return {
    schema: 3,
    kind: 'tree',
    id: 'acme/project',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Project'},
    acl: {
      owner: {label: {en: 'Owner'}, capabilities: [...OWNER]},
      viewer: {label: {en: 'Viewer'}, capabilities: ['read']},
    },
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {
      document: {
        label: {en: 'Document'},
        content: {kind: 'document'},
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'document',
        label: {en: 'Project'},
        authoring: rootPolicy(),
        children: [],
      },
    },
  };
}

function input(): Record<string, unknown> {
  return structuredClone(manifest()) as unknown as Record<string, unknown>;
}

function requiredChild(key = 'required'): TreePlacement {
  return {
    key,
    type: 'document',
    label: {en: key},
    authoring: {presence: 'required'},
    children: [],
  };
}

function optionalChild(
  key = 'optional',
  initial: 'included' | 'omitted' = 'included',
): TreePlacement {
  return {
    key,
    type: 'document',
    label: {en: key},
    authoring: {presence: 'optional', initial},
    children: [],
  };
}

function withRootChildren(children: TreePlacement[]): TreeTemplateManifest {
  const value = manifest();
  value.tree.root.children = children;
  return value;
}

function hostManifest(): TreeTemplateManifest {
  const value = withRootChildren([optionalChild('work')]);
  value.sectionTypes.work = {
    label: {en: 'Work'},
    content: {
      kind: 'host',
      hostType: 'tasks',
      hostConfig: {ref: 'abcdefghijklmnop', view: 'project'},
      hostRoleExpectations: {read: ['project-member']},
    },
    hostTypes: ['tasks'],
  };
  value.tree.root.children![0]!.type = 'work';
  return value;
}

const HOSTS: TreeHostRegistry = {
  has: (hostType) => hostType === 'tasks',
  validateConfig: () => {},
};

function rejection(value: unknown, registry?: TreeHostRegistry) {
  try {
    parseTreeTemplateManifest(value, registry);
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    return error as TemplateValidationError;
  }
  throw new Error('expected tree manifest validation to fail');
}

function expectPath(value: unknown, path: string, registry?: TreeHostRegistry) {
  expect(rejection(value, registry).path).toBe(path);
}

function expectDispatchPath(value: unknown, path: string) {
  try {
    parseTemplateManifest(value);
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    expect((error as TemplateValidationError).path).toBe(path);
    return;
  }
  throw new Error('expected manifest dispatch to reject');
}

function expectSourcePath(source: string, path: string) {
  try {
    loadTemplateSource(source, 'tree.yaml');
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    expect((error as TemplateValidationError).path).toBe(path);
    return;
  }
  throw new Error('expected template source to reject');
}

function chain(depth: number): TreeTemplateManifest {
  const value = manifest();
  let parent = value.tree.root;
  for (let index = 2; index <= depth; index += 1) {
    const child = requiredChild(`node-${index}`);
    parent.children = [child];
    parent = child as TreePlacement & {children: TreePlacement[]};
  }
  return value;
}

function sizedManifest(targetBytes: number): TreeTemplateManifest {
  const value = manifest();
  value.tree.root.children = [];
  for (let index = 0; index < 100; index += 1) {
    const child = optionalChild(`padding-${index}`);
    child.instructions = {en: 'x'.repeat(4096)};
    value.tree.root.children!.push(child);
    const bytes = Buffer.byteLength(canonicalJson(value), 'utf8');
    if (bytes >= targetBytes) {
      child.instructions = {
        en: 'x'.repeat(4096 - (bytes - targetBytes)),
      };
      expect(Buffer.byteLength(canonicalJson(value), 'utf8')).toBe(targetBytes);
      return value;
    }
  }
  throw new Error('could not construct requested manifest size');
}

function nestedConfig(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = {leaf: true};
  for (let index = 1; index < depth; index += 1) {
    value = {nested: value};
  }
  return value;
}

describe('canonical schema-3 tree manifests', () => {
  it('parses a standalone root and preserves exact capabilities without implications', () => {
    const value = input();
    (value.acl as Record<string, {label: {en: string}; capabilities: string[]}>).editor = {
      label: {en: 'Editor'},
      capabilities: ['edit'],
    };
    const parsed = parseTreeTemplateManifest(value);

    expect(parsed.schema).toBe(3);
    expect(parsed.kind).toBe('tree');
    expect(parsed.acl.owner.capabilities).toEqual(OWNER);
    expect(parsed.acl.editor.capabilities).toEqual(['edit']);
    expect(parseTreeTemplateManifest(parsed)).toEqual(parsed);
    expect(templateManifestHash(parsed)).toMatch(/^[a-f0-9]{64}$/);
    expect(DENY_ALL_TREE_HOSTS.has('tasks')).toBe(false);
  });

  it('accepts required and optional static placements and nested document pins', () => {
    const value = withRootChildren([
      requiredChild(),
      optionalChild('included'),
      optionalChild('omitted', 'omitted'),
    ]);
    value.tree.root.children![0]!.content = {
      kind: 'document',
      template: {id: 'acme/narrative', version: '2.1.0'},
    };
    value.legacyMigration = {rootPlacement: 'root', sectionType: 'document'};

    expect(parseTreeTemplateManifest(value)).toEqual(value);
    expect(parseTemplateManifest(value)).toEqual(value);
  });

  it('accepts a registered host descriptor and validates the exact injected config', () => {
    const validateConfig = vi.fn();
    const registry: TreeHostRegistry = {has: HOSTS.has, validateConfig};

    expect(parseTreeTemplateManifest(hostManifest(), registry)).toEqual(
      hostManifest(),
    );
    expect(validateConfig).toHaveBeenCalledWith('tasks', {
      ref: 'abcdefghijklmnop',
      view: 'project',
    });
  });

  it.each([
    ['schema', (value: Record<string, unknown>) => delete value.schema, '$.schema'],
    ['kind', (value: Record<string, unknown>) => delete value.kind, '$.kind'],
    ['id', (value: Record<string, unknown>) => delete value.id, '$.id'],
    ['version', (value: Record<string, unknown>) => delete value.version, '$.version'],
    ['defaultLocale', (value: Record<string, unknown>) => delete value.defaultLocale, '$.defaultLocale'],
    ['label', (value: Record<string, unknown>) => delete value.label, '$.label'],
    ['acl', (value: Record<string, unknown>) => delete value.acl, '$.acl'],
    ['authoring', (value: Record<string, unknown>) => delete value.authoring, '$.authoring'],
    ['sectionTypes', (value: Record<string, unknown>) => delete value.sectionTypes, '$.sectionTypes'],
    ['tree', (value: Record<string, unknown>) => delete value.tree, '$.tree'],
    ['root', (value: Record<string, unknown>) => delete (value.tree as Record<string, unknown>).root, '$.tree.root'],
  ])('rejects a mandatory omission: %s', (_name, omit, path) => {
    const value = input();
    omit(value);
    expectPath(value, path);
  });

  it.each([
    'presence',
    'removal',
    'addChildren',
    'minChildren',
    'maxChildren',
    'renamable',
    'movable',
  ])('requires every complete template/root policy field: %s', (field) => {
    for (const target of ['authoring', 'root'] as const) {
      const value = input();
      const policy =
        target === 'authoring'
          ? (value.authoring as Record<string, unknown>)
          : ((value.tree as Record<string, unknown>).root as Record<string, unknown>)
              .authoring as Record<string, unknown>;
      delete policy[field];
      expect(rejection(value).path).toBe(
        target === 'authoring'
          ? `$.authoring.${field}`
          : `$.tree.root.authoring.${field}`,
      );
    }
    const value = input();
    delete (
      (value.tree as Record<string, unknown>).root as Record<string, unknown>
    ).authoring;
    expectPath(value, '$.tree.root.authoring');
  });

  it('requires placement key/type/label/children, type content, and optional initial', () => {
    for (const field of ['key', 'type', 'label', 'children'] as const) {
      const value = withRootChildren([requiredChild()]);
      delete (value.tree.root.children![0] as unknown as Record<string, unknown>)[field];
      expectPath(value, `$.tree.root.children[0].${field}`);
    }
    const content = input();
    delete (content.sectionTypes as Record<string, Record<string, unknown>>).document.content;
    expectPath(content, '$.sectionTypes.document.content');

    const initial = withRootChildren([requiredChild()]);
    initial.tree.root.children![0]!.authoring = {presence: 'optional'};
    expectPath(initial, '$.tree.root.children[0].authoring.initial');
  });

  it('rejects mandatory nested ACL, policy, descriptor, and migration omissions', () => {
    for (const field of ['label', 'capabilities'] as const) {
      const value = input();
      delete (value.acl as Record<string, Record<string, unknown>>).owner[field];
      expectPath(value, `$.acl.owner.${field}`);
    }

    const typeLabel = input();
    delete (typeLabel.sectionTypes as Record<string, Record<string, unknown>>).document.label;
    expectPath(typeLabel, '$.sectionTypes.document.label');

    for (const target of ['template', 'root'] as const) {
      for (const flag of ['reorder', 'reparent'] as const) {
        const value = input();
        const policy =
          target === 'template'
            ? (value.authoring as Record<string, unknown>)
            : ((value.tree as Record<string, unknown>).root as Record<string, unknown>)
                .authoring as Record<string, unknown>;
        delete (policy.movable as Record<string, unknown>)[flag];
        expectPath(
          value,
          target === 'template'
            ? `$.authoring.movable.${flag}`
            : `$.tree.root.authoring.movable.${flag}`,
        );
      }
    }

    for (const field of ['id', 'version'] as const) {
      const value = withRootChildren([requiredChild()]);
      value.tree.root.children![0]!.content = {
        kind: 'document',
        template: {id: 'acme/narrative', version: '1.0.0'},
      };
      const template = value.tree.root.children![0]!.content as {
        kind: 'document';
        template: Record<string, unknown>;
      };
      delete template.template[field];
      expectPath(value, `$.tree.root.children[0].content.template.${field}`);
    }

    for (const field of ['hostType', 'hostConfig', 'hostTypes'] as const) {
      const value = hostManifest();
      if (field === 'hostTypes') {
        delete value.sectionTypes.work.hostTypes;
      } else {
        delete (value.sectionTypes.work.content as unknown as Record<string, unknown>)[field];
      }
      const parent = field === 'hostTypes' ? '$.sectionTypes.work' : '$.sectionTypes.work.content';
      expectPath(value, `${parent}.${field}`);
    }

    for (const field of ['rootPlacement', 'sectionType'] as const) {
      const value = manifest();
      value.legacyMigration = {rootPlacement: 'root', sectionType: 'document'};
      delete (value.legacyMigration as Record<string, unknown>)[field];
      expectPath(value, `$.legacyMigration.${field}`);
    }
  });

  it.each([
    'extends',
    'source',
    'sourceTemplate',
    'lineage',
    'parent',
    'subscription',
    'merge',
    'grants',
    'treeGrants',
    'defaultAcl',
  ])('rejects inheritance/source/alternate grant field %s', (field) => {
    const value = input();
    value[field] = {secret: 'rejected-value'};
    const error = rejection(value);
    expect(error.path).toBe(`$.${field}`);
    expect(error.message).not.toContain('rejected-value');
  });

  it('rejects schema/kind mismatches and never lets schema 1/2 become trees', () => {
    expectPath({...input(), kind: 'document'}, '$.kind');
    const missingKind = input();
    delete missingKind.kind;
    expectPath(missingKind, '$.kind');
    expectDispatchPath({schema: 1, kind: 'tree'}, '$.kind');
    expectDispatchPath({schema: 2, kind: 'tree'}, '$.kind');
    expectPath({...input(), schema: 2}, '$.schema');
    expectPath({...input(), schema: 4}, '$.schema');
  });

  it('rejects unknown roles and capabilities, including document write', () => {
    const unknownRole = withRootChildren([requiredChild()]);
    unknownRole.tree.root.children![0]!.acl = {
      owner: [...OWNER],
      alien: ['read'],
    };
    expectPath(unknownRole, '$.tree.root.children[0].acl.alien');

    for (const capability of ['write', 'admin']) {
      const value = input();
      (value.acl as Record<string, {capabilities: string[]}>).viewer.capabilities = [capability];
      const error = rejection(value);
      expect(error.path).toBe('$.acl.viewer.capabilities[0]');
      if (capability === 'write') expect(error.message).toMatch(/edit/);
      expect(error.message).not.toContain(capability === 'admin' ? 'admin' : 'rejected-value');
    }
    const duplicate = input();
    (duplicate.acl as Record<string, {capabilities: string[]}>).viewer.capabilities = ['read', 'read'];
    expectPath(duplicate, '$.acl.viewer.capabilities[1]');
  });

  it('requires a complete owner at template, type, and placement ACL levels', () => {
    const levels = [
      (value: TreeTemplateManifest) => {
        value.acl.owner.capabilities = ['read', 'comment', 'edit', 'review'];
        return '$.acl.owner.capabilities';
      },
      (value: TreeTemplateManifest) => {
        value.sectionTypes.document.acl = {owner: ['read']};
        return '$.sectionTypes.document.acl.owner';
      },
      (value: TreeTemplateManifest) => {
        value.tree.root.acl = {owner: ['read']};
        return '$.tree.root.acl.owner';
      },
    ];
    for (const check of levels) {
      const value = manifest();
      const path = check(value);
      expectPath(value, path);
    }
    const missingOwner = manifest();
    missingOwner.sectionTypes.document.acl = {viewer: ['read']};
    expectPath(missingOwner, '$.sectionTypes.document.acl.owner');
    const missingPlacementOwner = manifest();
    missingPlacementOwner.tree.root.acl = {viewer: ['read']};
    expectPath(missingPlacementOwner, '$.tree.root.acl.owner');
  });

  it('rejects non-owner manage_tree at every ACL level', () => {
    for (const level of ['template', 'type', 'placement'] as const) {
      const value = manifest();
      if (level === 'template') value.acl.viewer.capabilities = ['manage_tree'];
      if (level === 'type') value.sectionTypes.document.acl = {owner: [...OWNER], viewer: ['manage_tree']};
      if (level === 'placement') value.tree.root.acl = {owner: [...OWNER], viewer: ['manage_tree']};
      const expected = level === 'template' ? '$.acl.viewer.capabilities[0]' : level === 'type' ? '$.sectionTypes.document.acl.viewer[0]' : '$.tree.root.acl.viewer[0]';
      expectPath(value, expected);
    }
  });

  it('reports the authored index for a forbidden non-owner capability', () => {
    const value = manifest();
    value.acl.viewer.capabilities = ['manage_tree', 'read'];
    expectPath(value, '$.acl.viewer.capabilities[0]');
  });

  it('rejects duplicate placement keys and cyclic JavaScript representations', () => {
    expectPath(
      withRootChildren([requiredChild('same'), requiredChild('same')]),
      '$.tree.root.children[1].key',
    );
    const cyclic = input();
    const root = (cyclic.tree as Record<string, unknown>).root as Record<string, unknown>;
    root.children = [root];
    expect(rejection(cyclic).message).toMatch(/cycle/i);

    expectSourcePath(
      'schema: 3\nsectionTypes:\n  document: {}\n  document: {}\n',
      '$.sectionTypes.document',
    );
  });

  it('rejects missing/unknown types and unreachable declared types', () => {
    const unknown = withRootChildren([requiredChild()]);
    unknown.tree.root.children![0]!.type = 'missing';
    expectPath(unknown, '$.tree.root.children[0].type');

    const noTypes = input();
    noTypes.sectionTypes = {};
    expectPath(noTypes, '$.sectionTypes');

    const unreachable = manifest();
    unreachable.authoring.addChildren = 'none';
    unreachable.tree.root.authoring!.addChildren = 'none';
    unreachable.sectionTypes.unused = {
      label: {en: 'Unused'},
      content: {kind: 'document'},
    };
    expectPath(unreachable, '$.sectionTypes.unused');
  });

  it('does not bypass an effective placement override with type-default addChildren', () => {
    const value = manifest();
    value.tree.root.authoring!.addChildren = 'none';
    value.sectionTypes.unused = {
      label: {en: 'Unused'},
      content: {kind: 'document'},
    };
    expectPath(value, '$.sectionTypes.unused');
  });

  it('keeps recursive type-driven add edges reachable', () => {
    const value = manifest();
    value.tree.root.authoring!.addChildren = ['first'];
    value.sectionTypes.first = {
      label: {en: 'First'},
      content: {kind: 'document'},
      authoring: {addChildren: ['second']},
    };
    value.sectionTypes.second = {
      label: {en: 'Second'},
      content: {kind: 'document'},
      authoring: {addChildren: 'none'},
    };
    expect(parseTreeTemplateManifest(value)).toBeDefined();
  });

  it('rejects invalid policy values and immutable root relaxations', () => {
    const invalidPolicies = [
      ['presence', 'sometimes'],
      ['removal', 'delete'],
      ['minChildren', -1],
      ['minChildren', 1.5],
      ['maxChildren', 0],
      ['maxChildren', 2.5],
      ['renamable', 'yes'],
      ['addChildren', ['missing']],
      ['addChildren', []],
    ] as const;
    for (const [field, replacement] of invalidPolicies) {
      const value = manifest();
      (value.authoring as unknown as Record<string, unknown>)[field] = replacement;
      expectPath(
        value,
        field === 'addChildren' && Array.isArray(replacement) && replacement.length > 0
          ? `$.authoring.${field}[0]`
          : `$.authoring.${field}`,
      );
    }
    const movable = manifest();
    movable.authoring.movable = {reorder: true, reparent: 'yes'} as never;
    expectPath(movable, '$.authoring.movable.reparent');

    for (const [field, replacement] of [
      ['presence', 'optional'],
      ['removal', 'subtree'],
    ] as const) {
      const value = manifest();
      (value.tree.root.authoring as unknown as Record<string, unknown>)[field] = replacement;
      expectPath(value, `$.tree.root.authoring.${field}`);
    }
    for (const flag of ['reorder', 'reparent'] as const) {
      const value = manifest();
      value.tree.root.authoring!.movable = {...rootPolicy().movable, [flag]: true};
      expectPath(value, `$.tree.root.authoring.movable.${flag}`);
    }
    const minMax = manifest();
    minMax.authoring.minChildren = 2;
    minMax.authoring.maxChildren = 1;
    expectPath(minMax, '$.authoring.minChildren');
  });

  it('reports effective policy conflicts at the authored type or placement', () => {
    const typeConflict = manifest();
    typeConflict.authoring.maxChildren = 1;
    typeConflict.sectionTypes.document.authoring = {minChildren: 2};
    expectPath(typeConflict, '$.sectionTypes.document.authoring.minChildren');

    const placementConflict = withRootChildren([optionalChild()]);
    placementConflict.sectionTypes.document.authoring = {minChildren: 2};
    placementConflict.tree.root.children![0]!.authoring = {
      presence: 'optional',
      initial: 'included',
      maxChildren: 1,
    };
    expectPath(
      placementConflict,
      '$.tree.root.children[0].authoring.minChildren',
    );
  });

  it('rejects initial on required placements and required descendants of optional parents', () => {
    const initial = manifest();
    initial.tree.root.authoring!.initial = 'included';
    expectPath(initial, '$.tree.root.authoring.initial');

    const badInitial = withRootChildren([optionalChild()]);
    badInitial.tree.root.children![0]!.authoring!.initial = 'sometimes' as never;
    expectPath(badInitial, '$.tree.root.children[0].authoring.initial');

    const required = withRootChildren([optionalChild('parent')]);
    required.tree.root.children![0]!.children = [requiredChild('child')];
    expectPath(required, '$.tree.root.children[0].children[0].authoring.presence');
  });

  it('rejects impossible initial include combinations and explicit adds of required types', () => {
    const minimum = withRootChildren([optionalChild('extra', 'omitted')]);
    minimum.tree.root.authoring!.minChildren = 1;
    expectPath(minimum, '$.tree.root.authoring.minChildren');

    const maximum = withRootChildren([
      requiredChild(),
      optionalChild('extra', 'omitted'),
    ]);
    maximum.tree.root.authoring!.maxChildren = 1;
    expectPath(maximum, '$.tree.root.authoring.maxChildren');

    const requiredType = manifest();
    requiredType.sectionTypes.required = {
      label: {en: 'Required'},
      content: {kind: 'document'},
      authoring: {presence: 'required'},
    };
    requiredType.tree.root.authoring!.addChildren = ['required'];
    expectPath(requiredType, '$.tree.root.authoring.addChildren[0]');
  });

  it('rejects schema-3 nested documents and invalid legacy migration mappings', () => {
    const nested = withRootChildren([requiredChild()]);
    nested.tree.root.children![0]!.content = {
      kind: 'document',
      template: {id: 'acme/other-tree', version: '1.0.0', schema: 3},
    } as never;
    expectPath(nested, '$.tree.root.children[0].content.template.schema');

    for (const legacyMigration of [
      {rootPlacement: 'other', sectionType: 'document'},
      {rootPlacement: 'root', sectionType: 'unknown'},
    ]) {
      expectPath({...manifest(), legacyMigration}, '$.legacyMigration');
    }
    const hostLegacy = hostManifest();
    hostLegacy.legacyMigration = {rootPlacement: 'root', sectionType: 'work'};
    expectPath(hostLegacy, '$.legacyMigration.sectionType', HOSTS);
  });

  it('fails closed for unregistered/disallowed hosts and sanitizes validator failures', () => {
    expectPath(hostManifest(), '$.sectionTypes.work.content.hostType');
    const empty = hostManifest();
    empty.sectionTypes.work.hostTypes = [];
    expectPath(empty, '$.sectionTypes.work.content.hostType', HOSTS);

    const disallowed = hostManifest();
    disallowed.sectionTypes.work.hostTypes = ['other'];
    expectPath(disallowed, '$.sectionTypes.work.content.hostType', HOSTS);

    const mismatch = hostManifest();
    mismatch.tree.root.children![0]!.content = {kind: 'document'};
    expectPath(mismatch, '$.tree.root.children[0].content.kind', HOSTS);

    const secret = 'do-not-echo-this-secret';
    const error = rejection(hostManifest(), {
      has: () => true,
      validateConfig: () => {
        throw new Error(secret);
      },
    });
    expect(error.path).toBe('$.sectionTypes.work.content.hostConfig');
    expect(error.message).not.toContain(secret);
  });

  it('enforces the fixed structural and ACL budgets', () => {
    expect(parseTreeTemplateManifest(chain(16)).tree.root).toBeDefined();
    expectPath(chain(17), '$.tree.root.children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0].children[0]');

    const types = manifest();
    for (let index = 0; index < 31; index += 1) {
      types.sectionTypes[`type-${index}`] = {
        label: {en: `Type ${index}`},
        content: {kind: 'document'},
      };
    }
    expect(Object.keys(parseTreeTemplateManifest(types).sectionTypes)).toHaveLength(32);
    types.sectionTypes.overflow = {label: {en: 'Overflow'}, content: {kind: 'document'}};
    expectPath(types, '$.sectionTypes');

    expect(parseTreeTemplateManifest(withRootChildren(Array.from({length: 127}, (_, index) => optionalChild(`p-${index}`))))).toBeDefined();
    expectPath(withRootChildren(Array.from({length: 128}, (_, index) => optionalChild(`p-${index}`))), '$.tree.root');

    const roles = manifest();
    for (let index = 0; index < 48; index += 1) {
      roles.acl[`role-${index}`] = {label: {en: `Role ${index}`}, capabilities: ['read']};
    }
    expect(Object.keys(parseTreeTemplateManifest(roles).acl)).toHaveLength(50);
    roles.acl.overflow = {label: {en: 'Overflow'}, capabilities: ['read']};
    expectPath(roles, '$.acl');
  });

  it('enforces normalized manifest, label, and instruction byte limits', () => {
    expect(parseTreeTemplateManifest(sizedManifest(256 * 1024))).toBeDefined();
    expectPath(sizedManifest(256 * 1024 + 1), '$');

    const label = manifest();
    label.label = {en: 'é'.repeat(128)};
    expect(parseTreeTemplateManifest(label)).toBeDefined();
    label.label = {en: 'é'.repeat(129)};
    expectPath(label, '$.label.en');

    const instructions = manifest();
    instructions.instructions = {en: 'é'.repeat(2048)};
    expect(parseTreeTemplateManifest(instructions)).toBeDefined();
    instructions.instructions = {en: 'é'.repeat(2049)};
    expectPath(instructions, '$.instructions.en');
  });

  it('enforces host config JSON, depth, control, credential, and opaque-ref limits', () => {
    const exactBytes = hostManifest();
    const content = exactBytes.sectionTypes.work.content as Extract<TreePlacement['content'], {kind: 'host'}>;
    content.hostConfig = {pad: ''};
    const emptyBytes = Buffer.byteLength(JSON.stringify(content.hostConfig), 'utf8');
    content.hostConfig.pad = 'x'.repeat(16 * 1024 - emptyBytes);
    expect(Buffer.byteLength(JSON.stringify(content.hostConfig), 'utf8')).toBe(16 * 1024);
    expect(parseTreeTemplateManifest(exactBytes, HOSTS)).toBeDefined();
    content.hostConfig.pad += 'x';
    expectPath(exactBytes, '$.sectionTypes.work.content.hostConfig', HOSTS);

    for (const [depth, valid] of [[8, true], [9, false]] as const) {
      const value = hostManifest();
      (value.sectionTypes.work.content as Extract<TreePlacement['content'], {kind: 'host'}>).hostConfig = nestedConfig(depth);
      if (valid) expect(parseTreeTemplateManifest(value, HOSTS)).toBeDefined();
      else expectPath(value, '$.sectionTypes.work.content.hostConfig', HOSTS);
    }

    for (const ref of ['a'.repeat(64), 'A_bc-123']) {
      const value = hostManifest();
      (value.sectionTypes.work.content as Extract<TreePlacement['content'], {kind: 'host'}>).hostConfig.ref = ref;
      expect(parseTreeTemplateManifest(value, HOSTS)).toBeDefined();
    }
    for (const ref of ['a'.repeat(65), 'https://example.test', 'bad/ref']) {
      const value = hostManifest();
      (value.sectionTypes.work.content as Extract<TreePlacement['content'], {kind: 'host'}>).hostConfig.ref = ref;
      expectPath(value, '$.sectionTypes.work.content.hostConfig.ref', HOSTS);
    }

    const controls = manifest();
    controls.label = {en: 'bad\u0000rejected-secret'};
    const controlError = rejection(controls);
    expect(controlError.path).toBe('$.label.en');
    expect(controlError.message).not.toContain('rejected-secret');

    const credential = hostManifest();
    (credential.sectionTypes.work.content as Extract<TreePlacement['content'], {kind: 'host'}>).hostConfig = {accessToken: 'rejected-secret'};
    const credentialError = rejection(credential, HOSTS);
    expect(credentialError.path).toBe('$.sectionTypes.work.content.hostConfig.accessToken');
    expect(credentialError.message).not.toContain('rejected-secret');
  });

  it('rejects arbitrary locales and source YAML aliases or duplicate roots', () => {
    const locale = input();
    locale.label = {fr: 'Projet'};
    expectPath(locale, '$.label.fr');

    expect(() => loadTemplateSource('schema: 3\nkind: tree\ntree:\n  root: {}\n  root: {}\n', 'tree.yaml')).toThrow(TemplateValidationError);
    expect(() => loadTemplateSource('schema: 3\nkind: tree\nlabel: &label {en: secret}\nother: *label\n', 'tree.yaml')).toThrow(/aliases|anchors/);
  });
});
