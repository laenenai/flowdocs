import {
  CanonicalValidationError,
  type CanonicalDocument,
  type CanonicalValidationIssue,
} from './types.js';

export {CanonicalValidationError};

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const LIST_BLOCK_TYPES = ['numbered-list', 'bulleted-list', 'check-list'];

type IssueList = CanonicalValidationIssue[];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function isNumberOrNull(value: unknown): boolean {
  return value === null || typeof value === 'number';
}

/**
 * Validate a canonical document and return it unchanged.
 *
 * All issues are collected before throwing, so callers can report every
 * problem in one pass instead of fixing them one at a time.
 */
export function validateCanonicalDocument(value: unknown): CanonicalDocument {
  const issues: IssueList = [];
  const seenIds = new Set<string>();

  if (!isPlainObject(value)) {
    issues.push({path: '$', message: 'Expected a document object'});
    throw new CanonicalValidationError(issues);
  }

  if (value.schemaVersion !== 1) {
    issues.push({path: '$.schemaVersion', message: 'Expected schemaVersion 1'});
  }

  if (!Array.isArray(value.blocks)) {
    issues.push({path: '$.blocks', message: 'Expected an array of blocks'});
  } else {
    validateBlocks(value.blocks, '$.blocks', issues, seenIds);
  }

  if (issues.length > 0) {
    throw new CanonicalValidationError(issues);
  }

  return value as CanonicalDocument;
}

function validateBlocks(
  blocks: unknown[],
  path: string,
  issues: IssueList,
  seenIds: Set<string>,
): void {
  blocks.forEach((block, index) => {
    validateBlock(block, `${path}[${index}]`, issues, seenIds);
  });
}

function validateBlock(
  value: unknown,
  path: string,
  issues: IssueList,
  seenIds: Set<string>,
): void {
  if (!isPlainObject(value)) {
    issues.push({path, message: 'Expected a block object'});
    return;
  }

  if (!isNonEmptyString(value.id) || !ID_PATTERN.test(value.id)) {
    issues.push({
      path: `${path}.id`,
      message: 'Expected a non-empty id of 1-64 characters matching /^[A-Za-z0-9_-]+$/',
    });
  } else if (seenIds.has(value.id)) {
    issues.push({path: `${path}.id`, message: `Duplicate block id "${value.id}"`});
  } else {
    seenIds.add(value.id);
  }

  const hasType = isNonEmptyString(value.type);
  if (!hasType) {
    issues.push({path: `${path}.type`, message: 'Expected a non-empty block type'});
  }

  const attrs = value.attrs;
  if (!isPlainObject(attrs)) {
    issues.push({path: `${path}.attrs`, message: 'Expected an attrs object'});
  }

  if (value.meta !== undefined && !isPlainObject(value.meta)) {
    issues.push({path: `${path}.meta`, message: 'Expected a meta object'});
  }

  const content = value.content;
  const contentIsArray = Array.isArray(content);
  if (content !== undefined && !contentIsArray) {
    issues.push({path: `${path}.content`, message: 'Expected an array of inline nodes'});
  } else if (contentIsArray) {
    validateInlines(content, `${path}.content`, issues);
  }

  const children = value.children;
  const childrenIsArray = Array.isArray(children);
  if (children !== undefined && !childrenIsArray) {
    issues.push({path: `${path}.children`, message: 'Expected an array of blocks'});
  } else if (childrenIsArray) {
    validateBlocks(children, `${path}.children`, issues, seenIds);
  }

  if (!hasType || !isPlainObject(attrs)) {
    return;
  }

  const type = value.type;
  switch (type) {
    case 'heading': {
      const level = attrs.level;
      if (!isInteger(level) || level < 1 || level > 6) {
        issues.push({
          path: `${path}.attrs.level`,
          message: 'Expected an integer between 1 and 6',
        });
      }
      forbidChildren(path, children, issues);
      break;
    }
    case 'numbered-list': {
      if (attrs.start !== undefined && (!isInteger(attrs.start) || attrs.start < 1)) {
        issues.push({
          path: `${path}.attrs.start`,
          message: 'Expected an integer greater than or equal to 1',
        });
      }
      requireChildTypes(children, `${path}.children`, ['list-item'], issues);
      break;
    }
    case 'bulleted-list':
    case 'check-list': {
      requireChildTypes(children, `${path}.children`, ['list-item'], issues);
      break;
    }
    case 'list-item': {
      if (
        attrs.checked !== undefined &&
        attrs.checked !== null &&
        typeof attrs.checked !== 'boolean'
      ) {
        issues.push({
          path: `${path}.attrs.checked`,
          message: 'Expected a boolean or null',
        });
      }
      if (attrs.value !== undefined && typeof attrs.value !== 'number') {
        issues.push({path: `${path}.attrs.value`, message: 'Expected a number'});
      }
      requireChildTypes(children, `${path}.children`, LIST_BLOCK_TYPES, issues);
      break;
    }
    case 'table': {
      requireChildTypes(children, `${path}.children`, ['table-row'], issues);
      break;
    }
    case 'table-row': {
      requireChildTypes(children, `${path}.children`, ['table-cell'], issues);
      break;
    }
    case 'table-cell': {
      for (const span of ['colSpan', 'rowSpan'] as const) {
        const spanValue = attrs[span];
        if (!isInteger(spanValue) || spanValue < 1) {
          issues.push({
            path: `${path}.attrs.${span}`,
            message: 'Expected an integer greater than or equal to 1',
          });
        }
      }
      if (typeof attrs.header !== 'boolean') {
        issues.push({path: `${path}.attrs.header`, message: 'Expected a boolean'});
      }
      break;
    }
    case 'code': {
      if (
        attrs.language !== undefined &&
        attrs.language !== null &&
        typeof attrs.language !== 'string'
      ) {
        issues.push({
          path: `${path}.attrs.language`,
          message: 'Expected a string or null',
        });
      }
      forbidChildren(path, children, issues);
      break;
    }
    case 'paragraph': {
      forbidChildren(path, children, issues);
      break;
    }
    case 'horizontalrule': {
      if (value.content !== undefined) {
        issues.push({path: `${path}.content`, message: 'Expected no content'});
      }
      forbidChildren(path, children, issues);
      break;
    }
    default: {
      // Unknown block types are allowed to carry any combination of content
      // and children; the generic shape checks above are all that apply.
      break;
    }
  }
}

function forbidChildren(
  path: string,
  children: unknown,
  issues: IssueList,
): void {
  if (children !== undefined) {
    issues.push({path: `${path}.children`, message: 'Expected no children'});
  }
}

function requireChildTypes(
  children: unknown,
  path: string,
  allowedTypes: string[],
  issues: IssueList,
): void {
  if (!Array.isArray(children)) {
    return;
  }
  children.forEach((child, index) => {
    if (
      isPlainObject(child) &&
      isNonEmptyString(child.type) &&
      !allowedTypes.includes(child.type)
    ) {
      issues.push({
        path: `${path}[${index}].type`,
        message: `Expected one of: ${allowedTypes.join(', ')}`,
      });
    }
  });
}

function validateInlines(
  inlines: unknown[],
  path: string,
  issues: IssueList,
): void {
  inlines.forEach((inline, index) => {
    validateInline(inline, `${path}[${index}]`, issues);
  });
}

function validateInline(
  value: unknown,
  path: string,
  issues: IssueList,
): void {
  if (!isPlainObject(value)) {
    issues.push({path, message: 'Expected an inline object'});
    return;
  }

  if (!isNonEmptyString(value.type)) {
    issues.push({path: `${path}.type`, message: 'Expected a non-empty inline type'});
    return;
  }

  switch (value.type) {
    case 'text': {
      if (typeof value.text !== 'string') {
        issues.push({path: `${path}.text`, message: 'Expected a string'});
      }
      if (value.marks !== undefined) {
        validateMarks(value.marks, `${path}.marks`, issues);
      }
      break;
    }
    case 'linebreak':
    case 'tab': {
      break;
    }
    case 'link': {
      if (typeof value.href !== 'string') {
        issues.push({path: `${path}.href`, message: 'Expected a string'});
      }
      if (value.title !== null && typeof value.title !== 'string') {
        issues.push({path: `${path}.title`, message: 'Expected a string or null'});
      }
      if (value.autoLink !== undefined && typeof value.autoLink !== 'boolean') {
        issues.push({path: `${path}.autoLink`, message: 'Expected a boolean'});
      }
      if (!Array.isArray(value.content)) {
        issues.push({path: `${path}.content`, message: 'Expected an array of inline nodes'});
      } else {
        validateInlines(value.content, `${path}.content`, issues);
      }
      break;
    }
    case 'image': {
      if (!isNonEmptyString(value.assetId)) {
        issues.push({path: `${path}.assetId`, message: 'Expected a non-empty string'});
      }
      const missing = value.assetStatus === 'missing';
      if (value.assetStatus !== 'present' && !missing) {
        issues.push({
          path: `${path}.assetStatus`,
          message: "Expected 'present' or 'missing'",
        });
      }
      if (missing) {
        if (value.sha256 !== null) {
          issues.push({path: `${path}.sha256`, message: 'Expected null when the asset is missing'});
        }
      } else if (typeof value.sha256 !== 'string') {
        issues.push({path: `${path}.sha256`, message: 'Expected a string when the asset is present'});
      }
      if (value.alt !== undefined && typeof value.alt !== 'string') {
        issues.push({path: `${path}.alt`, message: 'Expected a string'});
      }
      if (value.title !== undefined && typeof value.title !== 'string') {
        issues.push({path: `${path}.title`, message: 'Expected a string'});
      }
      if (value.width !== undefined && !isNumberOrNull(value.width)) {
        issues.push({path: `${path}.width`, message: 'Expected a number or null'});
      }
      if (value.height !== undefined && !isNumberOrNull(value.height)) {
        issues.push({path: `${path}.height`, message: 'Expected a number or null'});
      }
      break;
    }
    case 'mention': {
      if (!isNonEmptyString(value.id)) {
        issues.push({path: `${path}.id`, message: 'Expected a non-empty string'});
      }
      if (typeof value.label !== 'string') {
        issues.push({path: `${path}.label`, message: 'Expected a string'});
      }
      break;
    }
    case 'anchor': {
      for (const field of ['anchorType', 'ref', 'label', 'display'] as const) {
        if (typeof value[field] !== 'string') {
          issues.push({path: `${path}.${field}`, message: 'Expected a string'});
        }
      }
      if (
        value.pinnedVersion !== undefined &&
        typeof value.pinnedVersion !== 'string'
      ) {
        issues.push({path: `${path}.pinnedVersion`, message: 'Expected a string'});
      }
      break;
    }
    case 'unknown': {
      if (!isNonEmptyString(value.nodeType)) {
        issues.push({path: `${path}.nodeType`, message: 'Expected a non-empty string'});
      }
      if (!isPlainObject(value.meta)) {
        issues.push({path: `${path}.meta`, message: 'Expected a meta object'});
      }
      break;
    }
    default: {
      issues.push({
        path: `${path}.type`,
        message: `Unknown inline type "${value.type}"; use the "unknown" escape hatch`,
      });
      break;
    }
  }
}

function validateMarks(
  marks: unknown,
  path: string,
  issues: IssueList,
): void {
  if (!Array.isArray(marks)) {
    issues.push({path, message: 'Expected an array of marks'});
    return;
  }
  marks.forEach((mark, index) => {
    const markPath = `${path}[${index}]`;
    if (isNonEmptyString(mark)) {
      return;
    }
    if (!isPlainObject(mark)) {
      issues.push({path: markPath, message: 'Expected a mark name or object'});
      return;
    }
    if (!isNonEmptyString(mark.type)) {
      issues.push({path: `${markPath}.type`, message: 'Expected a non-empty string'});
    }
    if (mark.attrs !== undefined && !isPlainObject(mark.attrs)) {
      issues.push({path: `${markPath}.attrs`, message: 'Expected an attrs object'});
    }
  });
}
