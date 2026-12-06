import {createHash} from 'node:crypto';

import {TemplateValidationError} from './types.js';
import type {
  CheckKind,
  CheckSeverity,
  LocalizedText,
  TemplateBlock,
  TemplateBlockType,
  TemplateCheck,
  TemplateManifest,
} from './types.js';

const ROOT_PATH = '$';
const MAX_BLOCKS = 64;
const MAX_CHECKS = 64;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;

const BLOCK_TYPES: ReadonlySet<string> = new Set([
  'heading',
  'paragraph',
  'bulleted-list',
  'numbered-list',
  'table',
]);

const CHECK_KINDS: ReadonlySet<string> = new Set([
  'block_present',
  'block_filled',
  'block_min_words',
  'table_min_rows',
  'table_required_cells',
]);

const LIST_TYPES: ReadonlySet<string> = new Set([
  'bulleted-list',
  'numbered-list',
]);

const ROOT_FIELDS: ReadonlySet<string> = new Set([
  'schema',
  'id',
  'version',
  'defaultLocale',
  'label',
  'instructions',
  'approval',
  'blocks',
  'checks',
]);

const APPROVAL_FIELDS: ReadonlySet<string> = new Set(['mode', 'role']);

const BLOCK_FIELDS: ReadonlySet<string> = new Set([
  'key',
  'type',
  'level',
  'label',
  'required',
  'instructions',
  'initialText',
  'initialItems',
  'table',
]);

const CHECK_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'kind',
  'block',
  'min',
  'columns',
  'message',
  'severity',
]);

const LOCALIZED_FIELDS: ReadonlySet<string> = new Set(['en', 'ar']);

function fail(path: string, message: string): never {
  throw new TemplateValidationError(path, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childPath(base: string, key: string): string {
  return base === ROOT_PATH ? `$.${key}` : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  noun = 'field',
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(childPath(path, key), `unknown ${noun} "${key}"`);
    }
  }
}

function readNonEmptyString(
  value: unknown,
  path: string,
  label: string,
): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(path, `${label} must be a non-empty string`);
  }
  return value;
}

function parseLocalizedText(value: unknown, path: string): LocalizedText {
  if (typeof value === 'string') {
    return readNonEmptyString(value, path, 'localized text');
  }
  if (!isPlainObject(value)) {
    fail(path, 'localized text must be a string or an object with en/ar keys');
  }

  assertKnownFields(value, LOCALIZED_FIELDS, path, 'locale');
  const localized: {en?: string; ar?: string} = {};
  let entries = 0;
  for (const locale of ['en', 'ar'] as const) {
    const text = value[locale];
    if (text === undefined) {
      continue;
    }
    localized[locale] = readNonEmptyString(text, childPath(path, locale), locale);
    entries += 1;
  }
  if (entries === 0) {
    fail(path, 'localized text must provide at least one of en or ar');
  }
  return localized;
}

function parseApproval(value: unknown): TemplateManifest['approval'] {
  const path = '$.approval';
  if (!isPlainObject(value)) {
    fail(path, 'approval must be an object');
  }
  assertKnownFields(value, APPROVAL_FIELDS, path);

  if (value.mode !== 'single') {
    fail(
      childPath(path, 'mode'),
      `unsupported approval mode "${String(value.mode)}"; only "single" is supported`,
    );
  }
  if (value.role !== 'reviewer') {
    fail(childPath(path, 'role'), 'approval.role must be "reviewer"');
  }
  return {mode: 'single', role: 'reviewer'};
}

function parseTable(value: unknown, path: string): {columns: string[]} {
  if (!isPlainObject(value)) {
    fail(path, 'table must be an object');
  }
  assertKnownFields(value, new Set(['columns']), path);
  if (!Array.isArray(value.columns) || value.columns.length === 0) {
    fail(
      childPath(path, 'columns'),
      'table.columns must be a non-empty array of strings',
    );
  }
  const columns = value.columns.map((column, index) =>
    readNonEmptyString(
      column,
      indexPath(childPath(path, 'columns'), index),
      'table column',
    ),
  );
  return {columns};
}

function parseBlock(value: unknown, index: number): TemplateBlock {
  const path = indexPath('$.blocks', index);
  if (!isPlainObject(value)) {
    fail(path, 'block must be an object');
  }
  assertKnownFields(value, BLOCK_FIELDS, path);

  const key = readNonEmptyString(value.key, childPath(path, 'key'), 'block key');

  if (typeof value.type !== 'string' || !BLOCK_TYPES.has(value.type)) {
    fail(
      childPath(path, 'type'),
      `unsupported block type "${String(value.type)}"`,
    );
  }
  const type = value.type as TemplateBlockType;

  const label = parseLocalizedText(value.label, childPath(path, 'label'));

  if (typeof value.required !== 'boolean') {
    fail(childPath(path, 'required'), 'required must be a boolean');
  }
  const required = value.required;

  let instructions: LocalizedText | undefined;
  if (value.instructions !== undefined) {
    instructions = parseLocalizedText(
      value.instructions,
      childPath(path, 'instructions'),
    );
  }
  if (required && instructions === undefined) {
    fail(
      childPath(path, 'instructions'),
      `required block "${key}" needs instructions`,
    );
  }

  let initialText: LocalizedText | undefined;
  if (value.initialText !== undefined) {
    initialText = parseLocalizedText(
      value.initialText,
      childPath(path, 'initialText'),
    );
  }

  let initialItems: string[] | undefined;
  if (value.initialItems !== undefined) {
    if (!LIST_TYPES.has(type)) {
      fail(
        childPath(path, 'initialItems'),
        'initialItems is only valid for list blocks',
      );
    }
    if (!Array.isArray(value.initialItems)) {
      fail(
        childPath(path, 'initialItems'),
        'initialItems must be an array of strings',
      );
    }
    initialItems = value.initialItems.map((item, itemIndex) =>
      readNonEmptyString(
        item,
        indexPath(childPath(path, 'initialItems'), itemIndex),
        'initial item',
      ),
    );
  }

  let table: {columns: string[]} | undefined;
  if (value.table !== undefined) {
    if (type !== 'table') {
      fail(childPath(path, 'table'), 'table is only valid for table blocks');
    }
    table = parseTable(value.table, childPath(path, 'table'));
  } else if (type === 'table') {
    fail(
      childPath(path, 'table'),
      'table block requires table.columns',
    );
  }

  let level: number | undefined;
  if (value.level !== undefined) {
    if (type !== 'heading') {
      fail(
        childPath(path, 'level'),
        'level is only valid for heading blocks',
      );
    }
    if (
      typeof value.level !== 'number' ||
      !Number.isInteger(value.level) ||
      value.level < 1 ||
      value.level > 6
    ) {
      fail(childPath(path, 'level'), 'level must be an integer from 1 to 6');
    }
    level = value.level;
  }

  return {
    key,
    type,
    ...(level === undefined ? {} : {level}),
    label,
    required,
    ...(instructions === undefined ? {} : {instructions}),
    ...(initialText === undefined ? {} : {initialText}),
    ...(initialItems === undefined ? {} : {initialItems}),
    ...(table === undefined ? {} : {table}),
  };
}

function parseBlocks(value: unknown): TemplateBlock[] {
  if (!Array.isArray(value)) {
    fail('$.blocks', 'blocks must be an array');
  }
  if (value.length === 0) {
    fail('$.blocks', 'manifest must contain at least 1 block');
  }
  if (value.length > MAX_BLOCKS) {
    fail('$.blocks', `manifest may contain at most ${MAX_BLOCKS} blocks`);
  }

  const blocks: TemplateBlock[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const block = parseBlock(item, index);
    if (seen.has(block.key)) {
      fail(
        childPath(indexPath('$.blocks', index), 'key'),
        `duplicate block key "${block.key}"`,
      );
    }
    seen.add(block.key);
    blocks.push(block);
  });
  return blocks;
}

function parseCheck(
  value: unknown,
  index: number,
  blocksByKey: ReadonlyMap<string, TemplateBlock>,
): TemplateCheck {
  const path = indexPath('$.checks', index);
  if (!isPlainObject(value)) {
    fail(path, 'check must be an object');
  }
  assertKnownFields(value, CHECK_FIELDS, path);

  const id = readNonEmptyString(value.id, childPath(path, 'id'), 'check id');

  if (typeof value.kind !== 'string' || !CHECK_KINDS.has(value.kind)) {
    fail(
      childPath(path, 'kind'),
      `unsupported check kind "${String(value.kind)}"`,
    );
  }
  const kind = value.kind as CheckKind;

  const blockKey = readNonEmptyString(
    value.block,
    childPath(path, 'block'),
    'check block',
  );
  const target = blocksByKey.get(blockKey);
  if (target === undefined) {
    fail(
      childPath(path, 'block'),
      `check "${id}" targets unknown block "${blockKey}"`,
    );
  }
  if (!target.required) {
    fail(
      childPath(path, 'block'),
      `check "${id}" targets optional block "${blockKey}"`,
    );
  }
  if (
    (kind === 'table_min_rows' || kind === 'table_required_cells') &&
    target.type !== 'table'
  ) {
    fail(
      childPath(path, 'block'),
      `check "${id}" must target a table block`,
    );
  }

  const message = readNonEmptyString(
    value.message,
    childPath(path, 'message'),
    'check message',
  );

  let severity: CheckSeverity = 'blocking';
  if (value.severity !== undefined) {
    if (value.severity !== 'blocking' && value.severity !== 'advisory') {
      fail(
        childPath(path, 'severity'),
        'severity must be "blocking" or "advisory"',
      );
    }
    severity = value.severity;
  }

  const needsMin = kind === 'block_min_words' || kind === 'table_min_rows';
  let min: number | undefined;
  if (needsMin) {
    if (
      typeof value.min !== 'number' ||
      !Number.isInteger(value.min) ||
      value.min < 1
    ) {
      fail(
        childPath(path, 'min'),
        `min must be a positive integer for ${kind}`,
      );
    }
    min = value.min;
  } else if (value.min !== undefined) {
    fail(childPath(path, 'min'), `min is not supported for ${kind}`);
  }

  const needsColumns = kind === 'table_required_cells';
  let columns: string[] | undefined;
  if (needsColumns) {
    if (!Array.isArray(value.columns) || value.columns.length === 0) {
      fail(
        childPath(path, 'columns'),
        'columns must be a non-empty array of strings for table_required_cells',
      );
    }
    columns = value.columns.map((column, columnIndex) =>
      readNonEmptyString(
        column,
        indexPath(childPath(path, 'columns'), columnIndex),
        'check column',
      ),
    );
    const tableColumns = target.table?.columns ?? [];
    for (const [columnIndex, column] of columns.entries()) {
      if (!tableColumns.includes(column)) {
        fail(
          indexPath(childPath(path, 'columns'), columnIndex),
          `check "${id}" references column "${column}" which is not in table block "${blockKey}"`,
        );
      }
    }
  } else if (value.columns !== undefined) {
    fail(
      childPath(path, 'columns'),
      `columns is not supported for ${kind}`,
    );
  }

  return {
    id,
    kind,
    block: blockKey,
    ...(min === undefined ? {} : {min}),
    ...(columns === undefined ? {} : {columns}),
    message,
    severity,
  };
}

function parseChecks(
  value: unknown,
  blocks: readonly TemplateBlock[],
): TemplateCheck[] {
  if (!Array.isArray(value)) {
    fail('$.checks', 'checks must be an array');
  }
  if (value.length > MAX_CHECKS) {
    fail('$.checks', `manifest may contain at most ${MAX_CHECKS} checks`);
  }

  const blocksByKey = new Map(blocks.map((block) => [block.key, block]));
  const checks: TemplateCheck[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const check = parseCheck(item, index, blocksByKey);
    if (seen.has(check.id)) {
      fail(
        childPath(indexPath('$.checks', index), 'id'),
        `duplicate check id "${check.id}"`,
      );
    }
    seen.add(check.id);
    checks.push(check);
  });
  return checks;
}

/**
 * Validate an untrusted JSON manifest and return a normalized copy.
 *
 * Defaults are applied (`defaultLocale: "en"`, check severity `blocking`) so
 * downstream services never have to repeat them. Unknown fields are rejected
 * with a path-qualified `TemplateValidationError`.
 */
export function parseTemplateManifest(input: unknown): TemplateManifest {
  if (!isPlainObject(input)) {
    fail(ROOT_PATH, 'manifest must be an object');
  }
  assertKnownFields(input, ROOT_FIELDS, ROOT_PATH);

  if (input.schema !== 1) {
    fail('$.schema', 'schema must be 1');
  }

  const id = readNonEmptyString(input.id, '$.id', 'template id');
  if (typeof input.version !== 'string' || !SEMVER_RE.test(input.version)) {
    fail('$.version', 'version must be SemVer MAJOR.MINOR.PATCH');
  }
  const version = input.version;

  const defaultLocale =
    input.defaultLocale === undefined
      ? 'en'
      : readNonEmptyString(
          input.defaultLocale,
          '$.defaultLocale',
          'defaultLocale',
        );

  const label = parseLocalizedText(input.label, '$.label');

  let instructions: LocalizedText | undefined;
  if (input.instructions !== undefined) {
    instructions = parseLocalizedText(input.instructions, '$.instructions');
  }

  const approval = parseApproval(input.approval);
  const blocks = parseBlocks(input.blocks);
  const checks = parseChecks(input.checks, blocks);

  return {
    schema: 1,
    id,
    version,
    defaultLocale,
    label,
    ...(instructions === undefined ? {} : {instructions}),
    approval,
    blocks,
    checks,
  };
}

function normalizeText(value: string): string {
  return value.replace(/\r\n/g, '\n').normalize('NFC');
}

function canonicalize(value: unknown): unknown {
  if (typeof value === 'string') {
    return normalizeText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainObject(value)) {
    // Null-prototype avoids treating a literal "__proto__" key as the
    // prototype, which would silently drop it from the canonical JSON.
    const sorted = Object.create(null) as Record<string, unknown>;
    const entries = Object.keys(value).map((key) => ({
      key: normalizeText(key),
      value: value[key],
    }));
    entries.sort((left, right) =>
      left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.value === undefined) {
        continue;
      }
      sorted[entry.key] = canonicalize(entry.value);
    }
    return sorted;
  }
  return value;
}

/**
 * Canonical JSON: recursively sorted object keys, NFC strings and keys, and
 * LF line endings. Suitable as the preimage for SHA-256 digests.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value)) ?? 'null';
}

/** Stable SHA-256 of a manifest, independent of object key order. */
export function templateManifestHash(manifest: TemplateManifest): string {
  return createHash('sha256')
    .update(canonicalJson(manifest), 'utf8')
    .digest('hex');
}
