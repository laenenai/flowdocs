import {describe, expect, it} from 'vitest';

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
const LABEL = {en: 'Label'};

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

function validTreeManifest(): TreeTemplateManifest {
  return {
    schema: 1,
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
    workflow: {id: 'flowdoc/single-review', version: 1},
    sectionTypes: {
      overview: {
        label: {en: 'Overview'},
        content: {kind: 'document'},
        blocks: [
          {
            key: 'summary',
            type: 'paragraph',
            label: {en: 'Summary'},
            required: true,
            instructions: {en: 'Summarize the project.'},
          },
        ],
        checks: [
          {
            id: 'summary_filled',
            kind: 'block_filled',
            block: 'summary',
            message: 'Summary must be filled.',
          },
        ],
        review: 'required',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'overview',
        label: {en: 'Project'},
        authoring: rootPolicy(),
        children: [],
      },
    },
  };
}

function input(): Record<string, unknown> {
  return structuredClone(validTreeManifest()) as unknown as Record<string, unknown>;
}

function requiredChild(key = 'required'): TreePlacement {
  return {
    key,
    type: 'overview',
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
    type: 'overview',
    label: {en: key},
    authoring: {presence: 'optional', initial},
    children: [],
  };
}

function withRootChildren(children: TreePlacement[]): TreeTemplateManifest {
  const value = validTreeManifest();
  value.tree.root.children = children;
  return value;
}

function withTemplatePin(value: TreeTemplateManifest): Record<string, unknown> {
  const result = structuredClone(value) as unknown as Record<string, unknown>;
  const sectionTypes = result.sectionTypes as Record<string, Record<string, unknown>>;
  sectionTypes.overview!.content = {
    kind: 'document',
    template: {id: 'acme/narrative', version: '1.0.0'},
  };
  return result;
}

function hostTreeManifest(
  review: 'required' | 'optional' | 'none' = 'none',
): TreeTemplateManifest {
  const value = withRootChildren([optionalChild('work')]);
  value.sectionTypes.work = {
    label: {en: 'Work'},
    content: {
      kind: 'host',
      hostType: 'tasks',
      hostConfig: {ref: 'abcdefghijklmnop', view: 'project'},
      hostRoleExpectations: {read: ['project-member']},
    },
    blocks: [],
    checks: [],
    review,
    hostTypes: ['tasks'],
  };
  value.tree.root.children![0]!.type = 'work';
  return value;
}

function noWorkflowDefaultReview(): TreeTemplateManifest {
  const value = validTreeManifest();
  delete value.workflow;
  delete (value.sectionTypes.overview as {review?: unknown}).review;
  return value;
}

function withWorkflowOmittingReview(): TreeTemplateManifest {
  const value = validTreeManifest();
  delete (value.sectionTypes.overview as {review?: unknown}).review;
  return value;
}

function duplicateBlockKeys(): TreeTemplateManifest {
  const value = validTreeManifest();
  value.sectionTypes.overview!.blocks!.push({
    key: 'summary',
    type: 'paragraph',
    label: LABEL,
    required: false,
  });
  return value;
}

function checkForUnknownBlock(): TreeTemplateManifest {
  const value = validTreeManifest();
  value.sectionTypes.overview!.checks!.push({
    id: 'missing',
    kind: 'block_filled',
    block: 'missing',
    message: 'Missing',
  });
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

describe('schema 1 tree manifests', () => {
  it('accepts schema 1 tree manifests with section-owned blocks and checks', () => {
    const manifest = parseTreeTemplateManifest(validTreeManifest());
    expect(manifest.schema).toBe(1);
    expect(manifest.sectionTypes.overview?.review).toBe('required');
    expect(manifest.sectionTypes.overview?.blocks!.map((block) => block.key)).toEqual([
      'summary',
    ]);
    expect(manifest.sectionTypes.overview?.checks!.map((check) => check.id)).toEqual([
      'summary_filled',
    ]);
    expect(parseTreeTemplateManifest(manifest)).toEqual(manifest);
    expect(templateManifestHash(manifest)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects schema 3 and any content.template', () => {
    expect(() => parseTreeTemplateManifest({...validTreeManifest(), schema: 3}))
      .toThrow(/schema must be 1/);
    expect(() => parseTreeTemplateManifest(withTemplatePin(validTreeManifest())))
      .toThrow(/content\.template: unknown field/);
  });

  it('rejects a host section that declares review required or optional', () => {
    expect(() => parseTreeTemplateManifest(hostTreeManifest('required'), HOSTS))
      .toThrow(/host section review must be none/);
    expect(() => parseTreeTemplateManifest(hostTreeManifest('optional'), HOSTS))
      .toThrow(/host section review must be none/);
    expect(parseTreeTemplateManifest(hostTreeManifest('none'), HOSTS))
      .toBeDefined();
  });

  it('defaults review to required only when a workflow exists', () => {
    expect(parseTreeTemplateManifest(noWorkflowDefaultReview()).sectionTypes.overview?.review)
      .toBe('none');
    expect(parseTreeTemplateManifest(withWorkflowOmittingReview()).sectionTypes.overview?.review)
      .toBe('required');
  });

  it('rejects explicit review on a section that cannot be gated', () => {
    const noWorkflow = validTreeManifest();
    delete noWorkflow.workflow;
    noWorkflow.sectionTypes.overview!.review = 'required';
    expectPath(noWorkflow, '$.sectionTypes.overview.review');

    const host = hostTreeManifest('none');
    host.sectionTypes.work!.review = 'optional';
    expectPath(host, '$.sectionTypes.work.review', HOSTS);
  });

  it('rejects duplicate block keys and checks for unknown block keys', () => {
    expect(() => parseTreeTemplateManifest(duplicateBlockKeys())).toThrow(
      /duplicate block key/,
    );
    expect(() => parseTreeTemplateManifest(checkForUnknownBlock())).toThrow(
      /unknown block key/,
    );
  });

  it('rejects schema and kind mismatches through both entry points', () => {
    expectPath({...input(), kind: 'document'}, '$.kind');
    const missingKind = input();
    delete missingKind.kind;
    expectPath(missingKind, '$.kind');
    expectPath({...input(), schema: 2}, '$.schema');
    expect(() => parseTemplateManifest({...input(), schema: 3})).toThrow(
      /schema must be 1/,
    );
  });

  it('validates the same tree shape through parseTemplateManifest', () => {
    const manifest = parseTemplateManifest(input());
    expect(manifest.schema).toBe(1);
    expect('kind' in manifest ? manifest.kind : undefined).toBe('tree');
  });

  it('rejects duplicate placement keys, unknown types, and unreachable types', () => {
    expectPath(
      withRootChildren([requiredChild('same'), requiredChild('same')]),
      '$.tree.root.children[1].key',
    );
    const unknown = withRootChildren([requiredChild()]);
    unknown.tree.root.children![0]!.type = 'missing';
    expectPath(unknown, '$.tree.root.children[0].type');

    const unreachable = validTreeManifest();
    unreachable.authoring.addChildren = 'none';
    unreachable.tree.root.authoring!.addChildren = 'none';
    unreachable.sectionTypes.unused = {
      label: LABEL,
      content: {kind: 'document'},
      blocks: [],
      checks: [],
      review: 'none',
    };
    expectPath(unreachable, '$.sectionTypes.unused');
  });

  it('keeps immutable root, policy, ACL, and reachability rules', () => {
    for (const [field, replacement] of [
      ['presence', 'optional'],
      ['removal', 'subtree'],
    ] as const) {
      const value = validTreeManifest();
      (value.tree.root.authoring as unknown as Record<string, unknown>)[field] =
        replacement;
      expectPath(value, `$.tree.root.authoring.${field}`);
    }
    const noOwner = validTreeManifest();
    delete (noOwner.acl as Partial<Record<string, unknown>>).owner;
    expectPath(noOwner, '$.acl.owner');
    const manageTree = validTreeManifest();
    manageTree.acl.viewer!.capabilities = ['manage_tree'];
    expectPath(manageTree, '$.acl.viewer.capabilities[0]');
    const requiredType = validTreeManifest();
    requiredType.sectionTypes.required = {
      label: LABEL,
      content: {kind: 'document'},
      blocks: [],
      checks: [],
      review: 'none',
      authoring: {presence: 'required'},
    };
    requiredType.tree.root.authoring!.addChildren = ['required'];
    expectPath(requiredType, '$.tree.root.authoring.addChildren[0]');
  });

  it('validates registered hosts and sanitizes registry failures', () => {
    expectPath(hostTreeManifest('none'), '$.sectionTypes.work.content.hostType');
    const secret = 'do-not-echo-this-secret';
    const error = rejection(hostTreeManifest('none'), {
      has: () => true,
      validateConfig: () => {
        throw new Error(secret);
      },
    });
    expect(error.path).toBe('$.sectionTypes.work.content.hostConfig');
    expect(error.message).not.toContain(secret);
  });

  it('enforces depth, placement, type, ACL, label, and manifest byte budgets', () => {
    const chain = validTreeManifest();
    let parent = chain.tree.root;
    for (let index = 2; index <= 16; index += 1) {
      const child = requiredChild(`node-${index}`);
      parent.children = [child];
      parent = child as TreePlacement & {children: TreePlacement[]};
    }
    expect(parseTreeTemplateManifest(chain)).toBeDefined();
    const deep = structuredClone(chain);
    let tail = deep.tree.root;
    while (tail.children.length > 0) tail = tail.children[0]!;
    tail.children = [requiredChild('node-17')];
    expect(rejection(deep).path).toMatch(/^\$\.tree\.root/);

    const types = validTreeManifest();
    for (let index = 0; index < 31; index += 1) {
      types.sectionTypes[`type-${index}`] = {
        label: LABEL,
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      };
    }
    expect(Object.keys(parseTreeTemplateManifest(types).sectionTypes)).toHaveLength(32);
    types.sectionTypes.overflow = {
      label: LABEL,
      content: {kind: 'document'},
      blocks: [],
      checks: [],
      review: 'none',
    };
    expectPath(types, '$.sectionTypes');

    const label = validTreeManifest();
    label.label = {en: 'é'.repeat(129)};
    expectPath(label, '$.label.en');

    const sized = validTreeManifest();
    sized.sectionTypes.overview!.blocks = Array.from({length: 64}, (_, index) => ({
      key: `summary-${index}`,
      type: 'paragraph' as const,
      label: LABEL,
      required: true,
      instructions: {en: 'x'.repeat(4096)},
    }));
    sized.sectionTypes.overview!.checks = [];
    expect(Buffer.byteLength(canonicalJson(sized), 'utf8')).toBeGreaterThan(256 * 1024);
    expectPath(sized, '$');
  });

  it('rejects unknown section type fields and mandatory omissions', () => {
    for (const field of [
      'schema',
      'kind',
      'id',
      'version',
      'defaultLocale',
      'label',
      'acl',
      'authoring',
      'sectionTypes',
      'tree',
    ]) {
      const value = input();
      delete value[field];
      expectPath(value, `$.${field}`);
    }
    const value = input();
    delete (value.tree as Record<string, unknown>).root;
    expectPath(value, '$.tree.root');

    const typeFields = input();
    const sectionTypes = typeFields.sectionTypes as Record<string, Record<string, unknown>>;
    delete sectionTypes.overview!.blocks;
    expectPath(typeFields, '$.sectionTypes.overview.blocks');
  });

  it('does not treat an unknown host config field as a credential leak', () => {
    const value = hostTreeManifest('none');
    (value.sectionTypes.work!.content as Extract<
      TreeTemplateManifest['sectionTypes'][string]['content'],
      {kind: 'host'}
    >).hostConfig = {accessToken: 'rejected-secret'};
    const error = rejection(value, HOSTS);
    expect(error.path).toBe('$.sectionTypes.work.content.hostConfig.accessToken');
    expect(error.message).not.toContain('rejected-secret');
  });
});
