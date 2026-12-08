import {describe, expect, it} from 'vitest';

import type {TreeTemplatePin} from './default-tree.js';
import {compileTreeTemplate, treeContentTemplateRefs} from './tree-compile.js';
import {
  parseTreeTemplateManifest,
  type TreeAuthoringPolicy,
  type TreeHostRegistry,
  type TreePlacement,
  type TreeTemplateManifest,
} from './tree-manifest.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const HOSTS: TreeHostRegistry = {
  has: (type) => type === 'tasks',
  validateConfig: (type, config) => {
    if (type !== 'tasks' || (config as {view?: unknown}).view === 'invalid') {
      throw new Error('invalid host config');
    }
  },
};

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

function fixture(): TreeTemplateManifest {
  return parseTreeTemplateManifest(
    {
      schema: 3,
      kind: 'tree',
      id: 'acme/project',
      version: '1.2.3',
      defaultLocale: 'en',
      label: {en: 'Project', ar: 'مشروع'},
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
        document: {label: {en: 'Document'}, content: {kind: 'document'}},
        nested: {
          label: {en: 'Nested'},
          content: {
            kind: 'document',
            template: {id: 'acme/narrative', version: '2.1.0'},
          },
        },
        work: {
          label: {en: 'Work'},
          content: {
            kind: 'host',
            hostType: 'tasks',
            hostConfig: {view: 'board', ref: 'board-reference'},
            hostRoleExpectations: {read: ['member'], edit: ['editor']},
          },
          hostTypes: ['tasks'],
        },
      },
      tree: {
        root: {
          key: 'root',
          type: 'document',
          label: {en: 'Project', ar: 'مشروع'},
          authoring: rootPolicy(),
          children: [
            {
              key: 'brief',
              type: 'nested',
              label: {en: 'Brief', ar: 'ملخص'},
              authoring: {presence: 'required'},
              children: [
                {
                  key: 'notes',
                  type: 'document',
                  label: {en: 'Notes'},
                  authoring: {presence: 'optional', initial: 'included'},
                  children: [],
                },
              ],
            },
            {
              key: 'appendix',
              type: 'document',
              label: {en: 'Appendix'},
              authoring: {presence: 'optional', initial: 'omitted'},
              children: [
                {
                  key: 'appendix-notes',
                  type: 'document',
                  label: {en: 'Appendix notes'},
                  authoring: {presence: 'optional', initial: 'included'},
                  children: [],
                },
              ],
            },
            {
              key: 'work',
              type: 'work',
              label: {en: 'Work'},
              authoring: {presence: 'required'},
              children: [],
            },
          ],
        },
      },
    },
    HOSTS,
  );
}

function pin(id = 'acme/narrative', version = '2.1.0'): TreeTemplatePin {
  return {id, version, manifestHash: `sha256:${id}:${version}`};
}

function nestedTemplates(...pins: TreeTemplatePin[]): ReadonlyMap<string, TreeTemplatePin> {
  return new Map(pins.map((entry) => [`${entry.id}@${entry.version}`, entry]));
}

let sequence = 0;
function createId(kind: 'node' | 'document'): string {
  sequence += 1;
  return `${kind}-${sequence}`;
}

beforeEachReset();
function beforeEachReset(): void {
  // Kept as a helper so each invocation's hand-derived IDs remain readable.
  sequence = 0;
}

function compile(
  manifest = fixture(),
  overrides: Partial<Parameters<typeof compileTreeTemplate>[0]> = {},
) {
  beforeEachReset();
  return compileTreeTemplate({
    manifest,
    nestedTemplates: nestedTemplates(pin()),
    createId,
    ...overrides,
  });
}

describe('compileTreeTemplate', () => {
  it('compiles selected placements root-first with contiguous sibling positions', () => {
    const result = compile();

    expect(result.rootId).toBe('node-1');
    expect(result.nodes.map((node) => [node.placementKey, node.parentId, node.position])).toEqual([
      ['root', null, 0],
      ['brief', 'node-1', 0],
      ['notes', 'node-3', 0],
      ['work', 'node-1', 1],
    ]);
    expect(result.nodes.map((node) => node.id)).toEqual([
      'node-1',
      'node-3',
      'node-5',
      'node-7',
    ]);
    expect(result.nodes.map((node) => node.contentDocumentId)).toEqual([
      'document-2',
      'document-4',
      'document-6',
      null,
    ]);
    expect(result.placementMap).toEqual({
      root: 'node-1',
      brief: 'node-3',
      notes: 'node-5',
      work: 'node-7',
    });
    expect(result.nodes.every((node) => node.kind === 'section')).toBe(true);
    expect(result.nodes.map((node) => node.sectionTypeKey)).toEqual([
      'document', 'nested', 'document', 'work',
    ]);
  });

  it('uses localized labels and exact nested provenance, including intentional null', () => {
    const result = compile(fixture(), {locale: 'ar'});

    expect(result.nodes.map((node) => node.label)).toEqual([
      'مشروع', 'ملخص', 'Notes', 'Work',
    ]);
    expect(result.nodes[0]?.content).toEqual({kind: 'document', template: null});
    expect(result.nodes[1]?.content).toEqual({kind: 'document', template: pin()});
    expect(result.nodes[3]?.contentDocumentId).toBeNull();
    expect(result.nodes[3]?.content).toEqual({
      kind: 'host',
      hostType: 'tasks',
      hostConfig: {view: 'board', ref: 'board-reference'},
      hostRoleExpectations: {read: ['member'], edit: ['editor']},
    });
  });

  it('honors include/exclude selections and includes descendants only under a selected ancestor', () => {
    const result = compile(fixture(), {
      includePlacements: ['appendix', 'appendix'],
      excludePlacements: ['notes', 'notes'],
    });

    expect(result.nodes.map((node) => node.placementKey)).toEqual([
      'root', 'brief', 'appendix', 'appendix-notes', 'work',
    ]);
  });

  it('accepts idempotent include/exclude selections', () => {
    const result = compile(fixture(), {
      includePlacements: ['notes', 'notes'],
      excludePlacements: ['appendix', 'appendix'],
    });

    expect(result.nodes.map((node) => node.placementKey)).toEqual([
      'root', 'brief', 'notes', 'work',
    ]);
  });

  it('omits optional descendants without creating document IDs for them', () => {
    const result = compile();

    expect(Object.keys(result.placementMap)).not.toContain('appendix');
    expect(Object.keys(result.placementMap)).not.toContain('appendix-notes');
    const selected = compile(fixture(), {includePlacements: ['appendix']});
    expect(selected.nodes.map((node) => node.placementKey)).toEqual([
      'root', 'brief', 'notes', 'appendix', 'appendix-notes', 'work',
    ]);
    expect(selected.nodes.map((node) => [node.placementKey, node.position])).toEqual([
      ['root', 0], ['brief', 0], ['notes', 0], ['appendix', 1],
      ['appendix-notes', 0], ['work', 2],
    ]);
  });

  it('rejects conflicting, unknown, and required-placement selections before allocating IDs', () => {
    for (const selection of [
      {includePlacements: ['notes'], excludePlacements: ['notes']},
      {includePlacements: ['missing']},
      {excludePlacements: ['missing']},
      {includePlacements: ['brief']},
      {excludePlacements: ['brief']},
      {excludePlacements: ['root']},
    ]) {
      beforeEachReset();
      expect(() => compile(fixture(), selection)).toThrow(/selection|required|unknown|both/i);
      expect(sequence).toBe(0);
    }
  });

  it('rejects missing, wrong, or non-exact nested document pins', () => {
    expect(() => compile(fixture(), {nestedTemplates: new Map()})).toThrow(/nested|pin/i);
    expect(() => compile(fixture(), {
      nestedTemplates: nestedTemplates({...pin(), manifestHash: 'different'}),
    })).not.toThrow();
    expect(() => compile(fixture(), {
      nestedTemplates: nestedTemplates({...pin(), version: 'latest'}),
    })).toThrow(/exact|pin|version/i);
    expect(() => compile(fixture(), {
      nestedTemplates: nestedTemplates(pin('acme/other')),
    })).toThrow(/nested|pin/i);
  });

  it('checks node/document IDs for collisions and retries without using placement keys', () => {
    beforeEachReset();
    const generated = ['same', 'same', 'root-random', 'doc-random'];
    let index = 0;
    const result = compileTreeTemplate({
      manifest: parseTreeTemplateManifest({
        ...fixture(),
        sectionTypes: {document: fixture().sectionTypes.document},
        tree: {root: {...fixture().tree.root, children: []}},
      }),
      nestedTemplates: new Map(),
      createId: () => generated[index++] ?? `fallback-${index}`,
    });
    expect(result.rootId).toBe('same');
    expect(result.nodes[0]?.contentDocumentId).toBe('root-random');
    expect(result.nodes[0]?.id).not.toBe('root');
  });

  it('fails closed for missing roots, duplicate keys, cycles, and unreachable placements', () => {
    const missingRoot = {...fixture(), tree: {}} as unknown as TreeTemplateManifest;
    expect(() => compile(missingRoot)).toThrow(/root/i);

    const duplicate = fixture();
    duplicate.tree.root.children![1]!.key = 'brief';
    expect(() => compile(duplicate)).toThrow(/duplicate/i);

    const cyclic = fixture();
    const first = cyclic.tree.root.children![0] as TreePlacement;
    first.children.push(cyclic.tree.root);
    expect(() => compile(cyclic)).toThrow(/cycle|duplicate/i);

    const unreachable = fixture() as TreeTemplateManifest & {unreachable?: TreePlacement};
    unreachable.unreachable = {
      key: 'orphan', type: 'document', label: 'Orphan', children: [],
    };
    expect(() => compile(unreachable)).toThrow(/unknown|unreachable/i);
  });
});

describe('treeContentTemplateRefs', () => {
  it('deduplicates exact references only for selected document placements', () => {
    const manifest = fixture();
    manifest.tree.root.children!.push({
      key: 'second-nested',
      type: 'nested',
      label: {en: 'Second nested'},
      authoring: {presence: 'required'},
      children: [],
    });
    expect(treeContentTemplateRefs({manifest})).toEqual([
      {id: 'acme/narrative', version: '2.1.0'},
    ]);
  });
});
