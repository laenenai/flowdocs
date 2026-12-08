import {describe, expect, it} from 'vitest';

import {cloneTreeManifest} from './clone.js';
import {DEFAULT_TREE_MANIFEST, OWNER_ONLY_MIGRATION_TREE_MANIFEST} from './default-tree.js';
import {
  parseTreeTemplateManifest,
  type TreeTemplateManifest,
} from './tree-manifest.js';
import {TemplateValidationError} from './types.js';
import {templateManifestHash} from './validate.js';

const OWNER_CAPABILITIES = [
  'read',
  'comment',
  'edit',
  'review',
  'manage_tree',
] as const;

const IDENTITY = {id: 'acme/copied-tree', version: '2.0.0'} as const;

/** A private parsed source so mutation tests never touch the shared built-in. */
function source(): TreeTemplateManifest {
  return structuredClone(DEFAULT_TREE_MANIFEST);
}

describe('cloneTreeManifest', () => {
  it('copies the complete manifest under the new identity', () => {
    const clone = cloneTreeManifest(source(), IDENTITY);

    expect(clone.id).toBe(IDENTITY.id);
    expect(clone.version).toBe(IDENTITY.version);
    expect({...clone, id: DEFAULT_TREE_MANIFEST.id, version: DEFAULT_TREE_MANIFEST.version}).toEqual(
      DEFAULT_TREE_MANIFEST,
    );
  });

  it('passes the same canonical validator with the clone result', () => {
    const clone = cloneTreeManifest(source(), IDENTITY);

    expect(() => parseTreeTemplateManifest(structuredClone(clone))).not.toThrow();
    expect(parseTreeTemplateManifest(structuredClone(clone))).toEqual(clone);
  });

  it('works from the owner-only migration built-in too', () => {
    const clone = cloneTreeManifest(
      structuredClone(OWNER_ONLY_MIGRATION_TREE_MANIFEST),
      IDENTITY,
    );

    expect(Object.keys(clone.acl)).toEqual(['owner']);
    expect({...clone, id: OWNER_ONLY_MIGRATION_TREE_MANIFEST.id, version: OWNER_ONLY_MIGRATION_TREE_MANIFEST.version}).toEqual(
      OWNER_ONLY_MIGRATION_TREE_MANIFEST,
    );
  });

  it('is a deep copy: editing the clone never changes the source', () => {
    const original = source();
    const clone = cloneTreeManifest(original, IDENTITY);

    clone.acl.owner!.capabilities.pop();
    clone.acl.viewer!.capabilities.push('comment');
    clone.tree.root.children.push({
      key: 'added',
      type: 'document',
      label: {en: 'Added'},
      authoring: {presence: 'optional', initial: 'included'},
      children: [],
    });
    clone.sectionTypes.document!.label = {en: 'Renamed type'};

    expect(clone.acl.owner!.capabilities).not.toEqual([
      ...OWNER_CAPABILITIES,
    ]);
    expect(original.acl.owner!.capabilities).toEqual([...OWNER_CAPABILITIES]);
    expect(original.acl.viewer!.capabilities).toEqual(['read']);
    expect(original.tree.root.children).toEqual([]);
    expect(original.sectionTypes.document!.label).toEqual({en: 'Section'});
  });

  it('is a deep copy: editing the source never changes an existing clone', () => {
    const original = source();
    const clone = cloneTreeManifest(original, IDENTITY);
    const snapshot = structuredClone(clone);

    original.acl.editor!.capabilities.push('review');
    original.tree.root.label = {en: 'Changed later'};
    delete (original.sectionTypes as Record<string, unknown>).document;

    expect(clone).toEqual(snapshot);
  });

  it('keeps sibling clones independent when one is edited', () => {
    const original = source();
    const first = cloneTreeManifest(original, IDENTITY);
    const second = cloneTreeManifest(original, {
      id: 'acme/sibling-tree',
      version: '1.0.0',
    });

    first.acl.owner!.label = {en: 'First owner'};
    first.authoring.removal = 'forbid';

    expect(second.acl.owner!.label).toEqual({en: 'Owner'});
    expect(second.authoring.removal).toBe('subtree');
    expect(original.acl.owner!.label).toEqual({en: 'Owner'});
  });

  it('gives every clone its own self-hash bound to the new identity', () => {
    const original = source();
    const clone = cloneTreeManifest(original, IDENTITY);
    const sibling = cloneTreeManifest(original, {
      id: 'acme/sibling-tree',
      version: '2.0.0',
    });

    expect(templateManifestHash(clone)).not.toBe(
      templateManifestHash(original),
    );
    expect(templateManifestHash(clone)).not.toBe(
      templateManifestHash(sibling),
    );

    const hashBefore = templateManifestHash(original);
    const edited = structuredClone(clone);
    edited.acl.editor!.capabilities.push('review');
    expect(templateManifestHash(edited)).not.toBe(templateManifestHash(clone));
    expect(templateManifestHash(original)).toBe(hashBefore);
  });

  it('is unaffected by a later default publication', () => {
    const early = cloneTreeManifest(source(), IDENTITY);
    const earlySnapshot = structuredClone(early);
    const earlyHash = templateManifestHash(early);

    // A later default publication is a brand-new immutable manifest version;
    // it shares no value with the earlier clone.
    const nextDefault = cloneTreeManifest(source(), {
      id: DEFAULT_TREE_MANIFEST.id,
      version: '1.1.0',
    });
    nextDefault.acl.editor!.capabilities.push('review');
    expect(templateManifestHash(nextDefault)).not.toBe(earlyHash);

    expect(early).toEqual(earlySnapshot);
    expect(templateManifestHash(early)).toBe(earlyHash);
  });

  it('is deterministic: cloning twice yields equal manifests and hashes', () => {
    const original = source();
    const first = cloneTreeManifest(original, IDENTITY);
    const second = cloneTreeManifest(original, IDENTITY);

    expect(first).toEqual(second);
    expect(templateManifestHash(first)).toBe(templateManifestHash(second));
    expect(first).not.toBe(original);
  });

  it('stores no source pointer or lineage of any kind', () => {
    const clone = cloneTreeManifest(source(), IDENTITY);

    expect(Object.keys(clone).sort()).toEqual(
      Object.keys(DEFAULT_TREE_MANIFEST).sort(),
    );
    expect(Object.keys(clone.tree.root).sort()).toEqual(
      Object.keys(DEFAULT_TREE_MANIFEST.tree.root).sort(),
    );
    const serialized = JSON.stringify(clone);
    for (const banned of [
      '"extends"',
      '"source"',
      '"lineage"',
      '"subscription"',
      '"parent"',
      'flowdoc/default-tree',
    ]) {
      expect(serialized).not.toContain(banned);
    }
  });

  it('rejects cloning onto the exact source identity', () => {
    const original = source();
    expect(() =>
      cloneTreeManifest(original, {
        id: original.id,
        version: original.version,
      }),
    ).toThrow(/identity/);
  });

  it.each([
    {id: '', version: '1.0.0'},
    {id: '   ', version: '1.0.0'},
    {id: 'acme/copied-tree', version: 'latest'},
    {id: 'acme/copied-tree', version: '*'},
    {id: 'acme/copied-tree', version: '1.x'},
    {id: 'acme/copied-tree', version: '^1.0.0'},
    {id: 'acme/copied-tree', version: '1.0.0-beta'},
    {id: 'acme/copied-tree', version: '1.0'},
  ])('rejects the invalid clone identity %j', (identity) => {
    expect(() => cloneTreeManifest(source(), identity)).toThrow(
      TemplateValidationError,
    );
  });

  it.each(['extends', 'source', 'lineage', 'subscription'])(
    'fails Task 1 validation when the clone carries the %s field',
    (field) => {
      const hostile = structuredClone(
        DEFAULT_TREE_MANIFEST,
      ) as unknown as Record<string, unknown>;
      hostile[field] = 'flowdoc/default-tree';

      const rejection: TemplateValidationError = (() => {
        try {
          parseTreeTemplateManifest(hostile);
        } catch (error) {
          expect(error).toBeInstanceOf(TemplateValidationError);
          return error as TemplateValidationError;
        }
        throw new Error('expected tree manifest validation to fail');
      })();
      expect(rejection.message).toContain('unknown field');
    },
  );

  it('cannot produce a clone from a manifest that secretly carries lineage', () => {
    const hostile = structuredClone(
      DEFAULT_TREE_MANIFEST,
    ) as unknown as TreeTemplateManifest;
    (hostile as unknown as Record<string, unknown>).extends =
      'flowdoc/default-tree';

    expect(() => cloneTreeManifest(hostile, IDENTITY)).toThrow(
      TemplateValidationError,
    );
  });
});
