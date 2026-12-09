import {createHash} from 'node:crypto';

import {TemplateValidationError} from './types.js';
import type {
  CheckKind,
  CheckSeverity,
  DocumentTemplateManifest,
  LocalizedText,
  Schema1DocumentTemplateManifest,
  Schema2DocumentTemplateManifest,
  TemplateAclRole,
  TemplateBlock,
  TemplateBlockType,
  TemplateCapability,
  TemplateCheck,
  TemplateGrantCapability,
  TemplateManifest,
  TemplateSection,
  TemplateWorkflowRef,
} from './types.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import {resolveWorkflow} from './workflow.js';

const ROOT_PATH = '$';
const MAX_BLOCKS = 64;
const MAX_CHECKS = 64;
const MAX_SECTIONS = 50;
const MAX_ACL_ROLES = 50;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;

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

/** Schema 2 replaces `approval` with `workflow`, `sections`, and `acl`. */
const SCHEMA2_ROOT_FIELDS: ReadonlySet<string> = new Set([
  'schema',
  'id',
  'version',
  'defaultLocale',
  'label',
  'instructions',
  'workflow',
  'sections',
  'acl',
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

const SCHEMA2_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  ...BLOCK_FIELDS,
  'section',
  'readonly',
]);

const TABLE_FIELDS: ReadonlySet<string> = new Set(['columns']);

const SCHEMA2_TABLE_FIELDS: ReadonlySet<string> = new Set([
  'columns',
  'initialRows',
]);

const SECTION_FIELDS: ReadonlySet<string> = new Set([
  'key',
  'label',
  'instructions',
  'lockOverrideRoles',
]);

const ACL_ROLE_FIELDS: ReadonlySet<string> = new Set(['label', 'sections']);

const WORKFLOW_FIELDS: ReadonlySet<string> = new Set(['id', 'version']);

const CAPABILITIES: ReadonlySet<string> = new Set([
  'read',
  'comment',
  'edit',
  'review',
  // The canonical stored manifest uses `write`. Accepting it here makes
  // `parseTemplateManifest` idempotent, so a template published by the CLI can
  // be read back and used to create documents.
  'write',
]);

/**
 * What each declared capability grants. The manifest spells the write
 * capability `edit`; validation stores the internal `write` name. Output order
 * is fixed so the canonical JSON and manifest hash are deterministic.
 */
const IMPLIED_CAPABILITIES: Readonly<
  Record<
    TemplateCapability | TemplateGrantCapability,
    readonly TemplateGrantCapability[]
  >
> = {
  read: ['read'],
  comment: ['read', 'comment'],
  edit: ['read', 'comment', 'write'],
  review: ['read', 'comment', 'review'],
  write: ['read', 'comment', 'write'],
};

const GRANT_ORDER: readonly TemplateGrantCapability[] = [
  'read',
  'comment',
  'write',
  'review',
];

/**
 * The base `owner` role can always edit and unlock every section. The lint
 * below still names the escape hatch explicitly, so a future base-role change
 * cannot quietly strand a section with no editor.
 */
const BASE_OWNER_CAN_EDIT = true;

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

/** Section and ACL role keys are slugs so they can travel as token claims. */
function readKey(value: unknown, path: string, label: string): string {
  const key = readNonEmptyString(value, path, label);
  if (!KEY_RE.test(key)) {
    fail(path, `${label} "${key}" must match ^[a-z][a-z0-9-]{0,63}$`);
  }
  return key;
}

function localizedValue(value: LocalizedText, locale: string): string {
  if (typeof value === 'string') {
    return value;
  }
  const preferred = locale === 'ar' ? 'ar' : 'en';
  return value[preferred] ?? value.en ?? value.ar ?? '';
}

/** Whether an untrusted localized-text value has any non-blank entry. */
function hasLocalizedText(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim() !== '';
  }
  if (!isPlainObject(value)) {
    return false;
  }
  return (['en', 'ar'] as const).some((locale) => {
    const text = value[locale];
    return typeof text === 'string' && text.trim() !== '';
  });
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

function parseApproval(
  value: unknown,
): NonNullable<DocumentTemplateManifest['approval']> {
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

function parseTable(
  value: unknown,
  path: string,
  schema: 1 | 2,
): {columns: string[]; initialRows?: string[][]} {
  if (!isPlainObject(value)) {
    fail(path, 'table must be an object');
  }
  assertKnownFields(
    value,
    schema === 2 ? SCHEMA2_TABLE_FIELDS : TABLE_FIELDS,
    path,
  );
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

  let initialRows: string[][] | undefined;
  if (value.initialRows !== undefined) {
    const rowsPath = childPath(path, 'initialRows');
    if (!Array.isArray(value.initialRows)) {
      fail(rowsPath, 'table.initialRows must be an array of rows');
    }
    initialRows = value.initialRows.map((row, rowIndex) => {
      const rowPath = indexPath(rowsPath, rowIndex);
      if (!Array.isArray(row)) {
        fail(rowPath, 'table row must be an array of strings');
      }
      if (row.length !== columns.length) {
        fail(
          rowPath,
          `table row must have exactly ${columns.length} cells`,
        );
      }
      return row.map((cell, cellIndex) => {
        if (typeof cell !== 'string') {
          fail(indexPath(rowPath, cellIndex), 'table cell must be a string');
        }
        return cell;
      });
    });
  }

  return {
    columns,
    ...(initialRows === undefined ? {} : {initialRows}),
  };
}

function parseBlock(
  value: unknown,
  index: number,
  schema: 1 | 2,
): TemplateBlock {
  const path = indexPath('$.blocks', index);
  if (!isPlainObject(value)) {
    fail(path, 'block must be an object');
  }
  assertKnownFields(
    value,
    schema === 2 ? SCHEMA2_BLOCK_FIELDS : BLOCK_FIELDS,
    path,
  );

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

  let section: string | undefined;
  if (value.section !== undefined) {
    section = readNonEmptyString(
      value.section,
      childPath(path, 'section'),
      'block section',
    );
  }

  let readonly: boolean | undefined;
  if (value.readonly !== undefined) {
    if (typeof value.readonly !== 'boolean') {
      fail(childPath(path, 'readonly'), 'readonly must be a boolean');
    }
    readonly = value.readonly;
  }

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
    if (readonly === true && !hasLocalizedText(value.initialText)) {
      fail(
        childPath(path, 'initialText'),
        `read-only block "${key}" seed initialText must not be blank`,
      );
    }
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

  let table: {columns: string[]; initialRows?: string[][]} | undefined;
  if (value.table !== undefined) {
    if (type !== 'table') {
      fail(childPath(path, 'table'), 'table is only valid for table blocks');
    }
    table = parseTable(value.table, childPath(path, 'table'), schema);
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
    ...(section === undefined ? {} : {section}),
    ...(readonly === undefined ? {} : {readonly}),
  };
}

function parseBlocks(value: unknown, schema: 1 | 2): TemplateBlock[] {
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
    const block = parseBlock(item, index, schema);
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

function parseSections(value: unknown): TemplateSection[] {
  if (!Array.isArray(value)) {
    fail('$.sections', 'sections must be an array');
  }
  if (value.length === 0) {
    fail('$.sections', 'schema 2 requires at least 1 section');
  }
  if (value.length > MAX_SECTIONS) {
    fail(
      '$.sections',
      `manifest may contain at most ${MAX_SECTIONS} sections`,
    );
  }

  const sections: TemplateSection[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const path = indexPath('$.sections', index);
    if (!isPlainObject(item)) {
      fail(path, 'section must be an object');
    }
    assertKnownFields(item, SECTION_FIELDS, path);

    const key = readKey(item.key, childPath(path, 'key'), 'section key');
    if (seen.has(key)) {
      fail(childPath(path, 'key'), `duplicate section key "${key}"`);
    }
    seen.add(key);

    const label = parseLocalizedText(item.label, childPath(path, 'label'));

    let instructions: LocalizedText | undefined;
    if (item.instructions !== undefined) {
      instructions = parseLocalizedText(
        item.instructions,
        childPath(path, 'instructions'),
      );
    }

    let lockOverrideRoles: string[] | undefined;
    if (item.lockOverrideRoles !== undefined) {
      const rolesPath = childPath(path, 'lockOverrideRoles');
      if (!Array.isArray(item.lockOverrideRoles)) {
        fail(rolesPath, 'lockOverrideRoles must be an array of role keys');
      }
      lockOverrideRoles = item.lockOverrideRoles.map((role, roleIndex) =>
        readKey(
          role,
          indexPath(rolesPath, roleIndex),
          'lock override role',
        ),
      );
    }

    sections.push({
      key,
      label,
      ...(instructions === undefined ? {} : {instructions}),
      ...(lockOverrideRoles === undefined ? {} : {lockOverrideRoles}),
    });
  });
  return sections;
}

function parseCapabilities(
  value: unknown,
  path: string,
): TemplateGrantCapability[] {
  const list = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0) {
    fail(
      path,
      'capabilities must be one capability or a non-empty array of capabilities',
    );
  }

  const declared = new Set<TemplateGrantCapability>();
  list.forEach((capability, index) => {
    const capabilityPath =
      typeof value === 'string' ? path : indexPath(path, index);
    if (typeof capability !== 'string' || !CAPABILITIES.has(capability)) {
      fail(
        capabilityPath,
        `unsupported capability "${String(capability)}"; expected read, comment, edit, review, or write`,
      );
    }
    const granted = capability as TemplateGrantCapability;
    if (declared.has(granted)) {
      fail(capabilityPath, `duplicate capability "${capability}"`);
    }
    declared.add(granted);
  });

  // Normalize implications and the manifest `edit` → internal `write` mapping.
  const granted = new Set<TemplateGrantCapability>();
  for (const capability of declared) {
    for (const implied of IMPLIED_CAPABILITIES[capability]) {
      granted.add(implied);
    }
  }
  return GRANT_ORDER.filter((capability) => granted.has(capability));
}

function parseAcl(value: unknown): Record<string, TemplateAclRole> {
  if (!isPlainObject(value)) {
    fail('$.acl', 'acl must be an object');
  }
  const roleKeys = Object.keys(value);
  if (roleKeys.length === 0) {
    fail('$.acl', 'acl must contain at least 1 role');
  }
  if (roleKeys.length > MAX_ACL_ROLES) {
    fail(
      '$.acl',
      `manifest may contain at most ${MAX_ACL_ROLES} ACL roles`,
    );
  }

  const acl: Record<string, TemplateAclRole> = {};
  for (const roleKey of roleKeys) {
    const rolePath = childPath('$.acl', roleKey);
    const roleKeyValue = readKey(roleKey, rolePath, 'ACL role key');
    const role = value[roleKey];
    if (!isPlainObject(role)) {
      fail(rolePath, 'ACL role must be an object');
    }
    assertKnownFields(role, ACL_ROLE_FIELDS, rolePath);

    const label = parseLocalizedText(role.label, childPath(rolePath, 'label'));

    const sectionsPath = childPath(rolePath, 'sections');
    if (!isPlainObject(role.sections)) {
      fail(sectionsPath, 'acl role sections must be an object');
    }
    const sectionKeys = Object.keys(role.sections);
    if (sectionKeys.length === 0) {
      fail(sectionsPath, 'acl role must map at least 1 section');
    }

    const sections: Record<string, TemplateGrantCapability[]> = {};
    for (const sectionKey of sectionKeys) {
      const sectionPath = childPath(sectionsPath, sectionKey);
      const key = readKey(sectionKey, sectionPath, 'ACL section key');
      sections[key] = parseCapabilities(role.sections[sectionKey], sectionPath);
    }

    acl[roleKeyValue] = {label, sections};
  }
  return acl;
}

function parseWorkflow(value: unknown): TemplateWorkflowRef {
  const path = '$.workflow';
  if (!isPlainObject(value)) {
    fail(path, 'workflow must be an object');
  }
  assertKnownFields(value, WORKFLOW_FIELDS, path);

  const id = readNonEmptyString(value.id, childPath(path, 'id'), 'workflow id');
  if (
    typeof value.version !== 'number' ||
    !Number.isInteger(value.version) ||
    value.version < 1
  ) {
    fail(
      childPath(path, 'version'),
      'workflow.version must be a positive integer',
    );
  }
  const version = value.version;

  if (resolveWorkflow(id, version) === null) {
    fail(
      path,
      `unknown workflow "${id}" version ${version}`,
    );
  }
  return {id, version};
}

function seedText(block: TemplateBlock, locale: string): string {
  if (block.initialText !== undefined) {
    return localizedValue(block.initialText, locale);
  }
  if (block.initialItems !== undefined) {
    return block.initialItems.join('\n');
  }
  return '';
}

function hasSeed(block: TemplateBlock): boolean {
  if (block.table !== undefined) {
    return true;
  }
  if (block.initialItems !== undefined) {
    return block.initialItems.some((item) => item.trim() !== '');
  }
  if (block.initialText !== undefined) {
    if (typeof block.initialText === 'string') {
      return block.initialText.trim() !== '';
    }
    return (['en', 'ar'] as const).some(
      (locale) => (block.initialText as {en?: string; ar?: string})[locale]?.trim() !== '',
    );
  }
  return false;
}

function nonEmptySeedRows(rows: readonly string[][]): number {
  return rows.filter((row) => row.some((cell) => cell.trim() !== '')).length;
}

function seedWordCount(block: TemplateBlock, locale: string): number {
  const parts: string[] = [seedText(block, locale)];
  if (block.table !== undefined) {
    for (const row of block.table.initialRows ?? []) {
      parts.push(...row);
    }
  }
  const text = parts.join(' ').trim();
  return text === '' ? 0 : text.split(/\s+/u).length;
}

/** Evaluate a blocking check against the content a readonly block is seeded with. */
function seedSatisfies(
  check: TemplateCheck,
  block: TemplateBlock,
  locale: string,
): boolean {
  switch (check.kind) {
    case 'block_present':
      return true;
    case 'block_filled': {
      if (block.table !== undefined) {
        return nonEmptySeedRows(block.table.initialRows ?? []) > 0;
      }
      if (LIST_TYPES.has(block.type)) {
        return (block.initialItems ?? []).some((item) => item.trim() !== '');
      }
      return seedText(block, locale).trim() !== '';
    }
    case 'block_min_words':
      return seedWordCount(block, locale) >= (check.min ?? 0);
    case 'table_min_rows':
      return (
        nonEmptySeedRows(block.table?.initialRows ?? []) >= (check.min ?? 0)
      );
    case 'table_required_cells': {
      const table = block.table;
      if (table === undefined) {
        return false;
      }
      const rows = table.initialRows ?? [];
      if (rows.length === 0) {
        return false;
      }
      const indexes = (check.columns ?? []).map((column) =>
        table.columns.indexOf(column),
      );
      if (indexes.some((index) => index < 0)) {
        return false;
      }
      return rows.every((row) =>
        indexes.every((index) => (row[index] ?? '').trim() !== ''),
      );
    }
  }
}

/**
 * Publish-time policy lint. Schema validation answers "is this shaped
 * correctly"; this answers "could a document created from it ever be
 * completed or unlocked". Every failure names the field to fix.
 */
function lintPolicy(manifest: Schema2DocumentTemplateManifest): void {
  const sections = manifest.sections ?? [];
  const sectionByKey = new Map(sections.map((section) => [section.key, section]));
  const acl = manifest.acl ?? {};
  const aclRoleIds = Object.keys(acl);

  manifest.blocks.forEach((block, index) => {
    const path = indexPath('$.blocks', index);
    if (block.section === undefined) {
      fail(
        childPath(path, 'section'),
        `schema 2 block "${block.key}" must declare a section`,
      );
    }
    if (!sectionByKey.has(block.section)) {
      fail(
        childPath(path, 'section'),
        `block "${block.key}" references unknown section "${block.section}"`,
      );
    }
  });

  for (const roleId of aclRoleIds) {
    const role = acl[roleId]!;
    for (const sectionKey of Object.keys(role.sections)) {
      const path = childPath(
        childPath(childPath('$.acl', roleId), 'sections'),
        sectionKey,
      );
      if (!sectionByKey.has(sectionKey)) {
        fail(
          path,
          `role "${roleId}" references unknown section "${sectionKey}"`,
        );
      }
      // `review`/`edit`/`comment` already imply `read` after normalization, so
      // there is no separate review-without-read case to reject.
    }
  }

  sections.forEach((section, sectionIndex) => {
    (section.lockOverrideRoles ?? []).forEach((roleId, roleIndex) => {
      const path = indexPath(
        childPath(indexPath('$.sections', sectionIndex), 'lockOverrideRoles'),
        roleIndex,
      );
      const role = acl[roleId];
      if (role === undefined) {
        fail(
          path,
          `section "${section.key}" references unknown role "${roleId}"`,
        );
      }
      if (!(role.sections[section.key] ?? []).includes('write')) {
        fail(
          path,
          `role "${roleId}" cannot unlock section "${section.key}" without edit`,
        );
      }
    });
  });

  sections.forEach((section, sectionIndex) => {
    const hasNamedEditor = aclRoleIds.some((roleId) =>
      (acl[roleId]!.sections[section.key] ?? []).includes('write'),
    );
    if (!hasNamedEditor && !BASE_OWNER_CAN_EDIT) {
      fail(
        indexPath('$.sections', sectionIndex),
        `section "${section.key}" has no reachable editor`,
      );
    }
  });

  manifest.blocks.forEach((block, blockIndex) => {
    if (block.readonly !== true) {
      return;
    }
    const path = indexPath('$.blocks', blockIndex);
    if (!hasSeed(block)) {
      fail(
        path,
        `read-only block "${block.key}" must seed content (initialText, initialItems, or a table)`,
      );
    }

    const section = sectionByKey.get(block.section ?? '');
    if (section !== undefined) {
      const hasNamedOverride = (section.lockOverrideRoles ?? []).length > 0;
      const hasNamedEditor = aclRoleIds.some((roleId) =>
        (acl[roleId]!.sections[section.key] ?? []).includes('write'),
      );
      if (!hasNamedOverride && !hasNamedEditor && !BASE_OWNER_CAN_EDIT) {
        fail(
          path,
          `read-only block "${block.key}" has no reachable unlock path`,
        );
      }
    }

    for (const check of manifest.checks) {
      if (check.block !== block.key) {
        continue;
      }
      if ((check.severity ?? 'blocking') !== 'blocking') {
        continue;
      }
      if (!seedSatisfies(check, block, manifest.defaultLocale)) {
        fail(
          path,
          `read-only block "${block.key}" seed cannot satisfy blocking check "${check.id}"`,
        );
      }
    }
  });
}

/**
 * Validate an untrusted JSON manifest and return a normalized copy.
 *
 * Defaults are applied (`defaultLocale: "en"`, check severity `blocking`) so
 * downstream services never have to repeat them. Unknown fields are rejected
 * with a path-qualified `TemplateValidationError`. Schema 1 follows the
 * original v1 path byte for byte; schema 2 adds sections, ACL, a workflow
 * reference, and read-only seeds, then runs the policy lint.
 */
export function parseTemplateManifest(input: {
  schema: 1;
  kind: 'tree';
}): TreeTemplateManifest;
export function parseTemplateManifest(input: {
  schema: 1;
}): Schema1DocumentTemplateManifest;
export function parseTemplateManifest(input: {
  schema: 2;
}): Schema2DocumentTemplateManifest;
export function parseTemplateManifest(input: unknown): TemplateManifest;
export function parseTemplateManifest(input: unknown): TemplateManifest {
  if (!isPlainObject(input)) {
    fail(ROOT_PATH, 'manifest must be an object');
  }

  if (input.kind === 'tree' || input.schema === 3) {
    return parseTreeTemplateManifest(input);
  }
  if (input.schema !== 1 && input.schema !== 2) {
    fail('$.schema', 'schema must be 1, 2, or 3');
  }
  const schema = input.schema;
  assertKnownFields(
    input,
    schema === 2 ? SCHEMA2_ROOT_FIELDS : ROOT_FIELDS,
    ROOT_PATH,
  );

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

  if (schema === 1) {
    const approval = parseApproval(input.approval);
    const blocks = parseBlocks(input.blocks, 1);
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

  if (input.sections === undefined) {
    fail('$.sections', 'schema 2 requires sections');
  }
  if (input.workflow === undefined) {
    fail('$.workflow', 'schema 2 requires workflow');
  }

  const workflow = parseWorkflow(input.workflow);
  const sections = parseSections(input.sections);
  const acl = input.acl === undefined ? undefined : parseAcl(input.acl);
  const blocks = parseBlocks(input.blocks, 2);
  const checks = parseChecks(input.checks, blocks);

  const manifest: Schema2DocumentTemplateManifest = {
    schema: 2,
    id,
    version,
    defaultLocale,
    label,
    ...(instructions === undefined ? {} : {instructions}),
    workflow,
    sections,
    ...(acl === undefined ? {} : {acl}),
    blocks,
    checks,
  };
  lintPolicy(manifest);
  return manifest;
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
