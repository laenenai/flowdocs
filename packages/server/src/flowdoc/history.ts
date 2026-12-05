import {remapDocumentState, validateDocumentState} from './document.js';
import type {DocumentRemapMaps} from './document.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import type {FlowdocActor, FlowdocHistoryFile, FlowdocHistoryVersion} from './types.js';

/** Options for validating a `history.json` payload from an untrusted archive. */
export type HistoryValidationOptions = {
  limits: FlowdocLimits;
  /**
   * Optional sink for the warnings produced while validating version
   * documents (unknown `$` state preserved, invalid CSS dropped, host
   * anchors replaced with labels, invalid mark ids stripped). Each
   * warning is forwarded in document order, once the version it belongs
   * to has validated. The caller — the Task 8 import flow — aggregates
   * and caps the warnings; validation itself must not silently swallow
   * them.
   */
  onWarning?: (warning: string) => void;
};

export type HistoryRemapResult = {
  file: FlowdocHistoryFile;
  warnings: string[];
};

/** The D4 notice a truncated archive must surface on import (exactly once). */
export const HISTORY_TRUNCATED_WARNING =
  'history truncated at export; older versions absent';

const COLOR_RE = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Every bounded string rejects NUL and the C1 control block.
const NUL_C1_RE = /[\u0000\u0080-\u009f]/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;

const MAX_SUMMARY_CHARS = 2_000;
const MAX_ACTOR_ID_CHARS = 200;
const MAX_ACTOR_NAME_CHARS = 80;
const MAX_ACTORS = 1_000;

const VERSION_KEYS = [
  'index',
  'sourceVersionId',
  'actor',
  'actors',
  'summary',
  'createdAt',
  'document',
] as const;

// ---------------------------------------------------------------------------
// Errors and primitives
// ---------------------------------------------------------------------------

function invalidHistory(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidHistory', `Invalid history file: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Prototype-related names are rejected anywhere in the file, recursively,
 * before any other validation runs — including inside version documents,
 * where the document validator's own preflight would otherwise report a
 * different code.
 */
function rejectPrototypeKeys(root: unknown): void {
  const pending: unknown[] = [root];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || visited.has(value)) {
      continue;
    }
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw invalidHistory(`prototype-related key '${key}' is not allowed`);
      }
      pending.push((value as Record<string, unknown>)[key]);
    }
  }
}

/** Requires exactly `required` keys (plus any `optional` ones) — no more. */
function requireExactKeys(
  record: Record<string, unknown>,
  field: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of required) {
    if (!Object.hasOwn(record, key)) {
      throw invalidHistory(`${field} is missing required key '${key}'`);
    }
  }
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw invalidHistory(`${field} contains unknown key '${key}'`);
    }
  }
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== 'string') {
    throw invalidHistory(`${field} must be a string`);
  }
  if (value.length > maxChars) {
    throw invalidHistory(`${field} exceeds ${maxChars} characters`);
  }
  if (NUL_C1_RE.test(value)) {
    throw invalidHistory(`${field} contains control characters`);
  }
  return value;
}

/** Timestamps are any `Date.parse`-able string without control characters. */
function requireTimestamp(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    CONTROL_CHAR_RE.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw invalidHistory(`${field} must be a timestamp accepted by Date.parse`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Schema walkers
// ---------------------------------------------------------------------------

function validateActor(value: unknown, field: string): FlowdocActor {
  if (!isObject(value)) {
    throw invalidHistory(`${field} must be an object`);
  }
  requireExactKeys(value, field, ['id', 'name'], ['color']);
  const actor: FlowdocActor = {
    id: requireBoundedString(value.id, `${field}.id`, MAX_ACTOR_ID_CHARS),
    name: requireBoundedString(value.name, `${field}.name`, MAX_ACTOR_NAME_CHARS),
  };
  if (Object.hasOwn(value, 'color')) {
    if (typeof value.color !== 'string' || !COLOR_RE.test(value.color)) {
      throw invalidHistory(`${field}.color must be #rrggbb or #rrggbbaa hex`);
    }
    actor.color = value.color;
  }
  return actor;
}

type ValidatedVersionEntry = {
  version: FlowdocHistoryVersion;
  /** Warnings produced while validating this version's document. */
  warnings: string[];
};

function validateVersionEntry(
  value: unknown,
  index: number,
  options: HistoryValidationOptions,
  seenSourceVersionIds: Set<number>,
): ValidatedVersionEntry {
  const field = `versions[${index}]`;
  if (!isObject(value)) {
    throw invalidHistory(`${field} must be an object`);
  }
  requireExactKeys(value, field, VERSION_KEYS);
  if (!isNonNegativeInteger(value.index)) {
    throw invalidHistory(`${field}.index must be a non-negative integer`);
  }
  if (!isPositiveInteger(value.sourceVersionId)) {
    throw invalidHistory(`${field}.sourceVersionId must be a positive integer`);
  }
  if (seenSourceVersionIds.has(value.sourceVersionId)) {
    throw invalidHistory(`duplicate sourceVersionId ${value.sourceVersionId}`);
  }
  seenSourceVersionIds.add(value.sourceVersionId);

  const actors = value.actors;
  if (!Array.isArray(actors)) {
    throw invalidHistory(`${field}.actors must be an array`);
  }
  if (actors.length > MAX_ACTORS) {
    throw invalidHistory(
      `${field}.actors contains ${actors.length} entries, exceeding the ` +
        `limit of ${MAX_ACTORS}`,
    );
  }

  // Historical snapshots may reference assets that are not in this archive,
  // so validation runs without an asset id set (import mode). Its warnings
  // travel with the entry so the caller's collector hears them only after
  // the version has fully validated.
  const {document, warnings} = validateDocumentState(value.document, {
    mode: 'import',
    limits: options.limits,
  });
  return {
    version: {
      index: value.index,
      sourceVersionId: value.sourceVersionId,
      actor: validateActor(value.actor, `${field}.actor`),
      actors: actors.map((actor, actorIndex) =>
        validateActor(actor, `${field}.actors[${actorIndex}]`),
      ),
      summary: requireBoundedString(value.summary, `${field}.summary`, MAX_SUMMARY_CHARS),
      createdAt: requireTimestamp(value.createdAt, `${field}.createdAt`),
      document,
    },
    warnings,
  };
}

function requireChronologicalOrder(versions: FlowdocHistoryVersion[]): void {
  for (let index = 1; index < versions.length; index += 1) {
    const previous = Date.parse(versions[index - 1].createdAt);
    const current = Date.parse(versions[index].createdAt);
    if (current < previous) {
      throw invalidHistory(
        `versions[${index}].createdAt precedes versions[${index - 1}].createdAt; ` +
          `history versions must be in chronological order`,
      );
    }
  }
}

function requireContiguousIndexes(versions: FlowdocHistoryVersion[]): void {
  for (let index = 0; index < versions.length; index += 1) {
    if (versions[index].index !== index) {
      throw invalidHistory(
        `versions[${index}].index must be ${index}; history version indexes ` +
          `are contiguous from 0`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Validates a parsed `history.json` payload.
 *
 * Enforces the exact key sets at every object level, the version-count
 * cap, unique positive `sourceVersionId` values, chronological (parsed as
 * instants, so any `Date.parse` offset form compares correctly),
 * non-decreasing `createdAt` values, and contiguous `index` values from 0.
 * Each version's `document` is validated with `validateDocumentState` in
 * import mode with no asset id set, so missing historical assets are
 * allowed. The optional D4 `historyTruncated` flag must be a boolean and
 * defaults to `false` in the returned file. The input is never mutated.
 *
 * Warnings emitted while validating version documents are forwarded to
 * `options.onWarning` (in document order, once the version they belong to
 * has validated) instead of being swallowed; the caller aggregates and
 * caps them.
 */
export function validateHistoryFile(
  input: unknown,
  options: HistoryValidationOptions,
): FlowdocHistoryFile {
  rejectPrototypeKeys(input);
  if (!isObject(input)) {
    throw invalidHistory('history file must be a JSON object');
  }
  requireExactKeys(input, 'history file', ['versions'], ['historyTruncated']);
  const historyTruncated = Object.hasOwn(input, 'historyTruncated')
    ? requireHistoryTruncated(input.historyTruncated)
    : false;
  if (!Array.isArray(input.versions)) {
    throw invalidHistory('versions must be an array');
  }
  if (input.versions.length > options.limits.maxHistoryVersions) {
    throw invalidHistory(
      `history contains ${input.versions.length} versions, exceeding the ` +
        `limit of ${options.limits.maxHistoryVersions}`,
    );
  }
  const seenSourceVersionIds = new Set<number>();
  const versions = input.versions.map((version, index) => {
    const entry = validateVersionEntry(version, index, options, seenSourceVersionIds);
    // Forward only after the version has fully validated, so the
    // collector hears warnings in version order and never for a version
    // that ultimately fails.
    for (const warning of entry.warnings) {
      options.onWarning?.(warning);
    }
    return entry.version;
  });
  requireChronologicalOrder(versions);
  requireContiguousIndexes(versions);
  return {versions, historyTruncated};
}

function requireHistoryTruncated(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw invalidHistory('historyTruncated must be a boolean');
  }
  return value;
}

/**
 * Rewrites a validated history file with new thread-mark and image asset
 * ids. Every version's document is remapped with `allowMissingAssets`
 * (historical snapshots may reference assets the archive does not carry)
 * and every warning is collected. Version metadata — `index`,
 * `sourceVersionId`, actors, summary, and timestamps — is preserved, and
 * so is `historyTruncated`; when that flag is set the D4 notice is added
 * to the returned warnings exactly once. The input file is never mutated.
 */
export function remapHistory(
  file: FlowdocHistoryFile,
  maps: DocumentRemapMaps,
): HistoryRemapResult {
  const warnings: string[] = [];
  const versions = file.versions.map((version) => {
    const remapped = remapDocumentState(version.document, maps, {
      allowMissingAssets: true,
    });
    warnings.push(...remapped.warnings);
    return {
      index: version.index,
      sourceVersionId: version.sourceVersionId,
      actor: {...version.actor},
      actors: version.actors.map((actor) => ({...actor})),
      summary: version.summary,
      createdAt: version.createdAt,
      document: remapped.document,
    };
  });
  const historyTruncated = file.historyTruncated === true;
  if (historyTruncated) {
    warnings.push(HISTORY_TRUNCATED_WARNING);
  }
  return {file: {versions, historyTruncated}, warnings};
}
