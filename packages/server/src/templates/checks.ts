import type {
  BlockProjection,
  CheckDefinition,
  CheckKind,
  CheckResult,
  CheckStatus,
  ProjectedTable,
  TemplateBlockInstance,
  TemplateCheck,
  DocumentTemplateManifest,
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

type CheckEvaluation = {
  status: CheckStatus;
  details: unknown;
};

/**
 * One deterministic built-in implementation. The version is stamped on every
 * result so the acceptance snapshot can record which semantics were in force.
 */
type RegisteredCheck = CheckDefinition & {
  evaluate: (
    check: TemplateCheck,
    projection: BlockProjection | undefined,
  ) => CheckEvaluation;
};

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
        status: requiredCellsFilled(projection.table, columns)
          ? 'pass'
          : 'fail',
        details: {columns, missingColumns},
      };
    }
  }
}

/** The registry the projection and acceptance path both evaluate through. */
export const CHECK_REGISTRY: Readonly<Record<CheckKind, RegisteredCheck>> = {
  block_present: {
    evaluate: evaluateKnownCheck,
    kind: 'block_present',
    version: 1,
  },
  block_filled: {
    evaluate: evaluateKnownCheck,
    kind: 'block_filled',
    version: 1,
  },
  block_min_words: {
    evaluate: evaluateKnownCheck,
    kind: 'block_min_words',
    version: 1,
  },
  table_min_rows: {
    evaluate: evaluateKnownCheck,
    kind: 'table_min_rows',
    version: 1,
  },
  table_required_cells: {
    evaluate: evaluateKnownCheck,
    kind: 'table_required_cells',
    version: 1,
  },
};

/**
 * Evaluate every manifest check against the live projection.
 *
 * Checks target a manifest position key; the matching `document_blocks` row
 * supplies the live block id. A check whose position has no registry row is
 * `skipped` (template drift), not silently passed. A kind this server does not
 * implement is `unknown` with version 0 and blocks acceptance: a future or
 * foreign template must never become accepted by accident. Results keep
 * manifest order so the UI is stable between requests.
 */
export function evaluateChecks(
  manifest: DocumentTemplateManifest,
  blocks: readonly TemplateBlockInstance[],
  projections: readonly BlockProjection[],
): CheckResult[] {
  const instanceByKey = new Map(
    blocks.map((block) => [block.positionKey, block]),
  );
  const projectionByBlockId = new Map(
    projections.map((projection) => [projection.blockId, projection]),
  );
  const evaluatedAt = new Date().toISOString();

  return manifest.checks.map((check) => {
    const instance = instanceByKey.get(check.block);
    const projection =
      instance === undefined
        ? undefined
        : projectionByBlockId.get(instance.blockId);
    const registered =
      typeof check.kind === 'string' &&
      Object.hasOwn(CHECK_REGISTRY, check.kind)
        ? CHECK_REGISTRY[check.kind as CheckKind]
        : undefined;

    if (registered === undefined) {
      return {
        id: check.id,
        kind: check.kind,
        blockId: instance?.blockId ?? '',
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

    if (instance === undefined) {
      return {
        id: check.id,
        kind: check.kind,
        blockId: '',
        status: 'skipped',
        message: check.message,
        severity: check.severity ?? 'blocking',
        checkVersion: registered.version,
        details: {reason: 'no-registry-row'},
        evaluatedAt,
      };
    }

    const result = registered.evaluate(check, projection);
    return {
      id: check.id,
      kind: check.kind,
      blockId: instance.blockId,
      status: result.status,
      message: check.message,
      severity: check.severity ?? 'blocking',
      checkVersion: registered.version,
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
