import type {
  BlockProjection,
  CheckResult,
  CheckStatus,
  ProjectedTable,
  TemplateBlockInstance,
  TemplateCheck,
  TemplateManifest,
} from './types.js';

/**
 * Deterministic checks over the canonical block projection.
 *
 * These are pure functions: they never read the database or the live editor,
 * so the requirements projection can evaluate exactly what the reviewer saw.
 */

function isNonEmpty(value: string): boolean {
  return value.trim() !== '';
}

/** A list's projection is one line per item; an item can be blank. */
function isListType(type: string): boolean {
  return (
    type === 'bulleted-list' ||
    type === 'numbered-list' ||
    type === 'check-list'
  );
}

/** One body row with a non-empty cell, one list item, or visible text. */
export function isBlockFilled(projection: BlockProjection): boolean {
  if (projection.type === 'table') {
    return (
      projection.table !== null &&
      projection.table.rows.some((row) => row.some(isNonEmpty))
    );
  }
  if (isListType(projection.type)) {
    return projection.text.split('\n').some(isNonEmpty);
  }
  return isNonEmpty(projection.text);
}

/**
 * Word count for `block_min_words`. Table body cells and list items count;
 * the seeded header row is template metadata and does not. Words split on
 * Unicode whitespace, so non-breaking and em spaces separate words too.
 */
function wordCount(projection: BlockProjection): number {
  const parts = [projection.text];
  if (projection.table !== null) {
    for (const row of projection.table.rows) {
      parts.push(...row);
    }
  }
  const text = parts.join(' ').trim();
  return text === '' ? 0 : text.split(/\s+/u).length;
}

function nonEmptyBodyRows(table: ProjectedTable): number {
  return table.rows.filter((row) => row.some(isNonEmpty)).length;
}

/** Header labels are matched case-sensitively, as the manifest spells them. */
function requiredCellsFilled(
  table: ProjectedTable,
  columns: string[],
): boolean {
  // A header-only template table has no populated row to verify. Treat that
  // as a failure with the check's own message ("Add at least one row")
  // instead of showing a green check on an empty table.
  if (table.rows.length === 0) {
    return false;
  }
  const indexes = columns.map((column) => table.columns.indexOf(column));
  if (indexes.some((index) => index < 0)) {
    return false;
  }
  return table.rows.every((row) =>
    indexes.every((index) => isNonEmpty(row[index] ?? '')),
  );
}

function evaluate(
  check: TemplateCheck,
  projection: BlockProjection | undefined,
): CheckStatus {
  switch (check.kind) {
    case 'block_present':
      return projection === undefined ? 'fail' : 'pass';
    case 'block_filled':
      if (projection === undefined) {
        return 'fail';
      }
      return isBlockFilled(projection) ? 'pass' : 'fail';
    case 'block_min_words':
      if (projection === undefined) {
        return 'fail';
      }
      return wordCount(projection) >= (check.min ?? 0) ? 'pass' : 'fail';
    case 'table_min_rows': {
      if (projection === undefined || projection.table === null) {
        return 'fail';
      }
      return nonEmptyBodyRows(projection.table) >= (check.min ?? 0)
        ? 'pass'
        : 'fail';
    }
    case 'table_required_cells': {
      if (projection === undefined || projection.table === null) {
        return 'fail';
      }
      return requiredCellsFilled(projection.table, check.columns ?? [])
        ? 'pass'
        : 'fail';
    }
  }
}

/**
 * Evaluate every manifest check against the live projection.
 *
 * Checks target a manifest position key; the matching `document_blocks` row
 * supplies the live block id. A check whose position has no registry row is
 * `skipped` (template drift), not silently passed. Results keep manifest
 * order so the UI is stable between requests.
 */
export function evaluateChecks(
  manifest: TemplateManifest,
  blocks: readonly TemplateBlockInstance[],
  projections: readonly BlockProjection[],
): CheckResult[] {
  const instanceByKey = new Map(
    blocks.map((block) => [block.positionKey, block]),
  );
  const projectionByBlockId = new Map(
    projections.map((projection) => [projection.blockId, projection]),
  );

  return manifest.checks.map((check) => {
    const instance = instanceByKey.get(check.block);
    const projection =
      instance === undefined
        ? undefined
        : projectionByBlockId.get(instance.blockId);

    return {
      id: check.id,
      kind: check.kind,
      blockId: instance?.blockId ?? '',
      status: instance === undefined ? 'skipped' : evaluate(check, projection),
      message: check.message,
      severity: check.severity ?? 'blocking',
    };
  });
}

/** Submission requires every blocking check to pass; advisory checks never gate. */
export function allBlockingChecksPass(
  results: readonly CheckResult[],
): boolean {
  return results.every(
    (result) => result.severity !== 'blocking' || result.status === 'pass',
  );
}
