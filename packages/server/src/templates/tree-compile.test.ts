import {describe, expect, it} from 'vitest';

import type {TemplateCheck} from './types.js';
import {
  compileTreeTemplate,
  compiledNodeAcl,
  compiledNodePolicy,
} from './tree-compile.js';
import {
  parseTreeTemplateManifest,
  type TreeTemplateManifest,
} from './tree-manifest.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;

function manifest(): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 1,
    kind: 'tree',
    id: 'acme/project',
    version: '1.2.3',
    defaultLocale: 'en',
    label: {en: 'Project', ar: 'مشروع'},
    workflow: {id: 'flowdoc/single-review', version: 1},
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
      overview: {
        label: {en: 'Overview'},
        content: {kind: 'document'},
        blocks: [{
          key: 'summary',
          type: 'paragraph',
          label: {en: 'Summary'},
          required: true,
          instructions: {en: 'Write a summary.'},
        }],
        checks: [{
          id: 'summary_filled',
          kind: 'block_filled',
          block: 'summary',
          message: 'Fill the summary',
        }],
        review: 'required',
      },
      details: {
        label: {en: 'Details'},
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'optional',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'overview',
        label: {en: 'Project'},
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [
          {
            key: 'overview',
            type: 'overview',
            label: {en: 'Overview'},
            authoring: {presence: 'required'},
            children: [],
          },
          {
            key: 'details',
            type: 'details',
            label: {en: 'Details'},
            authoring: {presence: 'optional', initial: 'omitted'},
            children: [],
          },
        ],
      },
    },
  });
}

function ids(): () => string {
  let index = 0;
  return () => `id-${++index}`;
}

describe('compileTreeTemplate', () => {
  it('compiles required placements with section blocks, checks, and review', () => {
    const compiled = compileTreeTemplate({
      manifest: manifest(),
      locale: 'en',
      createId: ids(),
    });
    expect(compiled.nodes.map((node) => node.placementKey)).toEqual([
      'root',
      'overview',
    ]);
    expect(compiled.rootId).toBe(compiled.nodes[0]!.id);
    expect(compiled.placementMap).toEqual({
      root: compiled.nodes[0]!.id,
      overview: compiled.nodes[1]!.id,
    });
    const overview = compiled.nodes[1]!;
    expect(overview.sectionTypeKey).toBe('overview');
    expect(overview.blocks[0]).toMatchObject({key: 'summary', required: true});
    expect(overview.checks[0]).toMatchObject({
      id: 'summary_filled',
      kind: 'block_filled',
    } satisfies Partial<TemplateCheck>);
    expect(overview.review).toBe('required');
    expect(overview.contentDocumentId).not.toBeNull();
    expect(overview.content).toEqual({kind: 'document'});
  });

  it('includes an optional placement only when explicitly selected', () => {
    const omitted = compileTreeTemplate({
      manifest: manifest(),
      createId: ids(),
    });
    expect(omitted.nodes.map((node) => node.placementKey)).not.toContain('details');

    const included = compileTreeTemplate({
      manifest: manifest(),
      includePlacements: ['details'],
      createId: ids(),
    });
    expect(included.nodes.map((node) => node.placementKey)).toContain('details');
  });

  it('rejects an unknown selection and a required placement in a selection', () => {
    expect(() => compileTreeTemplate({
      manifest: manifest(),
      includePlacements: ['missing'],
      createId: ids(),
    })).toThrow(/unknown placement/i);
    expect(() => compileTreeTemplate({
      manifest: manifest(),
      excludePlacements: ['overview'],
      createId: ids(),
    })).toThrow(/required placement/i);
    expect(() => compileTreeTemplate({
      manifest: manifest(),
      includePlacements: ['details'],
      excludePlacements: ['details'],
      createId: ids(),
    })).toThrow(/both selection lists/i);
  });

  it('resolves exact node ACL and policy from the matching placement', () => {
    const value = manifest();
    value.tree.root.children[0]!.acl = {
      owner: [...OWNER],
      viewer: ['read', 'comment'],
    };
    const compiled = compileTreeTemplate({manifest: value, createId: ids()});
    const overview = compiled.placementMap.overview;
    expect(compiledNodeAcl(value, 'overview')).toEqual({
      owner: [...OWNER],
      viewer: ['read', 'comment'],
    });
    expect(compiledNodePolicy(value, 'overview')).toMatchObject({
      presence: 'required',
      renamable: true,
    });
    expect(overview).toBeDefined();
  });
});
