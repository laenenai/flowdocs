import type {
  BlockProjection,
  CheckKind,
  CheckSeverity,
  ProjectedTable,
  TemplateCheck,
} from '../templates/types.js';
import type {SectionSeedBlock} from './section-content.js';

/**
 * Deterministic checks over the canonical block projection.
 *
 * These are pure functions: they never read the database or the live editor,
 * so the review projection can evaluate exactly what the reviewer saw. A
 * check is resolved through the section's `tree_section_blocks` row by
 * `block_key`; the live projection is keyed by the row's live `block_id`.
 */

export type CheckStatus = 'pass' | 'fail' | 'unknown';

export type CheckResult = {
  id: string;
  kind: string;
  blockId: string;
  status: CheckStatus;
  message: string;
  severity: CheckSeverity;
  checkVersion: number;
  details: unknown;
  evaluatedAt: string;
};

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
 * the seeded header row is template metadata and does not.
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
  // as a failure with the check's own message instead of a green empty table.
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

type CheckEvaluation = {
  status: CheckStatus;
  details: unknown;
};

const CHECK_VERSIONS: Readonly<Record<CheckKind, number>> = {
  block_present: 1,
  block_filled: 1,
  block_min_words: 1,
  table_min_rows: 1,
  table_required_cells: 1,
};

const SUPPORTED_KINDS: ReadonlySet<string> = new Set(Object.keys(CHECK_VERSIONS));

function evaluateKnownCheck(
  check: TemplateCheck,
  projection: BlockProjection | undefined,
): CheckEvaluation {
  switch (check.kind) {
    case 'block_present':
      return {
        status: projection === undefined ? 'fail' : 'pass',
        details: {present: projection !== undefined},
      };
    case 'block_filled':
      if (projection === undefined) {
        return {status: 'fail', details: {filled: false}};
      }
      return {
        status: isBlockFilled(projection) ? 'pass' : 'fail',
        details: {filled: isBlockFilled(projection)},
      };
    case 'block_min_words': {
      if (projection === undefined) {
        return {
          status: 'fail',
          details: {min: check.min ?? 0, words: 0},
        };
      }
      const words = wordCount(projection);
      return {
        status: words >= (check.min ?? 0) ? 'pass' : 'fail',
        details: {min: check.min ?? 0, words},
      };
    }
    case 'table_min_rows': {
      if (projection === undefined || projection.table === null) {
        return {
          status: 'fail',
          details: {min: check.min ?? 0, rows: 0},
        };
      }
      const rows = nonEmptyBodyRows(projection.table);
      return {
        status: rows >= (check.min ?? 0) ? 'pass' : 'fail',
        details: {min: check.min ?? 0, rows},
      };
    }
    case 'table_required_cells': {
      const columns = check.columns ?? [];
      if (projection === undefined || projection.table === null) {
        return {
          status: 'fail',
          details: {columns, missingColumns: columns},
        };
      }
      const missingColumns = columns.filter(
        (column) => projection.table?.columns.indexOf(column) === -1,
      );
      return {
        status: requiredCellsFilled(projection.table, columns) ? 'pass' : 'fail',
        details: {columns, missingColumns},
      };
    }
  }
}

/**
 * Evaluate every manifest check against the section's live projection.
 *
 * A check whose `block_key` has no section block row fails closed with the
 * manifest message: it is template drift, never a silent pass. A kind this
 * server does not implement is `unknown` with version 0 and blocks
 * acceptance. Results keep manifest order so the UI is stable.
 */
export function evaluateSectionChecks(input: {
  checks: readonly TemplateCheck[];
  blocks: readonly SectionSeedBlock[];
  projections: ReadonlyMap<string, BlockProjection>;
}): CheckResult[] {
  const blockByKey = new Map(input.blocks.map((block) => [block.blockKey, block]));
  const evaluatedAt = new Date().toISOString();

  return input.checks.map((check) => {
    const block = blockByKey.get(check.block);
    const projection =
      block === undefined ? undefined : input.projections.get(block.blockId);

    if (!SUPPORTED_KINDS.has(check.kind)) {
      return {
        id: check.id,
        kind: check.kind,
        blockId: block?.blockId ?? '',
        status: 'unknown',
        message: `Unsupported check kind: ${String(check.kind)}`,
        // An unknown implementation is always blocking, even when a
        // future/foreign manifest labelled it advisory: this server cannot
        // evaluate the rule, so it must never let acceptance proceed.
        severity: 'blocking',
        checkVersion: 0,
        details: {kind: String(check.kind)},
        evaluatedAt,
      };
    }

    if (block === undefined) {
      return {
        id: check.id,
        kind: check.kind,
        blockId: '',
        status: 'fail',
        message: check.message,
        severity: check.severity ?? 'blocking',
        checkVersion: CHECK_VERSIONS[check.kind],
        details: {reason: 'unknown-block-key', blockKey: check.block},
        evaluatedAt,
      };
    }

    const result = evaluateKnownCheck(check, projection);
    return {
      id: check.id,
      kind: check.kind,
      blockId: block.blockId,
      status: result.status,
      message: check.message,
      severity: check.severity ?? 'blocking',
      checkVersion: CHECK_VERSIONS[check.kind],
      details: result.details,
      evaluatedAt,
    };
  });
}

/** Submission requires every blocking check to pass; advisory checks never gate. */
export function allBlockingChecksPass(
  results: readonly CheckResult[],
): boolean {
  return results.every(
    (result) =>
      result.status !== 'unknown' &&
      (result.severity !== 'blocking' || result.status === 'pass'),
  );
}
