import {parseManifestBlocks, parseManifestChecks} from './block-manifest.js';
import {
  TemplateValidationError,
  type LocalizedText,
  type TemplateBlock,
  type TemplateCheck,
} from './types.js';
import {resolveWorkflow} from './workflow.js';

export type TreeCapability =
  | 'read'
  | 'comment'
  | 'edit'
  | 'review'
  | 'manage_tree';

export type TreeAuthoringPolicy = {
  presence: 'required' | 'optional';
  removal: 'subtree' | 'promote' | 'forbid';
  addChildren: 'any' | 'none' | string[];
  minChildren: number;
  maxChildren: number | null;
  renamable: boolean;
  movable: {reorder: boolean; reparent: boolean};
};

export type TreePlacementAuthoringPolicy = Partial<TreeAuthoringPolicy> & {
  initial?: 'included' | 'omitted';
};

export type TreeSectionReview = 'required' | 'optional' | 'none';

export type TreeContentDescriptor =
  | {kind: 'document'; template?: {id: string; version: string}}
  | {
      kind: 'host';
      hostType: string;
      hostConfig: Record<string, unknown>;
      hostRoleExpectations?: {read?: string[]; edit?: string[]};
    };

export type TreeTemplateRole = {
  label: LocalizedText;
  capabilities: TreeCapability[];
};

export type TreeSectionType = {
  label: LocalizedText;
  instructions?: LocalizedText;
  content: TreeContentDescriptor;
  blocks?: TemplateBlock[];
  checks?: TemplateCheck[];
  lockOverrideRoles?: string[];
  review?: TreeSectionReview;
  hostTypes?: string[];
  authoring?: Partial<TreeAuthoringPolicy>;
  /** A complete same-manifest capability map, never a grant delta. */
  acl?: Record<string, TreeCapability[]>;
};

export type TreePlacement = {
  key: string;
  type: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Retained for the not-yet-deleted schema-3 stack; the v1 parser rejects it. */
  content?: TreeContentDescriptor;
  authoring?: TreePlacementAuthoringPolicy;
  acl?: Record<string, TreeCapability[]>;
  children: TreePlacement[];
};

export type TreeWorkflowRef = {id: string; version: number};

export type TreeTemplateManifest = {
  /** Widened while the schema-3 stack is still present; the parser emits 1. */
  schema: 1 | 3;
  kind: 'tree';
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  acl: Record<string, TreeTemplateRole>;
  authoring: TreeAuthoringPolicy;
  workflow?: TreeWorkflowRef;
  sectionTypes: Record<string, TreeSectionType>;
  /** Retained for the not-yet-deleted schema-3 stack; the v1 parser rejects it. */
  legacyMigration?: {rootPlacement: string; sectionType: string};
  tree: {root: TreePlacement};
};

export type TreeHostRegistry = {
  has(hostType: string): boolean;
  validateConfig(hostType: string, config: unknown): void;
};

export const DENY_ALL_TREE_HOSTS: TreeHostRegistry = {
  has: () => false,
  validateConfig: () => {},
};

const MAX_TREE_DEPTH = 16;
const MAX_TREE_SECTION_TYPES = 32;
const MAX_TREE_PLACEMENTS = 128;
const MAX_TREE_ACL_ROLES = 50;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_LABEL_BYTES = 256;
const MAX_INSTRUCTION_BYTES = 4 * 1024;
const MAX_HOST_CONFIG_BYTES = 16 * 1024;
const MAX_HOST_CONFIG_DEPTH = 8;

const ROOT_FIELDS = new Set([
  'schema',
  'kind',
  'id',
  'version',
  'defaultLocale',
  'label',
  'instructions',
  'acl',
  'authoring',
  'workflow',
  'sectionTypes',
  'tree',
]);
const TYPE_FIELDS = new Set([
  'label',
  'instructions',
  'content',
  'hostTypes',
  'authoring',
  'acl',
  'blocks',
  'checks',
  'lockOverrideRoles',
  'review',
]);
const PLACEMENT_FIELDS = new Set([
  'key',
  'type',
  'label',
  'instructions',
  'authoring',
  'acl',
  'children',
]);
const POLICY_FIELDS = new Set([
  'presence',
  'removal',
  'addChildren',
  'minChildren',
  'maxChildren',
  'renamable',
  'movable',
]);
const DOCUMENT_CONTENT_FIELDS = new Set(['kind']);
const HOST_CONTENT_FIELDS = new Set([
  'kind',
  'hostType',
  'hostConfig',
  'hostRoleExpectations',
]);
const WORKFLOW_FIELDS = new Set(['id', 'version']);
const KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const CAPABILITIES: readonly TreeCapability[] = [
  'read',
  'comment',
  'edit',
  'review',
  'manage_tree',
];
const CAPABILITY_SET: ReadonlySet<string> = new Set(CAPABILITIES);
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CREDENTIAL_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|auth|authorization|cookie|credential|password|secret|session|signature|token)(?:$|[_-])|(?:api[_-]?key|authorization|credential|password|secret|signature|token)$/i;

function fail(path: string, message: string): never {
  throw new TemplateValidationError(path, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function childPath(path: string, key: string): string {
  return path === '$' ? `$.${key}` : `${path}.${key}`;
}

function indexPath(path: string, index: number): string {
  return `${path}[${index}]`;
}

function assertKnownFields(
  value: Record<string, unknown>,
  fields: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!fields.has(key)) fail(childPath(path, key), 'unknown field');
  }
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n').normalize('NFC');
}

function readString(
  value: unknown,
  path: string,
  label: string,
  options: {allowEmpty?: boolean; controls?: boolean} = {},
): string {
  if (typeof value !== 'string' || (!options.allowEmpty && value.trim() === '')) {
    fail(path, `${label} must be ${options.allowEmpty ? 'a string' : 'a non-empty string'}`);
  }
  if (options.controls !== false && CONTROL_RE.test(value)) {
    fail(path, `${label} must not contain control characters`);
  }
  return normalizeText(value);
}

function readKey(value: unknown, path: string, label: string): string {
  const key = readString(value, path, label);
  if (!KEY_RE.test(key)) fail(path, `${label} must be a 1-64 character slug`);
  return key;
}

function readId(value: unknown, path: string): string {
  const id = readString(value, path, 'template id');
  if (id.length > 256) fail(path, 'template id is too long');
  return id;
}

function readVersion(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SEMVER_RE.test(value)) {
    fail(path, 'version must be exact SemVer MAJOR.MINOR.PATCH');
  }
  return value;
}

function parseLocalizedText(
  value: unknown,
  path: string,
  kind: 'label' | 'instructions',
): LocalizedText {
  const limit = kind === 'label' ? MAX_LABEL_BYTES : MAX_INSTRUCTION_BYTES;
  const read = (entry: unknown, entryPath: string) => {
    const text = readString(entry, entryPath, kind);
    if (Buffer.byteLength(text, 'utf8') > limit) {
      fail(entryPath, `${kind} exceeds ${limit} normalized UTF-8 bytes`);
    }
    return text;
  };
  if (typeof value === 'string') return read(value, path);
  if (!isPlainObject(value)) {
    fail(path, `${kind} must be a string or an en/ar object`);
  }
  const localized: {en?: string; ar?: string} = {};
  for (const locale of Object.keys(value)) {
    if (locale !== 'en' && locale !== 'ar') {
      fail(childPath(path, locale), 'unknown locale; only en and ar are supported');
    }
  }
  for (const locale of ['en', 'ar'] as const) {
    if (value[locale] !== undefined) {
      localized[locale] = read(value[locale], childPath(path, locale));
    }
  }
  if (localized.en === undefined && localized.ar === undefined) {
    fail(path, `${kind} must provide en or ar`);
  }
  return localized;
}

function normalizedJson(value: unknown, path: string): string {
  try {
    const result = JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry === 'string') return normalizeText(entry);
      if (isPlainObject(entry)) {
        const normalized: Record<string, unknown> = Object.create(null) as Record<
          string,
          unknown
        >;
        for (const key of Object.keys(entry)) {
          normalized[normalizeText(key)] = entry[key];
        }
        return normalized;
      }
      return entry;
    });
    if (result === undefined) fail(path, 'manifest must be JSON-serializable');
    return result;
  } catch {
    fail(path, 'manifest contains a cycle or a non-JSON value');
  }
}

function assertNormalizedSize(value: unknown, path: string, limit: number): void {
  if (Buffer.byteLength(normalizedJson(value, path), 'utf8') > limit) {
    fail(path, `normalized JSON exceeds ${limit} UTF-8 bytes`);
  }
}

function assertHostConfigDepth(value: unknown, path: string): void {
  const pending: Array<{value: unknown; path: string; depth: number}> = [
    {value, path, depth: 1},
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const entry = current.value;
    if (Array.isArray(entry)) {
      if (current.depth > MAX_HOST_CONFIG_DEPTH) {
        fail(path, `host configuration exceeds depth ${MAX_HOST_CONFIG_DEPTH}`);
      }
      for (const [index, item] of entry.entries()) {
        pending.push({
          value: item,
          path: indexPath(current.path, index),
          depth: current.depth + 1,
        });
      }
      continue;
    }
    if (isPlainObject(entry)) {
      if (current.depth > MAX_HOST_CONFIG_DEPTH) {
        fail(path, `host configuration exceeds depth ${MAX_HOST_CONFIG_DEPTH}`);
      }
      for (const key of Object.keys(entry)) {
        const keyPath = childPath(current.path, key);
        if (CONTROL_RE.test(key)) fail(keyPath, 'invalid control character in key');
        if (CREDENTIAL_KEY_RE.test(key)) {
          fail(keyPath, 'credential-like host configuration fields are forbidden');
        }
        const field = entry[key];
        if (/ref(?:erence)?$/i.test(key)) {
          if (typeof field !== 'string' || !REF_RE.test(field)) {
            fail(keyPath, 'host references must be 1-64 base64url characters');
          }
        }
        pending.push({
          value: field,
          path: keyPath,
          depth: current.depth + 1,
        });
      }
      continue;
    }
    if (typeof entry === 'string') {
      if (CONTROL_RE.test(entry)) {
        fail(current.path, 'host configuration strings must not contain controls');
      }
      continue;
    }
    if (
      entry !== null &&
      typeof entry !== 'boolean' &&
      !(typeof entry === 'number' && Number.isFinite(entry))
    ) {
      fail(current.path, 'host configuration must contain only JSON values');
    }
  }
}

function normalizeHostConfig(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, 'host configuration must be an object');
  assertNormalizedSize(value, path, MAX_HOST_CONFIG_BYTES);
  assertHostConfigDepth(value, path);
  return JSON.parse(normalizedJson(value, path)) as Record<string, unknown>;
}

function parseHostRoleExpectations(
  value: unknown,
  path: string,
): {read?: string[]; edit?: string[]} | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail(path, 'host role expectations must be an object');
  const result: {read?: string[]; edit?: string[]} = {};
  for (const key of Object.keys(value)) {
    if (key !== 'read' && key !== 'edit') fail(childPath(path, key), 'unknown field');
  }
  for (const key of ['read', 'edit'] as const) {
    const entries = value[key];
    if (entries === undefined) continue;
    const entryPath = childPath(path, key);
    if (!Array.isArray(entries)) fail(entryPath, 'host roles must be an array');
    const seen = new Set<string>();
    result[key] = entries.map((entry, index) => {
      const itemPath = indexPath(entryPath, index);
      const role = readString(entry, itemPath, 'host role');
      if (role.length > 256 || seen.has(role)) {
        fail(itemPath, 'host roles must be unique and at most 256 characters');
      }
      seen.add(role);
      return role;
    });
  }
  return result;
}

function parseContent(value: unknown, path: string): TreeContentDescriptor {
  if (!isPlainObject(value)) fail(path, 'content descriptor must be an object');
  if (value.kind === 'document') {
    assertKnownFields(value, DOCUMENT_CONTENT_FIELDS, path);
    return {kind: 'document'};
  }
  if (value.kind === 'host') {
    assertKnownFields(value, HOST_CONTENT_FIELDS, path);
    const hostType = readString(
      value.hostType,
      childPath(path, 'hostType'),
      'host type',
    );
    if (hostType.length > 64) fail(childPath(path, 'hostType'), 'host type is too long');
    const hostConfig = normalizeHostConfig(
      value.hostConfig,
      childPath(path, 'hostConfig'),
    );
    const hostRoleExpectations = parseHostRoleExpectations(
      value.hostRoleExpectations,
      childPath(path, 'hostRoleExpectations'),
    );
    return {
      kind: 'host',
      hostType,
      hostConfig,
      ...(hostRoleExpectations === undefined ? {} : {hostRoleExpectations}),
    };
  }
  fail(childPath(path, 'kind'), 'content kind must be document or host');
}

function parseWorkflow(value: unknown): TreeWorkflowRef {
  const path = '$.workflow';
  if (!isPlainObject(value)) fail(path, 'workflow must be an object');
  assertKnownFields(value, WORKFLOW_FIELDS, path);
  const id = readString(value.id, childPath(path, 'id'), 'workflow id');
  if (
    typeof value.version !== 'number' ||
    !Number.isInteger(value.version) ||
    value.version < 1
  ) {
    fail(childPath(path, 'version'), 'workflow.version must be a positive integer');
  }
  const version = value.version;
  if (resolveWorkflow(id, version) === null) {
    fail(path, `unknown workflow "${id}" version ${version}`);
  }
  return {id, version};
}

function parseReview(
  value: unknown,
  path: string,
  content: TreeContentDescriptor,
  hasWorkflow: boolean,
): TreeSectionReview {
  let review: TreeSectionReview | undefined;
  if (value !== undefined) {
    if (value !== 'required' && value !== 'optional' && value !== 'none') {
      fail(path, 'review must be required, optional, or none');
    }
    review = value;
  }
  if (content.kind === 'host') {
    if (review === 'required' || review === 'optional') {
      fail(path, 'host section review must be none');
    }
    return 'none';
  }
  if (!hasWorkflow) {
    if (review === 'required' || review === 'optional') {
      fail(path, 'section review requires a workflow');
    }
    return 'none';
  }
  return review ?? 'required';
}

function parseLockOverrideRoles(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(path, 'lockOverrideRoles must be an array of role keys');
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const entryPath = indexPath(path, index);
    const role = readKey(entry, entryPath, 'lock override role');
    if (seen.has(role)) fail(entryPath, 'duplicate lock override role');
    seen.add(role);
    return role;
  });
}

type RawSectionType = {
  value: TreeSectionType;
  raw: Record<string, unknown>;
  path: string;
};

function parseHostTypes(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) fail(path, 'hostTypes must be an array');
  if (value.length > MAX_TREE_SECTION_TYPES) fail(path, 'too many host types');
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const entryPath = indexPath(path, index);
    const hostType = readString(entry, entryPath, 'host type');
    if (hostType.length > 64 || seen.has(hostType)) {
      fail(entryPath, 'host types must be unique and at most 64 characters');
    }
    seen.add(hostType);
    return hostType;
  });
}

function parseSectionTypes(
  value: unknown,
  hasWorkflow: boolean,
): Map<string, RawSectionType> {
  if (!isPlainObject(value)) fail('$.sectionTypes', 'sectionTypes must be an object');
  const keys = Object.keys(value);
  if (keys.length === 0) fail('$.sectionTypes', 'at least one section type is required');
  if (keys.length > MAX_TREE_SECTION_TYPES) {
    fail('$.sectionTypes', `at most ${MAX_TREE_SECTION_TYPES} section types are allowed`);
  }
  const result = new Map<string, RawSectionType>();
  for (const key of keys) {
    const path = childPath('$.sectionTypes', key);
    readKey(key, path, 'section type key');
    const raw = value[key];
    if (!isPlainObject(raw)) fail(path, 'section type must be an object');
    assertKnownFields(raw, TYPE_FIELDS, path);
    const content = parseContent(raw.content, childPath(path, 'content'));
    const blocks = parseManifestBlocks(raw.blocks, childPath(path, 'blocks'));
    const checks = parseManifestChecks(
      raw.checks,
      childPath(path, 'checks'),
      new Set(blocks.map((block) => block.key)),
    );
    const parsed: TreeSectionType = {
      label: parseLocalizedText(raw.label, childPath(path, 'label'), 'label'),
      ...(raw.instructions === undefined
        ? {}
        : {
            instructions: parseLocalizedText(
              raw.instructions,
              childPath(path, 'instructions'),
              'instructions',
            ),
          }),
      content,
      blocks,
      checks,
      review: parseReview(raw.review, childPath(path, 'review'), content, hasWorkflow),
    };
    const lockOverrideRoles = parseLockOverrideRoles(
      raw.lockOverrideRoles,
      childPath(path, 'lockOverrideRoles'),
    );
    if (lockOverrideRoles !== undefined) parsed.lockOverrideRoles = lockOverrideRoles;
    const hostTypes = parseHostTypes(raw.hostTypes, childPath(path, 'hostTypes'));
    if (hostTypes !== undefined) parsed.hostTypes = hostTypes;
    if (content.kind === 'host' && hostTypes === undefined) {
      fail(childPath(path, 'hostTypes'), 'host types require an explicit allowlist');
    }
    if (content.kind === 'document' && hostTypes !== undefined) {
      fail(childPath(path, 'hostTypes'), 'hostTypes is valid only for host content');
    }
    result.set(key, {value: parsed, raw, path});
  }
  return result;
}

type PlacementNode = {
  key: string;
  type: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  raw: Record<string, unknown>;
  path: string;
  parent: PlacementNode | null;
  children: PlacementNode[];
};

function parsePlacement(
  value: unknown,
  path: string,
  parent: PlacementNode | null,
  ancestors: Set<object>,
  seenKeys: Map<string, string>,
  count: {value: number},
): PlacementNode {
  if (!isPlainObject(value)) fail(path, 'placement must be an object');
  if (ancestors.has(value)) fail(path, 'placement graph contains a cycle');
  if (count.value >= MAX_TREE_PLACEMENTS) {
    fail(parent?.path ?? path, `at most ${MAX_TREE_PLACEMENTS} placements are allowed`);
  }
  count.value += 1;
  const depth = countDepth(parent);
  if (depth > MAX_TREE_DEPTH) {
    fail(path, `placements exceed maximum depth ${MAX_TREE_DEPTH}`);
  }
  assertKnownFields(value, PLACEMENT_FIELDS, path);
  const key = readKey(value.key, childPath(path, 'key'), 'placement key');
  if (seenKeys.has(key)) fail(childPath(path, 'key'), 'duplicate placement key');
  seenKeys.set(key, path);
  const type = readKey(value.type, childPath(path, 'type'), 'placement type');
  const node: PlacementNode = {
    key,
    type,
    label: parseLocalizedText(value.label, childPath(path, 'label'), 'label'),
    ...(value.instructions === undefined
      ? {}
      : {
          instructions: parseLocalizedText(
            value.instructions,
            childPath(path, 'instructions'),
            'instructions',
          ),
        }),
    raw: value,
    path,
    parent,
    children: [],
  };
  const childrenPath = childPath(path, 'children');
  if (!Array.isArray(value.children)) fail(childrenPath, 'children must be an array');
  if (value.children.length > MAX_TREE_PLACEMENTS) {
    fail(path, `at most ${MAX_TREE_PLACEMENTS} placements are allowed`);
  }
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(value);
  for (const [index, child] of value.children.entries()) {
    node.children.push(
      parsePlacement(
        child,
        indexPath(childrenPath, index),
        node,
        nextAncestors,
        seenKeys,
        count,
      ),
    );
  }
  return node;
}

function countDepth(parent: PlacementNode | null): number {
  let depth = 1;
  let current = parent;
  while (current !== null) {
    depth += 1;
    current = current.parent;
  }
  return depth;
}

function parseMovable(
  value: unknown,
  path: string,
): {reorder: boolean; reparent: boolean} {
  if (!isPlainObject(value)) fail(path, 'movable must be an object');
  assertKnownFields(value, new Set(['reorder', 'reparent']), path);
  for (const field of ['reorder', 'reparent'] as const) {
    if (typeof value[field] !== 'boolean') {
      fail(childPath(path, field), `${field} must be a boolean`);
    }
  }
  return {reorder: value.reorder as boolean, reparent: value.reparent as boolean};
}

function parsePolicy(
  value: unknown,
  path: string,
  options: {complete: boolean; placement: boolean},
): TreePlacementAuthoringPolicy {
  if (value === undefined && !options.complete) return {};
  if (!isPlainObject(value)) fail(path, 'authoring policy must be an object');
  const fields = new Set(POLICY_FIELDS);
  if (options.placement) fields.add('initial');
  assertKnownFields(value, fields, path);
  if (options.complete) {
    for (const field of POLICY_FIELDS) {
      if (value[field] === undefined) fail(childPath(path, field), 'policy field is required');
    }
  }
  const result: TreePlacementAuthoringPolicy = {};
  if (value.presence !== undefined) {
    if (value.presence !== 'required' && value.presence !== 'optional') {
      fail(childPath(path, 'presence'), 'presence must be required or optional');
    }
    result.presence = value.presence;
  }
  if (value.initial !== undefined) {
    if (value.initial !== 'included' && value.initial !== 'omitted') {
      fail(childPath(path, 'initial'), 'initial must be included or omitted');
    }
    result.initial = value.initial;
  }
  if (value.removal !== undefined) {
    if (!['subtree', 'promote', 'forbid'].includes(value.removal as string)) {
      fail(childPath(path, 'removal'), 'invalid removal behavior');
    }
    result.removal = value.removal as TreeAuthoringPolicy['removal'];
  }
  if (value.addChildren !== undefined) {
    const addPath = childPath(path, 'addChildren');
    if (value.addChildren === 'any' || value.addChildren === 'none') {
      result.addChildren = value.addChildren;
    } else if (Array.isArray(value.addChildren)) {
      if (value.addChildren.length === 0 || value.addChildren.length > MAX_TREE_SECTION_TYPES) {
        fail(addPath, 'addChildren must be any, none, or a non-empty bounded type list');
      }
      const seen = new Set<string>();
      result.addChildren = value.addChildren.map((entry, index) => {
        const entryPath = indexPath(addPath, index);
        const key = readKey(entry, entryPath, 'section type key');
        if (seen.has(key)) fail(entryPath, 'duplicate section type');
        seen.add(key);
        return key;
      });
    } else {
      fail(addPath, 'addChildren must be any, none, or a section type list');
    }
  }
  for (const field of ['minChildren', 'maxChildren'] as const) {
    const entry = value[field];
    if (entry === undefined) continue;
    const fieldPath = childPath(path, field);
    if (field === 'maxChildren' && entry === null) {
      result.maxChildren = null;
      continue;
    }
    if (
      typeof entry !== 'number' ||
      !Number.isInteger(entry) ||
      entry < (field === 'minChildren' ? 0 : 1)
    ) {
      fail(fieldPath, `${field} has an invalid child count`);
    }
    result[field] = entry;
  }
  if (
    result.minChildren !== undefined &&
    result.maxChildren !== undefined &&
    result.maxChildren !== null &&
    result.minChildren > result.maxChildren
  ) {
    fail(childPath(path, 'minChildren'), 'minChildren must not exceed maxChildren');
  }
  if (value.renamable !== undefined) {
    if (typeof value.renamable !== 'boolean') {
      fail(childPath(path, 'renamable'), 'renamable must be a boolean');
    }
    result.renamable = value.renamable;
  }
  if (value.movable !== undefined) {
    result.movable = parseMovable(value.movable, childPath(path, 'movable'));
  }
  return result;
}

function completePolicy(
  baseline: TreeAuthoringPolicy,
  sourcePath: string,
  ...overrides: Array<Partial<TreeAuthoringPolicy> | undefined>
): TreeAuthoringPolicy {
  const merged = Object.assign({}, baseline, ...overrides) as TreeAuthoringPolicy;
  if (merged.maxChildren !== null && merged.minChildren > merged.maxChildren) {
    fail(childPath(sourcePath, 'minChildren'), 'effective minChildren must not exceed maxChildren');
  }
  return merged;
}

function parseTreeRoot(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) fail('$.tree', 'tree must be an object');
  assertKnownFields(value, new Set(['root']), '$.tree');
  if (!isPlainObject(value.root)) fail('$.tree.root', 'exactly one root placement is required');
  return value.root;
}

function addedTypes(policy: TreeAuthoringPolicy, allTypes: readonly string[]): string[] {
  if (policy.addChildren === 'none') return [];
  if (policy.addChildren === 'any') return [...allTypes];
  return policy.addChildren;
}

function validateAddTargets(
  policy: TreePlacementAuthoringPolicy,
  path: string,
  types: ReadonlyMap<string, RawSectionType>,
): void {
  if (!Array.isArray(policy.addChildren)) return;
  policy.addChildren.forEach((key, index) => {
    if (!types.has(key)) fail(indexPath(childPath(path, 'addChildren'), index), 'unknown section type');
  });
}

function validateRequiredTypeAdds(
  policy: TreeAuthoringPolicy,
  path: string,
  typePolicies: ReadonlyMap<string, TreeAuthoringPolicy>,
): void {
  if (!Array.isArray(policy.addChildren)) return;
  policy.addChildren.forEach((key, index) => {
    if (typePolicies.get(key)?.presence === 'required') {
      fail(indexPath(childPath(path, 'addChildren'), index), 'required types cannot be added by section type');
    }
  });
}

function parseCapabilities(
  value: unknown,
  path: string,
  allowManageTree = true,
): TreeCapability[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, 'capabilities must be a non-empty array');
  }
  const declared = new Set<TreeCapability>();
  value.forEach((entry, index) => {
    const entryPath = indexPath(path, index);
    if (entry === 'write') fail(entryPath, 'tree ACLs use edit, not document-policy write');
    if (typeof entry !== 'string' || !CAPABILITY_SET.has(entry)) {
      fail(entryPath, 'unknown tree capability');
    }
    const capability = entry as TreeCapability;
    if (!allowManageTree && capability === 'manage_tree') {
      fail(entryPath, 'manage_tree is reserved for owner');
    }
    if (declared.has(capability)) fail(entryPath, 'duplicate capability');
    declared.add(capability);
  });
  return CAPABILITIES.filter((entry) => declared.has(entry));
}

function assertOwnerAndRoles(
  acl: Readonly<Record<string, TreeCapability[]>>,
  path: string,
  roleLabelRequired: boolean,
): void {
  const owner = acl.owner;
  if (owner === undefined) fail(childPath(path, 'owner'), 'owner must be explicitly granted');
  if (CAPABILITIES.some((entry) => !owner.includes(entry))) {
    fail(
      roleLabelRequired
        ? childPath(path, 'owner.capabilities')
        : childPath(path, 'owner'),
      'owner requires every canonical capability',
    );
  }
  for (const [role, capabilities] of Object.entries(acl)) {
    if (role !== 'owner') {
      capabilities.forEach((capability, index) => {
        if (capability === 'manage_tree') {
          const rolePath = childPath(path, role);
          fail(
            roleLabelRequired
              ? indexPath(childPath(rolePath, 'capabilities'), index)
              : indexPath(rolePath, index),
            'manage_tree is reserved for owner',
          );
        }
      });
    }
  }
}

function parseTopAcl(value: unknown): Record<string, TreeTemplateRole> {
  if (!isPlainObject(value)) fail('$.acl', 'top-level ACL must be an object');
  const keys = Object.keys(value);
  if (keys.length === 0) fail('$.acl', 'ACL must declare owner');
  if (keys.length > MAX_TREE_ACL_ROLES) {
    fail('$.acl', `at most ${MAX_TREE_ACL_ROLES} ACL roles are allowed`);
  }
  const acl: Record<string, TreeTemplateRole> = {};
  for (const role of keys) {
    const path = childPath('$.acl', role);
    readKey(role, path, 'role key');
    const entry = value[role];
    if (!isPlainObject(entry)) fail(path, 'ACL role must be an object');
    assertKnownFields(entry, new Set(['label', 'capabilities']), path);
    acl[role] = {
      label: parseLocalizedText(entry.label, childPath(path, 'label'), 'label'),
      capabilities: parseCapabilities(
        entry.capabilities,
        childPath(path, 'capabilities'),
        role === 'owner',
      ),
    };
  }
  assertOwnerAndRoles(
    Object.fromEntries(Object.entries(acl).map(([key, role]) => [key, role.capabilities])),
    '$.acl',
    true,
  );
  return acl;
}

function parseAclOverride(
  value: unknown,
  path: string,
  declaredRoles: ReadonlySet<string>,
): Record<string, TreeCapability[]> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) fail(path, 'ACL override must be an object');
  const acl: Record<string, TreeCapability[]> = {};
  for (const role of Object.keys(value)) {
    const rolePath = childPath(path, role);
    if (!declaredRoles.has(role)) fail(rolePath, 'unknown top-level ACL role');
    acl[role] = parseCapabilities(value[role], rolePath, role === 'owner');
  }
  assertOwnerAndRoles(acl, path, false);
  return acl;
}

function validateLockOverrideRoles(
  type: RawSectionType,
  acl: Readonly<Record<string, TreeTemplateRole>>,
): void {
  const roles = type.value.lockOverrideRoles;
  if (roles === undefined) return;
  roles.forEach((role, index) => {
    const rolePath = indexPath(
      childPath(type.path, 'lockOverrideRoles'),
      index,
    );
    const declared = acl[role];
    if (declared === undefined) {
      fail(rolePath, `section type references unknown role "${role}"`);
    }
    if (!declared.capabilities.includes('edit')) {
      fail(rolePath, `role "${role}" cannot unlock without edit`);
    }
  });
}

function effectivePlacementPolicies(
  root: PlacementNode,
  baseline: TreeAuthoringPolicy,
  typePolicies: ReadonlyMap<string, TreeAuthoringPolicy>,
): Map<PlacementNode, TreeAuthoringPolicy> {
  const result = new Map<PlacementNode, TreeAuthoringPolicy>();
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const rawPolicy = parsePolicy(node.raw.authoring, childPath(node.path, 'authoring'), {
      complete: node.parent === null,
      placement: true,
    });
    const effective = completePolicy(
      baseline,
      childPath(node.path, 'authoring'),
      typePolicies.get(node.type),
      rawPolicy,
    );
    result.set(node, effective);
    if (node.parent === null) {
      if (effective.presence !== 'required') fail(childPath(node.path, 'authoring.presence'), 'root must be required');
      if (effective.removal !== 'forbid') fail(childPath(node.path, 'authoring.removal'), 'root removal must be forbid');
      if (effective.movable.reorder) fail(childPath(node.path, 'authoring.movable.reorder'), 'root cannot reorder');
      if (effective.movable.reparent) fail(childPath(node.path, 'authoring.movable.reparent'), 'root cannot reparent');
      if (rawPolicy.initial !== undefined) fail(childPath(node.path, 'authoring.initial'), 'required root cannot declare initial');
    } else if (effective.presence === 'required') {
      if (rawPolicy.initial !== undefined) fail(childPath(node.path, 'authoring.initial'), 'required placements cannot declare initial');
    } else if (rawPolicy.initial === undefined) {
      fail(childPath(node.path, 'authoring.initial'), 'optional static placements require initial');
    }
    if (node.parent !== null) {
      if (result.get(node.parent)?.presence === 'optional' && effective.presence === 'required') {
        fail(childPath(node.path, 'authoring.presence'), 'required placements cannot descend from optional placements');
      }
    }
    pending.push(...node.children);
  }
  return result;
}

function validateInitialSelections(
  root: PlacementNode,
  policies: ReadonlyMap<PlacementNode, TreeAuthoringPolicy>,
): void {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const policy = policies.get(node)!;
    let minimum = 0;
    let maximum = 0;
    for (const child of node.children) {
      const childPolicy = policies.get(child)!;
      if (childPolicy.presence === 'required' || child.raw.authoring === undefined) {
        minimum += 1;
        maximum += 1;
      } else {
        const authored = parsePolicy(child.raw.authoring, childPath(child.path, 'authoring'), {
          complete: false,
          placement: true,
        });
        if (authored.initial === 'included') minimum += 1;
        maximum += 1;
      }
    }
    if (minimum < policy.minChildren) {
      fail(childPath(node.path, 'authoring.minChildren'), 'an allowed initial selection violates minChildren');
    }
    if (policy.maxChildren !== null && maximum > policy.maxChildren) {
      fail(childPath(node.path, 'authoring.maxChildren'), 'an allowed initial selection violates maxChildren');
    }
    pending.push(...node.children);
  }
}

function assertReachableTypes(
  root: PlacementNode,
  types: ReadonlyMap<string, RawSectionType>,
  typePolicies: ReadonlyMap<string, TreeAuthoringPolicy>,
  placementPolicies: ReadonlyMap<PlacementNode, TreeAuthoringPolicy>,
): void {
  const allTypes = [...types.keys()];
  const reachable = new Set<string>();
  const typeDrivenQueue: string[] = [];
  const placementQueue: PlacementNode[] = [root];
  const processedPlacements = new Set<PlacementNode>();
  const processedTypeDriven = new Set<string>();
  const admitStatic = (key: string) => {
    reachable.add(key);
  };
  const admitTypeDriven = (key: string) => {
    if (typePolicies.get(key)?.presence === 'required') return;
    reachable.add(key);
    if (!processedTypeDriven.has(key)) typeDrivenQueue.push(key);
  };
  while (typeDrivenQueue.length > 0 || placementQueue.length > 0) {
    const node = placementQueue.shift();
    if (node !== undefined) {
      if (processedPlacements.has(node)) continue;
      processedPlacements.add(node);
      admitStatic(node.type);
      placementQueue.push(...node.children);
      for (const key of addedTypes(placementPolicies.get(node)!, allTypes)) {
        admitTypeDriven(key);
      }
    }
    const type = typeDrivenQueue.shift();
    if (type !== undefined && !processedTypeDriven.has(type)) {
      processedTypeDriven.add(type);
      for (const key of addedTypes(typePolicies.get(type)!, allTypes)) {
        admitTypeDriven(key);
      }
    }
  }
  for (const key of allTypes) {
    if (!reachable.has(key)) fail(childPath('$.sectionTypes', key), 'section type is unreachable');
  }
}

function validateHosts(
  types: ReadonlyMap<string, RawSectionType>,
  registry: TreeHostRegistry,
): void {
  const validate = (descriptor: TreeContentDescriptor, allowed: string[] | undefined, path: string) => {
    if (descriptor.kind !== 'host') return;
    if (!allowed?.includes(descriptor.hostType)) {
      fail(childPath(path, 'hostType'), 'host type is not in the section-type allowlist');
    }
    let known = false;
    try {
      known = registry.has(descriptor.hostType);
    } catch {
      fail(childPath(path, 'hostType'), 'trusted host registry rejected the host type');
    }
    if (!known) fail(childPath(path, 'hostType'), 'host type is not registered');
    try {
      registry.validateConfig(descriptor.hostType, descriptor.hostConfig);
    } catch {
      fail(childPath(path, 'hostConfig'), 'trusted host registry rejected the configuration');
    }
  };
  for (const type of types.values()) {
    validate(type.value.content, type.value.hostTypes, childPath(type.path, 'content'));
  }
}

function materializePlacement(
  node: PlacementNode,
  declaredRoles: ReadonlySet<string>,
): TreePlacement {
  const acl = parseAclOverride(node.raw.acl, childPath(node.path, 'acl'), declaredRoles);
  return {
    key: node.key,
    type: node.type,
    label: node.label,
    ...(node.instructions === undefined ? {} : {instructions: node.instructions}),
    ...(node.raw.authoring === undefined
      ? {}
      : {
          authoring: parsePolicy(node.raw.authoring, childPath(node.path, 'authoring'), {
            complete: node.parent === null,
            placement: true,
          }),
        }),
    ...(acl === undefined ? {} : {acl}),
    children: node.children.map((child) => materializePlacement(child, declaredRoles)),
  };
}

/** Validate and normalize one complete, standalone schema-1 tree manifest. */
export function parseTreeTemplateManifest(
  input: unknown,
  hostRegistry: TreeHostRegistry = DENY_ALL_TREE_HOSTS,
): TreeTemplateManifest {
  assertNormalizedSize(input, '$', MAX_MANIFEST_BYTES);
  if (!isPlainObject(input)) fail('$', 'manifest must be an object');
  if (input.schema !== 1) fail('$.schema', 'schema must be 1');
  if (input.kind !== 'tree') fail('$.kind', 'schema 1 requires kind tree');
  assertKnownFields(input, ROOT_FIELDS, '$');

  const id = readId(input.id, '$.id');
  const version = readVersion(input.version, '$.version');
  if (input.defaultLocale !== 'en' && input.defaultLocale !== 'ar') {
    fail('$.defaultLocale', 'defaultLocale must be en or ar');
  }
  const label = parseLocalizedText(input.label, '$.label', 'label');
  const instructions =
    input.instructions === undefined
      ? undefined
      : parseLocalizedText(input.instructions, '$.instructions', 'instructions');
  const workflow =
    input.workflow === undefined ? undefined : parseWorkflow(input.workflow);
  const types = parseSectionTypes(input.sectionTypes, workflow !== undefined);
  const root = parsePlacement(
    parseTreeRoot(input.tree),
    '$.tree.root',
    null,
    new Set(),
    new Map(),
    {value: 0},
  );
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (!types.has(node.type)) fail(childPath(node.path, 'type'), 'unknown section type');
    pending.push(...node.children);
  }

  const baseline = parsePolicy(input.authoring, '$.authoring', {
    complete: true,
    placement: false,
  }) as TreeAuthoringPolicy;
  validateAddTargets(baseline, '$.authoring', types);
  const typePolicies = new Map<string, TreeAuthoringPolicy>();
  for (const [key, type] of types) {
    const override = parsePolicy(type.raw.authoring, childPath(type.path, 'authoring'), {
      complete: false,
      placement: false,
    });
    validateAddTargets(override, type.path, types);
    typePolicies.set(
      key,
      completePolicy(baseline, childPath(type.path, 'authoring'), override),
    );
  }
  const placementPolicies = effectivePlacementPolicies(root, baseline, typePolicies);
  for (const [node, policy] of placementPolicies) {
    validateAddTargets(
      parsePolicy(node.raw.authoring, childPath(node.path, 'authoring'), {
        complete: node.parent === null,
        placement: true,
      }),
      node.path,
      types,
    );
    validateRequiredTypeAdds(policy, childPath(node.path, 'authoring'), typePolicies);
  }
  for (const [key, policy] of typePolicies) {
    validateRequiredTypeAdds(
      policy,
      childPath(childPath('$.sectionTypes', key), 'authoring'),
      typePolicies,
    );
  }
  assertReachableTypes(root, types, typePolicies, placementPolicies);
  // Validate every binary optional inclusion choice before interpreting ACLs.
  validateInitialSelections(root, placementPolicies);
  validateHosts(types, hostRegistry);

  // Security maps are deliberately read only after shape/graph/policy checks.
  const acl = parseTopAcl(input.acl);
  const declaredRoles = new Set(Object.keys(acl));
  for (const type of types.values()) {
    const override = parseAclOverride(
      type.raw.acl,
      childPath(type.path, 'acl'),
      declaredRoles,
    );
    if (override !== undefined) type.value.acl = override;
    validateLockOverrideRoles(type, acl);
    if (type.raw.authoring !== undefined) {
      type.value.authoring = parsePolicy(type.raw.authoring, childPath(type.path, 'authoring'), {
        complete: false,
        placement: false,
      });
    }
  }

  return {
    schema: 1,
    kind: 'tree',
    id,
    version,
    defaultLocale: input.defaultLocale,
    label,
    ...(instructions === undefined ? {} : {instructions}),
    acl,
    authoring: baseline,
    ...(workflow === undefined ? {} : {workflow}),
    sectionTypes: Object.fromEntries([...types].map(([key, type]) => [key, type.value])),
    tree: {root: materializePlacement(root, declaredRoles)},
  };
}
