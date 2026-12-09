/**
 * Built-in schema-1 tree templates and the exact configured default-tree
 * identity.
 *
 * Two built-ins ship in the code: `flowdoc/blank-tree@1.0.0`, the deployment
 * default with no workflow or review gating, and the structured
 * `flowdoc/default-tree@1.0.0` starter with a required overview section and a
 * blocking check. Both are complete standalone manifests published
 * deployment-scoped at startup, idempotently, after migrations and before any
 * creation traffic can name them.
 *
 * `env.ts` parses `FLOWDOC_DEFAULT_TREE_TEMPLATE` through
 * `readDefaultTreeTemplate`, so this module must stay importable from `env.ts`
 * without pulling in the data-access layer: the database helpers therefore
 * import `./db.js` lazily.
 */
import type {Queryable} from './db.js';
import {
  parseTreeTemplateManifest,
  type TreeAuthoringPolicy,
  type TreeTemplateManifest,
} from './tree-manifest.js';
import type {TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

/** Identity of the built-in blank tree used when no default is configured. */
export const BLANK_TREE = {
  id: 'flowdoc/blank-tree',
  version: '1.0.0',
} as const;

/** The deployment default is the blank tree. */
export const BUILT_IN_DEFAULT_TREE = BLANK_TREE;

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

const BASELINE_AUTHORING: TreeAuthoringPolicy = {
  presence: 'optional',
  removal: 'subtree',
  addChildren: 'any',
  minChildren: 0,
  maxChildren: null,
  renamable: true,
  movable: {reorder: true, reparent: true},
};

const ROOT_AUTHORING: TreeAuthoringPolicy = {
  presence: 'required',
  removal: 'forbid',
  addChildren: 'any',
  minChildren: 0,
  maxChildren: null,
  renamable: true,
  movable: {reorder: false, reparent: false},
};

const ACL = {
  owner: {label: {en: 'Owner'}, capabilities: [...OWNER_CAPABILITIES]},
  editor: {label: {en: 'Editor'}, capabilities: ['read', 'comment', 'edit']},
  viewer: {label: {en: 'Viewer'}, capabilities: ['read']},
  commenter: {label: {en: 'Commenter'}, capabilities: ['read', 'comment']},
  reviewer: {
    label: {en: 'Reviewer'},
    capabilities: ['read', 'comment', 'review'],
  },
} as const;

const RAW_BLANK_TREE_MANIFEST = {
  schema: 1,
  kind: 'tree',
  id: BLANK_TREE.id,
  version: BLANK_TREE.version,
  defaultLocale: 'en',
  label: {en: 'Blank tree'},
  acl: ACL,
  authoring: BASELINE_AUTHORING,
  sectionTypes: {
    section: {
      label: {en: 'Section'},
      content: {kind: 'document'},
      blocks: [],
      checks: [],
      review: 'none',
    },
  },
  tree: {
    root: {
      key: 'root',
      type: 'section',
      label: {en: 'Tree'},
      authoring: ROOT_AUTHORING,
      children: [],
    },
  },
} as const;

const RAW_DEFAULT_TREE_MANIFEST = {
  schema: 1,
  kind: 'tree',
  id: 'flowdoc/default-tree',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Default tree'},
  acl: ACL,
  authoring: BASELINE_AUTHORING,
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
          instructions: {en: 'Summarize the work in a short paragraph.'},
        },
      ],
      checks: [
        {
          id: 'summary_filled',
          kind: 'block_filled',
          block: 'summary',
          message: 'The summary must be filled in before submission.',
        },
      ],
      review: 'required',
    },
    details: {
      label: {en: 'Details'},
      content: {kind: 'document'},
      blocks: [
        {
          key: 'items',
          type: 'table',
          label: {en: 'Items'},
          required: true,
          instructions: {en: 'List at least one item and its owner.'},
          table: {columns: ['Item', 'Owner']},
        },
      ],
      checks: [
        {
          id: 'items_min_rows',
          kind: 'table_min_rows',
          block: 'items',
          min: 1,
          message: 'Add at least one item.',
        },
      ],
      review: 'optional',
    },
  },
  tree: {
    root: {
      key: 'root',
      type: 'overview',
      label: {en: 'Tree'},
      authoring: {
        presence: 'required',
        removal: 'forbid',
        addChildren: ['details'],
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
} as const;

/** The built-in blank tree, fully explicit and standalone-validated. */
export const BLANK_TREE_MANIFEST: TreeTemplateManifest =
  parseTreeTemplateManifest(structuredClone(RAW_BLANK_TREE_MANIFEST));

/** The built-in structured starter, fully explicit and standalone-validated. */
export const DEFAULT_TREE_MANIFEST: TreeTemplateManifest =
  parseTreeTemplateManifest(structuredClone(RAW_DEFAULT_TREE_MANIFEST));

/**
 * Deprecated aliases kept only while the schema-3 migration stack still
 * compiles. Task 6 deletes both the stack and these exports.
 */
export const OWNER_ONLY_MIGRATION_TREE = BLANK_TREE;
export const OWNER_ONLY_MIGRATION_TREE_MANIFEST = BLANK_TREE_MANIFEST;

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
 * Unset (or blank) configuration is exactly `flowdoc/blank-tree@1.0.0`. A
 * set-but-invalid value throws: malformed JSON, missing or extra keys, blank
 * ids, and any version that is not exact SemVer. There is no fallback and no
 * `latest` resolution anywhere.
 */
export function readDefaultTreeTemplate(value?: string): TreeTemplateRef {
  if (value === undefined || value.trim() === '') {
    return {id: BLANK_TREE.id, version: BLANK_TREE.version};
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
 * An existing row that is not exactly the built-in fails instead of being
 * replaced, so a tampered built-in stops startup rather than being silently
 * swapped.
 */
export async function ensureBuiltInTreeTemplates(): Promise<{
  blankTree: TemplateRecord;
  defaultTree: TemplateRecord;
  /** @deprecated Compatibility for the schema-3 migration stack deleted in Task 6. */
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
      record.manifestHash !== templateManifestHash(builtIn) ||
      templateManifestHash(record.manifest) !== record.manifestHash
    ) {
      throw new TemplateVersionExists(builtIn.id, builtIn.version);
    }
  };
  const blankTree = await publishTemplate({
    manifest: BLANK_TREE_MANIFEST,
    scope: 'deployment',
  });
  verifyBuiltInRow(BLANK_TREE_MANIFEST, blankTree);
  const defaultTree = await publishTemplate({
    manifest: DEFAULT_TREE_MANIFEST,
    scope: 'deployment',
  });
  verifyBuiltInRow(DEFAULT_TREE_MANIFEST, defaultTree);
  return {blankTree, defaultTree, ownerOnlyMigrationTree: blankTree};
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
 * deployment-visible `schema: 1`, `kind: "tree"` row whose stored manifest
 * still hashes to its stored canonical hash and passes validation with a
 * matching identity. Any failure fails closed; there is no fallback.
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
    !isPlainObject(stored) ||
    stored.schema !== 1 ||
    stored.kind !== 'tree'
  ) {
    throw new DefaultTreeTemplateUnavailable(
      input.ref,
      'the row is not a schema-1 kind tree template',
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
