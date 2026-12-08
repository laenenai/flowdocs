/**
 * Built-in schema-3 standalone tree templates and the exact configured
 * default-tree identity.
 *
 * Two built-ins ship in the code: the default tree a new instance uses when
 * no template is configured, and the owner-only migration target a legacy
 * tree adopts when the broad default would widen access. Both are complete
 * standalone manifests — canonical roles/capabilities, section types,
 * placements, authoring policy, and ACLs, with no hidden baseline in server
 * code — and are published deployment-scoped at startup, idempotently, after
 * migrations and before any creation or migration traffic can name them.
 *
 * `env.ts` parses `FLOWDOC_DEFAULT_TREE_TEMPLATE` through
 * `readDefaultTreeTemplate`, so this module must stay importable from `env.ts`
 * without pulling in the data-access layer: a static `./db.js` import would
 * close the cycle `env → default-tree → db → db-pool → env`, and whether the
 * pool reads an initialized `env` would depend on module entry order. The
 * database helpers therefore import `./db.js` lazily, and only they use it.
 */
import type {Queryable} from './db.js';
import {
  parseTreeTemplateManifest,
  type TreeTemplateManifest,
} from './tree-manifest.js';
import type {TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

/** Identity of the built-in default tree used when no default is configured. */
export const BUILT_IN_DEFAULT_TREE = {
  id: 'flowdoc/default-tree',
  version: '1.0.0',
} as const;

/**
 * Identity of the built-in owner-only legacy-migration target. The rejected
 * `flowdoc/owner-only-migration-template` alias is deliberately not it.
 */
export const OWNER_ONLY_MIGRATION_TREE = {
  id: 'flowdoc/owner-only-migration-tree',
  version: '1.0.0',
} as const;

/** A configured template identity: exact ID plus exact SemVer, never a range. */
export type TreeTemplateRef = {id: string; version: string};

/** An immutable resolved pin: identity plus the registry's canonical hash. */
export type TreeTemplatePin = TreeTemplateRef & {manifestHash: string};

const OWNER_CAPABILITIES = [
  'read',
  'comment',
  'edit',
  'review',
  'manage_tree',
] as const;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

// The complete conceptual baseline manifests. Every security-relevant field is
// explicit; parsing them through the canonical validator at module load both
// proves they are standalone-valid and yields the normalized stored form.
const RAW_DEFAULT_TREE_MANIFEST = {
  schema: 3,
  kind: 'tree',
  id: BUILT_IN_DEFAULT_TREE.id,
  version: BUILT_IN_DEFAULT_TREE.version,
  defaultLocale: 'en',
  label: {en: 'Default tree'},
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: [...OWNER_CAPABILITIES]},
    editor: {label: {en: 'Editor'}, capabilities: ['read', 'comment', 'edit']},
    viewer: {label: {en: 'Viewer'}, capabilities: ['read']},
    commenter: {label: {en: 'Commenter'}, capabilities: ['read', 'comment']},
    reviewer: {
      label: {en: 'Reviewer'},
      capabilities: ['read', 'comment', 'review'],
    },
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
    document: {label: {en: 'Section'}, content: {kind: 'document'}},
  },
  legacyMigration: {rootPlacement: 'root', sectionType: 'document'},
  tree: {
    root: {
      key: 'root',
      type: 'document',
      label: {en: 'Tree'},
      authoring: {
        presence: 'required',
        removal: 'forbid',
        addChildren: 'any',
        minChildren: 0,
        maxChildren: null,
        renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [],
    },
  },
} as const;

const RAW_OWNER_ONLY_MIGRATION_TREE_MANIFEST = {
  schema: 3,
  kind: 'tree',
  id: OWNER_ONLY_MIGRATION_TREE.id,
  version: OWNER_ONLY_MIGRATION_TREE.version,
  defaultLocale: 'en',
  label: {en: 'Owner-only migration tree'},
  instructions: {
    en: 'Legacy trees that cannot adopt the default without widening access are pinned to this owner-only template until an owner grant review expands access.',
  },
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: [...OWNER_CAPABILITIES]},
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
    document: {label: {en: 'Section'}, content: {kind: 'document'}},
  },
  legacyMigration: {rootPlacement: 'root', sectionType: 'document'},
  tree: {
    root: {
      key: 'root',
      type: 'document',
      label: {en: 'Tree'},
      authoring: {
        presence: 'required',
        removal: 'forbid',
        addChildren: 'any',
        minChildren: 0,
        maxChildren: null,
        renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [],
    },
  },
} as const;

/** The built-in default tree, fully explicit and standalone-validated. */
export const DEFAULT_TREE_MANIFEST: TreeTemplateManifest =
  parseTreeTemplateManifest(structuredClone(RAW_DEFAULT_TREE_MANIFEST));

/** The built-in owner-only migration tree, fully explicit and validated. */
export const OWNER_ONLY_MIGRATION_TREE_MANIFEST: TreeTemplateManifest =
  parseTreeTemplateManifest(
    structuredClone(RAW_OWNER_ONLY_MIGRATION_TREE_MANIFEST),
  );

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function invalidConfig(detail: string): never {
  throw new Error(
    `FLOWDOC_DEFAULT_TREE_TEMPLATE ${detail}; it must be exactly {"id":"<template id>","version":"<exact SemVer>"}`,
  );
}

/**
 * Parse `FLOWDOC_DEFAULT_TREE_TEMPLATE`.
 *
 * Unset (or blank) configuration is exactly the built-in
 * `flowdoc/default-tree@1.0.0`. A set-but-invalid value throws: malformed
 * JSON, missing or extra keys, blank ids, and any version that is not exact
 * SemVer — including ranges, `latest`, and wildcards. There is no secondary
 * fallback and no `latest` resolution anywhere.
 */
export function readDefaultTreeTemplate(value?: string): TreeTemplateRef {
  if (value === undefined || value.trim() === '') {
    return {
      id: BUILT_IN_DEFAULT_TREE.id,
      version: BUILT_IN_DEFAULT_TREE.version,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    invalidConfig('is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    invalidConfig('must be a JSON object');
  }
  if (
    Object.keys(parsed).length !== 2 ||
    parsed.id === undefined ||
    parsed.version === undefined
  ) {
    invalidConfig('must have exactly the two keys "id" and "version"');
  }
  const {id, version} = parsed as {id: unknown; version: unknown};
  if (typeof id !== 'string' || id.trim() === '') {
    invalidConfig('has a blank template id');
  }
  if (typeof version !== 'string' || !SEMVER_RE.test(version)) {
    invalidConfig(
      'has a version that is not exact SemVer MAJOR.MINOR.PATCH (never latest, a range, or a wildcard)',
    );
  }
  return {id, version};
}

/**
 * Publish both built-in tree templates, deployment-scoped and idempotently.
 *
 * Call after migrations and before creation or migration traffic.
 * Republishing an identical manifest is a no-op; an existing row that is not
 * exactly the built-in fails instead of being replaced, so a tampered
 * built-in — including the owner-only migration target, whose own hash is
 * always verified here — stops startup rather than being silently swapped.
 * The verification covers the stored manifest content itself, not only the
 * row's hash column: a row whose manifest was rewritten while its hash
 * column was left intact is caught the same way.
 */
export async function ensureBuiltInTreeTemplates(): Promise<{
  defaultTree: TemplateRecord;
  ownerOnlyMigrationTree: TemplateRecord;
}> {
  const {publishTemplate, TemplateVersionExists} = await import('./db.js');
  const verifyBuiltInRow = (
    builtIn: TreeTemplateManifest,
    record: TemplateRecord,
  ): void => {
    if (
      record.templateId !== builtIn.id ||
      record.version !== builtIn.version ||
      record.scope !== 'deployment' ||
      record.status !== 'published' ||
      record.schemaVersion !== 3 ||
      record.manifestHash !== templateManifestHash(builtIn) ||
      templateManifestHash(record.manifest) !== record.manifestHash
    ) {
      throw new TemplateVersionExists(builtIn.id, builtIn.version);
    }
  };
  const defaultTree = await publishTemplate({
    manifest: DEFAULT_TREE_MANIFEST,
    scope: 'deployment',
  });
  verifyBuiltInRow(DEFAULT_TREE_MANIFEST, defaultTree);
  const ownerOnlyMigrationTree = await publishTemplate({
    manifest: OWNER_ONLY_MIGRATION_TREE_MANIFEST,
    scope: 'deployment',
  });
  verifyBuiltInRow(OWNER_ONLY_MIGRATION_TREE_MANIFEST, ownerOnlyMigrationTree);
  return {defaultTree, ownerOnlyMigrationTree};
}

/** The configured default is not a usable exact published tree template. */
export class DefaultTreeTemplateUnavailable extends Error {
  readonly templateId: string;
  readonly version: string;

  constructor(ref: TreeTemplateRef, detail: string) {
    super(
      `Default tree template ${ref.id}@${ref.version} is unavailable: ${detail}`,
    );
    this.name = 'DefaultTreeTemplateUnavailable';
    this.templateId = ref.id;
    this.version = ref.version;
  }
}

/**
 * Verify the configured default independently: an exact published,
 * deployment-visible schema-3 `kind: "tree"` row whose stored manifest still
 * hashes to its stored canonical hash and passes standalone validation with
 * a matching identity.
 *
 * Any failure throws `DefaultTreeTemplateUnavailable`; callers fail closed
 * and never fall back to `latest`, another version, another manifest, or the
 * built-in. Runs on a transaction client when `db` is supplied.
 */
export async function verifyDefaultTreeTemplate(input: {
  ref: TreeTemplateRef;
  db?: Queryable;
}): Promise<TemplateRecord> {
  const {getExactTemplate} = await import('./db.js');
  const record = await getExactTemplate(input.ref.id, input.ref.version, {
    statuses: ['published'],
    db: input.db,
  });
  if (record === null) {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      'no published deployment-scoped row exists for this exact id and version',
    );
  }
  if (record.status !== 'published') {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      `the row status is ${record.status}, not published`,
    );
  }
  if (record.scope !== 'deployment') {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      'the row is bucket-scoped, not deployment-visible',
    );
  }
  const stored: unknown = record.manifest;
  if (
    record.schemaVersion !== 3 ||
    !isPlainObject(stored) ||
    stored.schema !== 3 ||
    stored.kind !== 'tree'
  ) {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      'the row is not a schema-3 kind tree template',
    );
  }
  if (templateManifestHash(record.manifest) !== record.manifestHash) {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      'the stored manifest hash does not match the canonical hash of the stored manifest',
    );
  }
  try {
    const manifest = parseTreeTemplateManifest(record.manifest);
    if (
      manifest.id !== record.templateId ||
      manifest.version !== record.version
    ) {
      throw new Error('manifest identity does not match the registry row');
    }
  } catch (error) {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      `the stored manifest fails standalone validation: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  return record;
}
