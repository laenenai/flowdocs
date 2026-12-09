/**
 * Ordered block and check validation shared by tree section types.
 *
 * Section types own their blocks and checks in the v1 tree manifest, so this
 * module has no document-level `$.blocks`/`$.checks` assumptions: every path is
 * supplied by the caller and failures name the authored JSONPath.
 */
import {
  TemplateValidationError,
  type CheckKind,
  type CheckSeverity,
  type LocalizedText,
  type TemplateBlock,
  type TemplateBlockType,
  type TemplateCheck,
} from './types.js';

const MAX_BLOCKS = 64;
const MAX_CHECKS = 64;
const MAX_LABEL_BYTES = 256;
const MAX_INSTRUCTION_BYTES = 4 * 1024;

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
  'readonly',
]);

const TABLE_FIELDS: ReadonlySet<string> = new Set(['columns', 'initialRows']);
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
  return base === '$' ? `$.${key}` : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(childPath(path, key), `unknown field "${key}"`);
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
  return value.replace(/\r\n/g, '\n').normalize('NFC');
}

function localizedValue(value: LocalizedText, locale: string): string {
  if (typeof value === 'string') return value;
  return value[locale as 'en' | 'ar'] ?? value.en ?? value.ar ?? '';
}

function hasLocalizedText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (!isPlainObject(value)) return false;
  return (['en', 'ar'] as const).some(
    (locale) => typeof value[locale] === 'string' && value[locale]!.trim() !== '',
  );
}

function parseLocalizedText(
  value: unknown,
  path: string,
  kind: 'label' | 'instructions',
): LocalizedText {
  const limit = kind === 'label' ? MAX_LABEL_BYTES : MAX_INSTRUCTION_BYTES;
  const read = (entry: unknown, entryPath: string): string => {
    const text = readNonEmptyString(entry, entryPath, kind);
    if (Buffer.byteLength(text, 'utf8') > limit) {
      fail(entryPath, `${kind} exceeds ${limit} normalized UTF-8 bytes`);
    }
    return text;
  };
  if (typeof value === 'string') return read(value, path);
  if (!isPlainObject(value)) {
    fail(path, `${kind} must be a string or an en/ar object`);
  }
  assertKnownFields(value, LOCALIZED_FIELDS, path);
  const localized: {en?: string; ar?: string} = {};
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

function parseTable(
  value: unknown,
  path: string,
): {columns: string[]; initialRows?: string[][]} {
  if (!isPlainObject(value)) fail(path, 'table must be an object');
  assertKnownFields(value, TABLE_FIELDS, path);
  if (!Array.isArray(value.columns) || value.columns.length === 0) {
    fail(
      childPath(path, 'columns'),
      'table.columns must be a non-empty array of strings',
    );
  }
  const columnsPath = childPath(path, 'columns');
  const columns = value.columns.map((column, index) =>
    readNonEmptyString(column, indexPath(columnsPath, index), 'table column'),
  );

  let initialRows: string[][] | undefined;
  if (value.initialRows !== undefined) {
    const rowsPath = childPath(path, 'initialRows');
    if (!Array.isArray(value.initialRows)) {
      fail(rowsPath, 'table.initialRows must be an array of rows');
    }
    initialRows = value.initialRows.map((row, rowIndex) => {
      const rowPath = indexPath(rowsPath, rowIndex);
      if (!Array.isArray(row)) fail(rowPath, 'table row must be an array of strings');
      if (row.length !== columns.length) {
        fail(rowPath, `table row must have exactly ${columns.length} cells`);
      }
      return row.map((cell, cellIndex) => {
        if (typeof cell !== 'string') {
          fail(indexPath(rowPath, cellIndex), 'table cell must be a string');
        }
        return cell;
      });
    });
  }
  return {columns, ...(initialRows === undefined ? {} : {initialRows})};
}

function parseBlock(value: unknown, path: string): TemplateBlock {
  if (!isPlainObject(value)) fail(path, 'block must be an object');
  assertKnownFields(value, BLOCK_FIELDS, path);

  const key = readNonEmptyString(value.key, childPath(path, 'key'), 'block key');
  if (typeof value.type !== 'string' || !BLOCK_TYPES.has(value.type)) {
    fail(
      childPath(path, 'type'),
      `unsupported block type "${String(value.type)}"`,
    );
  }
  const type = value.type as TemplateBlockType;
  const label = parseLocalizedText(value.label, childPath(path, 'label'), 'label');
  if (typeof value.required !== 'boolean') {
    fail(childPath(path, 'required'), 'required must be a boolean');
  }
  const required = value.required;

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
      'instructions',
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
      'instructions',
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
      fail(childPath(path, 'initialItems'), 'initialItems must be an array of strings');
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
    table = parseTable(value.table, childPath(path, 'table'));
  } else if (type === 'table') {
    fail(childPath(path, 'table.columns'), 'table block requires table.columns');
  }

  let level: number | undefined;
  if (value.level !== undefined) {
    if (type !== 'heading') {
      fail(childPath(path, 'level'), 'level is only valid for heading blocks');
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
    ...(readonly === undefined ? {} : {readonly}),
  };
}

/** Parse a section type's ordered block list at the caller-supplied path. */
export function parseManifestBlocks(value: unknown, path: string): TemplateBlock[] {
  if (!Array.isArray(value)) fail(path, 'blocks must be an array');
  if (value.length > MAX_BLOCKS) {
    fail(path, `manifest may contain at most ${MAX_BLOCKS} blocks`);
  }
  const blocks: TemplateBlock[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const block = parseBlock(item, indexPath(path, index));
    if (seen.has(block.key)) {
      fail(
        childPath(indexPath(path, index), 'key'),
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
  path: string,
  blockKeys: ReadonlySet<string>,
): TemplateCheck {
  if (!isPlainObject(value)) fail(path, 'check must be an object');
  assertKnownFields(value, CHECK_FIELDS, path);

  const id = readNonEmptyString(value.id, childPath(path, 'id'), 'check id');
  if (typeof value.kind !== 'string' || !CHECK_KINDS.has(value.kind)) {
    fail(
      childPath(path, 'kind'),
      `unsupported check kind "${String(value.kind)}"`,
    );
  }
  const kind = value.kind as CheckKind;

  const block = readNonEmptyString(value.block, childPath(path, 'block'), 'check block');
  if (!blockKeys.has(block)) {
    fail(
      childPath(path, 'block'),
      `check "${id}" targets unknown block key "${block}"`,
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
      fail(childPath(path, 'min'), `min must be a positive integer for ${kind}`);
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
  } else if (value.columns !== undefined) {
    fail(childPath(path, 'columns'), `columns is not supported for ${kind}`);
  }

  return {
    id,
    kind,
    block,
    ...(min === undefined ? {} : {min}),
    ...(columns === undefined ? {} : {columns}),
    message,
    severity,
  };
}

/** Parse a section type's ordered check list against the section's block keys. */
export function parseManifestChecks(
  value: unknown,
  path: string,
  blockKeys: ReadonlySet<string>,
): TemplateCheck[] {
  if (!Array.isArray(value)) fail(path, 'checks must be an array');
  if (value.length > MAX_CHECKS) {
    fail(path, `manifest may contain at most ${MAX_CHECKS} checks`);
  }
  const checks: TemplateCheck[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    const check = parseCheck(item, indexPath(path, index), blockKeys);
    if (seen.has(check.id)) {
      fail(
        childPath(indexPath(path, index), 'id'),
        `duplicate check id "${check.id}"`,
      );
    }
    seen.add(check.id);
    checks.push(check);
  });
  return checks;
}

export {localizedValue};
