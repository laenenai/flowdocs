import type {SerializedEditorState} from 'lexical';

import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';

export const KNOWN_NODE_TYPES: Record<string, number> = {
  root: 1,
  paragraph: 1,
  text: 1,
  tab: 1,
  artificial: 1,
  code: 1,
  horizontalrule: 1,
  heading: 1,
  quote: 1,
  list: 1,
  listitem: 1,
  link: 1,
  linebreak: 1,
  table: 1,
  tablerow: 1,
  tablecell: 1,
  'lce-image': 1,
  'host-anchor': 1,
  autolink: 1,
  mention: 1,
  section: 1,
};

export type DocumentValidationOptions = {
  mode: 'export' | 'import';
  limits: FlowdocLimits;
  assetIds?: Set<string>;
  threadIds?: Set<string>;
  stripMarks?: boolean;
};

export type DocumentValidationResult = {
  document: SerializedEditorState;
  referencedAssetIds: Set<string>;
  threadIds: Set<string>;
  warnings: string[];
};

export type DocumentRemapMaps = {
  assetIds: Map<string, string>;
  threadIds: Map<string, string>;
};

export type RemapDocumentStateOptions = {
  /** Historical snapshots may refer to assets that are not in this archive. */
  allowMissingAssets?: boolean;
};

type NodeRecord = Record<string, unknown>;
type NodeState = Record<string, unknown>;

type ValidationContext = {
  options: DocumentValidationOptions;
  referencedAssetIds: Set<string>;
  threadIds: Set<string>;
  blockIds: Set<string>;
  warnings: string[];
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const CONTROL_OR_LINE_BREAK_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_TEXT_CHARS = 1_000_000;
const MAX_ALT_CHARS = 1_024;
const MAX_LINK_CHARS = 2_048;
const MAX_LINK_TITLE_CHARS = 1_024;
const MAX_STYLE_CHARS = 2_048;
const MAX_ANCHOR_TYPE_CHARS = 256;
const MAX_ANCHOR_REF_CHARS = 4_096;
const MAX_ANCHOR_LABEL_CHARS = 4_096;
const MAX_MENTION_ID_CHARS = 4_096;
const MAX_MENTION_LABEL_CHARS = 4_096;
const MAX_SECTION_KEY_CHARS = 64;
const MAX_SECTION_LABEL_CHARS = 4_096;
const MAX_SECTION_INSTRUCTIONS_CHARS = 100_000;
const MAX_MARK_IDS_PER_NODE = 1_024;
const MAX_NODE_STATE_KEYS = 32;
const MAX_TABLE_COLUMNS = 4_096;
const MAX_INDENT = 1_000;
const MAX_LIST_VALUE = 10_000_000;
const MAX_TEXT_FLAGS = 0x7fffffff;

const BASE_FIELDS = ['type', 'version', '$'] as const;
const ELEMENT_FIELDS = [
  ...BASE_FIELDS,
  'children',
  'direction',
  'format',
  'indent',
  'textFormat',
  'textStyle',
] as const;

function fieldSet(...fields: readonly string[]): ReadonlySet<string> {
  return new Set(fields);
}

/** Fields understood by the currently registered Lexical node serializers. */
const NODE_FIELDS: Record<string, ReadonlySet<string>> = {
  root: fieldSet(...ELEMENT_FIELDS),
  paragraph: fieldSet(...ELEMENT_FIELDS),
  heading: fieldSet(...ELEMENT_FIELDS, 'tag'),
  quote: fieldSet(...ELEMENT_FIELDS, 'shadowRoot'),
  list: fieldSet(...ELEMENT_FIELDS, 'listType', 'start', 'tag'),
  listitem: fieldSet(...ELEMENT_FIELDS, 'checked', 'value'),
  link: fieldSet(...ELEMENT_FIELDS, 'rel', 'target', 'title', 'url'),
  autolink: fieldSet(
    ...ELEMENT_FIELDS,
    'isUnlinked',
    'rel',
    'target',
    'title',
    'url',
  ),
  table: fieldSet(
    ...ELEMENT_FIELDS,
    'colWidths',
    'frozenColumnCount',
    'frozenRowCount',
    'rowStriping',
  ),
  tablerow: fieldSet(...ELEMENT_FIELDS, 'height'),
  tablecell: fieldSet(
    ...ELEMENT_FIELDS,
    'backgroundColor',
    'colSpan',
    'headerState',
    'rowSpan',
    'verticalAlign',
    'width',
  ),
  text: fieldSet(...BASE_FIELDS, 'detail', 'format', 'mode', 'style', 'text'),
  tab: fieldSet(...BASE_FIELDS, 'detail', 'format', 'mode', 'style', 'text'),
  artificial: fieldSet(...ELEMENT_FIELDS),
  code: fieldSet(...ELEMENT_FIELDS, 'language', 'theme'),
  linebreak: fieldSet(...BASE_FIELDS),
  horizontalrule: fieldSet(...BASE_FIELDS),
  'lce-image': fieldSet(...BASE_FIELDS, 'assetId', 'alt', 'height', 'width'),
  'host-anchor': fieldSet(
    ...BASE_FIELDS,
    'anchorType',
    'display',
    'label',
    'ref',
  ),
  mention: fieldSet(...BASE_FIELDS, 'id', 'label'),
  section: fieldSet(
    ...ELEMENT_FIELDS,
    'sectionKey',
    'label',
    'instructions',
  ),
};

const INLINE_CHILDREN = new Set([
  'text',
  'tab',
  'linebreak',
  'link',
  'autolink',
  'lce-image',
  'host-anchor',
  'mention',
]);
const LINK_CHILDREN = new Set([
  'text',
  'tab',
  'linebreak',
  'lce-image',
  'host-anchor',
  'mention',
]);
const BLOCK_CHILDREN = new Set([
  'paragraph',
  'heading',
  'quote',
  'list',
  'table',
  'code',
  'horizontalrule',
  'host-anchor',
]);
const LIST_ITEM_CHILDREN = new Set([...INLINE_CHILDREN, 'list']);
const ROOT_CHILDREN = new Set([...BLOCK_CHILDREN, 'section']);

const ALLOWED_CHILDREN: Record<string, ReadonlySet<string>> = {
  root: ROOT_CHILDREN,
  section: BLOCK_CHILDREN,
  paragraph: INLINE_CHILDREN,
  heading: INLINE_CHILDREN,
  quote: INLINE_CHILDREN,
  code: INLINE_CHILDREN,
  list: new Set(['listitem']),
  listitem: LIST_ITEM_CHILDREN,
  link: LINK_CHILDREN,
  autolink: LINK_CHILDREN,
  table: new Set(['tablerow']),
  tablerow: new Set(['tablecell']),
  tablecell: BLOCK_CHILDREN,
};

// ---------------------------------------------------------------------------
// Errors and primitive checks
// ---------------------------------------------------------------------------

function invalidDocument(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidDocument', `Invalid document: ${message}`);
}

function invalidLink(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidLink', `Invalid link: ${message}`);
}

function invalidAnchor(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidHostAnchor', `Invalid host anchor: ${message}`);
}

function invalidMention(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidMention', `Invalid mention: ${message}`);
}

function invalidBlockId(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidBlockId', `Invalid block id: ${message}`);
}

function invalidAsset(message: string): FlowdocError {
  return new FlowdocError(422, 'AssetIntegrityError', `Invalid image asset: ${message}`);
}

function isObject(value: unknown): value is NodeRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: NodeRecord, key: string): boolean {
  return Object.hasOwn(record, key);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): asserts value is T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw invalidDocument(`${field} must be one of ${allowed.join(', ')}`);
  }
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxChars: number,
  options: {allowEmpty?: boolean; rejectControls?: boolean} = {},
): asserts value is string {
  if (typeof value !== 'string') {
    throw invalidDocument(`${field} must be a string`);
  }
  if (options.allowEmpty === false && value.trim() === '') {
    throw invalidDocument(`${field} must not be empty`);
  }
  if (value.length > maxChars) {
    throw invalidDocument(`${field} exceeds ${maxChars} characters`);
  }
  if (options.rejectControls === true && CONTROL_CHAR_RE.test(value)) {
    throw invalidDocument(`${field} contains control characters`);
  }
}

function requireIntegerRange(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
): asserts value is number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw invalidDocument(
      `${field} must be an integer between ${minimum} and ${maximum}`,
    );
  }
}

function requirePositiveDimension(
  value: unknown,
  field: string,
): asserts value is number {
  if (!isPositiveInteger(value)) {
    throw invalidDocument(`${field} must be a positive integer dimension`);
  }
}

// ---------------------------------------------------------------------------
// Whole-state preflight
// ---------------------------------------------------------------------------

/** Prototype-related names are rejected before any other state is inspected. */
function rejectPrototypeKeys(state: unknown): void {
  const pending: unknown[] = [state];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (visited.has(value)) {
      continue;
    }
    visited.add(value);
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key)) {
        throw invalidDocument(`prototype-related key '${key}' is not allowed`);
      }
      pending.push((value as NodeRecord)[key]);
    }
  }
}

function checkDocumentBounds(root: unknown, limits: FlowdocLimits): void {
  if (!isObject(root)) {
    return;
  }
  const pending: Array<{node: unknown; depth: number}> = [{node: root, depth: 1}];
  const visited = new WeakSet<object>();
  let nodes = 0;
  while (pending.length > 0) {
    const current = pending.pop() as {node: unknown; depth: number};
    // Count every entry, including primitives: a huge `children` array of
    // non-node values must not bypass the resource budget before per-node
    // schema validation rejects it.
    nodes += 1;
    if (nodes > limits.maxDocumentNodes) {
      throw new FlowdocError(
        413,
        'PayloadTooLarge',
        `Document has too many nodes (limit ${limits.maxDocumentNodes})`,
      );
    }
    if (typeof current.node !== 'object' || current.node === null) {
      continue;
    }
    if (visited.has(current.node)) {
      throw invalidDocument('document contains a cycle or shared node object');
    }
    visited.add(current.node);
    if (current.depth > limits.maxDocumentDepth) {
      throw new FlowdocError(
        413,
        'PayloadTooLarge',
        `Document exceeds the maximum depth of ${limits.maxDocumentDepth}`,
      );
    }
    if (isObject(current.node) && Array.isArray(current.node.children)) {
      const children = current.node.children;
      // Bound the queue before enqueuing; a single oversized array must not
      // allocate one pending entry per primitive first.
      if (children.length > limits.maxDocumentNodes) {
        throw new FlowdocError(
          413,
          'PayloadTooLarge',
          `Document has too many nodes (limit ${limits.maxDocumentNodes})`,
        );
      }
      for (let index = children.length - 1; index >= 0; index -= 1) {
        pending.push({node: children[index], depth: current.depth + 1});
      }
    }
  }
}

function cloneState(state: unknown): unknown {
  try {
    return structuredClone(state);
  } catch {
    throw invalidDocument('document state must be structured-cloneable JSON data');
  }
}

// ---------------------------------------------------------------------------
// CSS validation
// ---------------------------------------------------------------------------

const ALLOWED_CSS_PROPERTIES = new Set([
  'color',
  'background-color',
  'font-size',
  'font-family',
  'font-weight',
  'font-style',
  'text-decoration',
  'text-align',
  'line-height',
  'letter-spacing',
  'text-indent',
  'white-space',
  'vertical-align',
  'padding-left',
]);

const UNSAFE_CSS_RE =
  /url\s*\(|expression\s*\(|var\s*\(|calc\s*\(|@import|javascript\s*:|\\|[\u0000-\u001f\u007f-\u009f]/iu;
const NUMBER_SOURCE = String.raw`(?:\d+(?:\.\d+)?|\.\d+)`;
const LENGTH_RE = new RegExp(
  String.raw`^-?(?:0|${NUMBER_SOURCE}(?:px|em|rem|%|pt|pc|in|cm|mm|ex|ch|vw|vh))$`,
  'i',
);
const NON_NEGATIVE_LENGTH_RE = new RegExp(
  String.raw`^(?:0|${NUMBER_SOURCE}(?:px|em|rem|%|pt|pc|in|cm|mm|ex|ch|vw|vh))$`,
  'i',
);
const PLAIN_NUMBER_RE = new RegExp(String.raw`^-?${NUMBER_SOURCE}$`);
const NON_NEGATIVE_NUMBER_RE = new RegExp(String.raw`^${NUMBER_SOURCE}$`);

const COLOR_KEYWORDS = new Set([
  'aqua',
  'black',
  'blue',
  'brown',
  'coral',
  'crimson',
  'currentcolor',
  'cyan',
  'fuchsia',
  'gold',
  'gray',
  'green',
  'grey',
  'indigo',
  'ivory',
  'khaki',
  'lavender',
  'lime',
  'magenta',
  'maroon',
  'navy',
  'olive',
  'orange',
  'orchid',
  'pink',
  'plum',
  'purple',
  'red',
  'salmon',
  'silver',
  'snow',
  'tan',
  'teal',
  'tomato',
  'transparent',
  'turquoise',
  'violet',
  'white',
  'yellow',
]);

function isSafeColor(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (/^#[0-9a-f]+$/.test(normalized)) {
    return [4, 5, 7, 9].includes(normalized.length);
  }
  if (COLOR_KEYWORDS.has(normalized)) {
    return true;
  }
  const rgb = normalized.match(/^rgba?\(\s*([^)]*)\s*\)$/);
  if (rgb !== null) {
    const channels = rgb[1].split(',').map((part) => part.trim());
    if (![3, 4].includes(channels.length)) {
      return false;
    }
    if (normalized.startsWith('rgba(') !== (channels.length === 4)) {
      return false;
    }
    for (const channel of channels.slice(0, 3)) {
      if (!NON_NEGATIVE_NUMBER_RE.test(channel) || Number(channel) > 255) {
        return false;
      }
    }
    return (
      channels.length === 3 ||
      (NON_NEGATIVE_NUMBER_RE.test(channels[3]) && Number(channels[3]) <= 1)
    );
  }
  const hsl = normalized.match(/^hsla?\(\s*([^)]*)\s*\)$/);
  if (hsl !== null) {
    const channels = hsl[1].split(',').map((part) => part.trim());
    if (![3, 4].includes(channels.length)) {
      return false;
    }
    if (normalized.startsWith('hsla(') !== (channels.length === 4)) {
      return false;
    }
    if (!PLAIN_NUMBER_RE.test(channels[0])) {
      return false;
    }
    for (const channel of channels.slice(1, 3)) {
      if (!channel.endsWith('%') || Number(channel.slice(0, -1)) < 0) {
        return false;
      }
      if (
        !NON_NEGATIVE_NUMBER_RE.test(channel.slice(0, -1)) ||
        Number(channel.slice(0, -1)) > 100
      ) {
        return false;
      }
    }
    return (
      channels.length === 3 ||
      (NON_NEGATIVE_NUMBER_RE.test(channels[3]) && Number(channels[3]) <= 1)
    );
  }
  return false;
}

function isSafeFontFamily(value: string): boolean {
  if (value === '' || /[();]/.test(value)) {
    return false;
  }
  return value.split(',').every((entry) => {
    const family = entry.trim();
    if (family.length === 0) {
      return false;
    }
    if (family.startsWith('"') || family.startsWith("'")) {
      const quote = family[0];
      return (
        family.length >= 3 &&
        family.endsWith(quote) &&
        !family.slice(1, -1).includes(quote)
      );
    }
    return /^-?[\p{L}_][\p{L}\p{N}_ -]*$/u.test(family);
  });
}

function hasOnlyKeywords(value: string, allowed: ReadonlySet<string>): boolean {
  const keywords = value.trim().toLowerCase().split(/\s+/);
  return keywords.length > 0 && keywords.every((keyword) => allowed.has(keyword));
}

const FONT_STYLE_KEYWORDS = new Set(['normal', 'italic', 'oblique']);
const TEXT_ALIGN_KEYWORDS = new Set(['left', 'right', 'center', 'justify', 'start', 'end']);
const WHITE_SPACE_KEYWORDS = new Set([
  'normal',
  'nowrap',
  'pre',
  'pre-wrap',
  'pre-line',
  'break-spaces',
]);
const VERTICAL_ALIGN_KEYWORDS = new Set([
  'baseline',
  'sub',
  'super',
  'top',
  'text-top',
  'middle',
  'bottom',
  'text-bottom',
]);
const TEXT_DECORATION_KEYWORDS = new Set([
  'none',
  'underline',
  'overline',
  'line-through',
  'blink',
  'solid',
  'double',
  'dotted',
  'dashed',
  'wavy',
]);

function isSafeCssValue(property: string, value: string): boolean {
  if (
    value === '' ||
    value.length > MAX_STYLE_CHARS ||
    UNSAFE_CSS_RE.test(value) ||
    /[{}<>]/.test(value)
  ) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  switch (property) {
    case 'color':
    case 'background-color':
      return isSafeColor(normalized);
    case 'font-size':
      return (
        NON_NEGATIVE_LENGTH_RE.test(normalized) ||
        new Set([
          'xx-small',
          'x-small',
          'small',
          'medium',
          'large',
          'x-large',
          'xx-large',
          'xxx-large',
          'smaller',
          'larger',
        ]).has(normalized)
      );
    case 'font-family':
      return isSafeFontFamily(value.trim());
    case 'font-weight':
      return (
        ['normal', 'bold', 'bolder', 'lighter'].includes(normalized) ||
        (/^[1-9]00$/.test(normalized) && Number(normalized) <= 900)
      );
    case 'font-style':
      return FONT_STYLE_KEYWORDS.has(normalized);
    case 'text-decoration':
      return (
        hasOnlyKeywords(normalized, TEXT_DECORATION_KEYWORDS) &&
        (!normalized.includes('none') || normalized === 'none')
      );
    case 'text-align':
      return TEXT_ALIGN_KEYWORDS.has(normalized);
    case 'line-height':
      return (
        normalized === 'normal' ||
        NON_NEGATIVE_LENGTH_RE.test(normalized) ||
        NON_NEGATIVE_NUMBER_RE.test(normalized)
      );
    case 'letter-spacing':
      return normalized === 'normal' || LENGTH_RE.test(normalized);
    case 'text-indent':
    case 'padding-left':
      return (
        (property === 'text-indent' ? LENGTH_RE : NON_NEGATIVE_LENGTH_RE).test(
          normalized,
        )
      );
    case 'white-space':
      return WHITE_SPACE_KEYWORDS.has(normalized);
    case 'vertical-align':
      return VERTICAL_ALIGN_KEYWORDS.has(normalized) || LENGTH_RE.test(normalized);
    default:
      return false;
  }
}

type CssDeclaration = {source: string; property: string; value: string};

function sanitizeStyle(
  style: unknown,
  field: string,
  context: ValidationContext,
): string {
  requireBoundedString(style, field, Number.MAX_SAFE_INTEGER);
  // Length and control checks must run before the whitespace fast path, or a
  // string of spaces/newlines bypasses both the length cap and the control
  // character rejection.
  if (style.length > MAX_STYLE_CHARS) {
    if (context.options.mode === 'export') {
      throw invalidDocument(`${field} contains unsafe CSS or exceeds 2048 characters`);
    }
    addWarning(context, `invalid CSS dropped in ${field}`);
    return '';
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(style)) {
    if (context.options.mode === 'export') {
      throw invalidDocument(`${field} contains unsafe CSS or exceeds 2048 characters`);
    }
    addWarning(context, `invalid CSS dropped in ${field}`);
    return '';
  }
  if (style.trim() === '') {
    return style;
  }

  const valid: CssDeclaration[] = [];
  let invalidCount = 0;
  for (const source of style.split(';')) {
    if (source.trim() === '') {
      continue;
    }
    const separator = source.indexOf(':');
    const property = source.slice(0, separator).trim().toLowerCase();
    const value = source.slice(separator + 1).trim();
    if (
      separator <= 0 ||
      !ALLOWED_CSS_PROPERTIES.has(property) ||
      !isSafeCssValue(property, value)
    ) {
      invalidCount += 1;
      if (context.options.mode === 'export') {
        throw invalidDocument(`${field} contains an invalid CSS declaration`);
      }
      addWarning(context, `invalid CSS declaration dropped in ${field}`);
      continue;
    }
    valid.push({source: source.trim(), property, value});
  }
  return invalidCount === 0 ? style : valid.map((entry) => entry.source).join('; ');
}

// ---------------------------------------------------------------------------
// Links, state records, and node-family schemas
// ---------------------------------------------------------------------------

function canonicalizeLink(value: unknown): string {
  if (typeof value !== 'string') {
    throw invalidLink('url must be a string');
  }
  if (value.length > MAX_LINK_CHARS) {
    throw invalidLink(`url exceeds ${MAX_LINK_CHARS} characters`);
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(value)) {
    throw invalidLink('url contains control characters');
  }
  const url = value.trim();
  if (url === '' || url.startsWith('//') || url.includes('\\')) {
    throw invalidLink('empty, protocol-relative, and backslash-containing URLs are not allowed');
  }
  if (/^[#/?]/.test(url) || url.startsWith('./') || url.startsWith('../')) {
    return url;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalidLink('url must be absolute or an allowed relative reference');
  }
  if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsed.protocol)) {
    throw invalidLink(`URL scheme '${parsed.protocol}' is not allowed`);
  }
  if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
    throw invalidLink('HTTP URLs must contain a host');
  }
  return parsed.toString();
}

function addWarning(context: ValidationContext, warning: string): void {
  context.warnings.push(warning);
  if (context.warnings.length > context.options.limits.maxWarnings) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `Document produced too many warnings (limit ${context.options.limits.maxWarnings})`,
    );
  }
}

function validateNodeState(node: NodeRecord, path: string, context: ValidationContext): void {
  if (!hasOwn(node, '$')) {
    return;
  }
  if (!isObject(node.$)) {
    throw invalidDocument(`${path}.$ must be an object`);
  }
  const state: NodeState = node.$;
  if (hasOwn(state, 'blockId')) {
    if (typeof state.blockId !== 'string' || !ID_RE.test(state.blockId)) {
      throw invalidBlockId(`${path}.$.blockId must match ${ID_RE}`);
    }
    if (context.blockIds.has(state.blockId)) {
      throw invalidBlockId(`duplicate block id '${state.blockId}'`);
    }
    context.blockIds.add(state.blockId);
  }

  // Unknown `$` state is preserved for forward compatibility but stays inert.
  // On import, say so instead of silently retaining data a renderer may never
  // read; cap the reporting so hostile key counts cannot flood the warning
  // budget.
  const unknownStateKeys = Object.keys(state).filter(
    (key) => key !== 'blockId' && key !== 'markIds',
  );
  if (unknownStateKeys.length > 0 && context.options.mode === 'import') {
    if (unknownStateKeys.length > MAX_NODE_STATE_KEYS) {
      addWarning(context, `unknown node state keys preserved at ${path}`);
    } else {
      for (const key of unknownStateKeys) {
        addWarning(context, `unknown node state '${key}' preserved at ${path}`);
      }
    }
  }

  if (!hasOwn(state, 'markIds')) {
    return;
  }
  if (!Array.isArray(state.markIds) || state.markIds.length > MAX_MARK_IDS_PER_NODE) {
    throw invalidDocument(
      `${path}.$.markIds must be an array of at most ${MAX_MARK_IDS_PER_NODE} ids`,
    );
  }
  const validMarks: string[] = [];
  for (const mark of state.markIds) {
    if (typeof mark !== 'string' || !ID_RE.test(mark)) {
      if (context.options.mode === 'export') {
        throw invalidDocument(`${path}.$.markIds contains an invalid mark id`);
      }
      addWarning(context, `invalid comment mark ${String(mark)} stripped`);
      continue;
    }
    validMarks.push(mark);
    context.threadIds.add(mark);
    if (
      context.options.threadIds !== undefined &&
      !context.options.threadIds.has(mark)
    ) {
      addWarning(context, `orphan comment mark ${mark}`);
    }
  }
  if (context.options.stripMarks === true) {
    delete state.markIds;
  } else if (validMarks.length !== state.markIds.length) {
    state.markIds = validMarks;
  }
  if (Object.keys(state).length === 0) {
    delete node.$;
  }
}

function validateVersion(node: NodeRecord, type: string, path: string): void {
  if (!hasOwn(node, 'version')) {
    return;
  }
  const version = node.version;
  if (
    !isPositiveInteger(version) ||
    version > KNOWN_NODE_TYPES[type] ||
    ((type === 'lce-image' ||
      type === 'host-anchor' ||
      type === 'autolink' ||
      type === 'mention') &&
      version !== 1)
  ) {
    throw new FlowdocError(
      422,
      'UnsupportedNodeVersion',
      `Unsupported node version ${type}@${String(version)} at ${path}`,
    );
  }
}

function validateElementFields(
  node: NodeRecord,
  type: string,
  path: string,
  context: ValidationContext,
): void {
  if (!Array.isArray(node.children)) {
    throw invalidDocument(`${path}.children must be an array`);
  }
  if (hasOwn(node, 'format')) {
    requireEnum(node.format, ['', 'left', 'start', 'center', 'right', 'end', 'justify'], `${path}.format`);
  }
  if (hasOwn(node, 'indent')) {
    requireIntegerRange(node.indent, `${path}.indent`, 0, MAX_INDENT);
  }
  if (hasOwn(node, 'direction')) {
    if (node.direction !== null) {
      requireEnum(node.direction, ['ltr', 'rtl'], `${path}.direction`);
    }
  }
  if (hasOwn(node, 'textFormat')) {
    requireIntegerRange(node.textFormat, `${path}.textFormat`, 0, MAX_TEXT_FLAGS);
  }
  if (hasOwn(node, 'textStyle')) {
    node.textStyle = sanitizeStyle(node.textStyle, `${path}.textStyle`, context);
  }

  switch (type) {
    case 'section':
      requireBoundedString(
        node.sectionKey,
        `${path}.sectionKey`,
        MAX_SECTION_KEY_CHARS,
        {allowEmpty: false, rejectControls: true},
      );
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(node.sectionKey)) {
        throw invalidDocument(
          `${path}.sectionKey must match ^[a-z][a-z0-9-]{0,63}$`,
        );
      }
      requireBoundedString(node.label, `${path}.label`, MAX_SECTION_LABEL_CHARS, {
        allowEmpty: false,
        rejectControls: true,
      });
      if (hasOwn(node, 'instructions') && node.instructions !== null) {
        requireBoundedString(
          node.instructions,
          `${path}.instructions`,
          MAX_SECTION_INSTRUCTIONS_CHARS,
          {rejectControls: true},
        );
      }
      break;
    case 'heading':
      requireEnum(node.tag, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'], `${path}.tag`);
      break;
    case 'quote':
      if (hasOwn(node, 'shadowRoot') && typeof node.shadowRoot !== 'boolean') {
        throw invalidDocument(`${path}.shadowRoot must be a boolean`);
      }
      break;
    case 'code':
      if (node.language !== null && node.language !== undefined) {
        requireBoundedString(node.language, `${path}.language`, 128, {rejectControls: true});
      }
      if (hasOwn(node, 'theme') && node.theme !== undefined) {
        requireBoundedString(node.theme, `${path}.theme`, 256, {rejectControls: true});
      }
      break;
    case 'list':
      requireEnum(node.listType, ['number', 'bullet', 'check'], `${path}.listType`);
      requireEnum(node.tag, ['ul', 'ol'], `${path}.tag`);
      requireIntegerRange(node.start, `${path}.start`, 1, MAX_LIST_VALUE);
      break;
    case 'listitem':
      requireIntegerRange(node.value, `${path}.value`, 1, MAX_LIST_VALUE);
      if (hasOwn(node, 'checked') && typeof node.checked !== 'boolean') {
        throw invalidDocument(`${path}.checked must be a boolean when present`);
      }
      break;
    case 'link':
      node.url = canonicalizeLink(node.url);
      validateLinkAttributes(node, path);
      break;
    case 'autolink':
      node.url = canonicalizeLink(node.url);
      validateLinkAttributes(node, path);
      if (hasOwn(node, 'isUnlinked') && typeof node.isUnlinked !== 'boolean') {
        throw invalidDocument(`${path}.isUnlinked must be a boolean`);
      }
      break;
    case 'table':
      validateTableFields(node, path);
      break;
    case 'tablerow':
      if (hasOwn(node, 'height')) {
        requirePositiveDimension(node.height, `${path}.height`);
      }
      break;
    case 'tablecell':
      validateTableCellFields(node, path);
      break;
  }
}

function validateLinkAttributes(node: NodeRecord, path: string): void {
  for (const key of ['rel', 'target', 'title'] as const) {
    if (!hasOwn(node, key)) {
      continue;
    }
    const value = node[key];
    if (value === null) {
      continue;
    }
    const maximum = key === 'title' ? MAX_LINK_TITLE_CHARS : 256;
    requireBoundedString(value, `${path}.${key}`, maximum, {rejectControls: true});
    if (key === 'target' && !/^[_A-Za-z0-9.-]+$/.test(value)) {
      throw invalidDocument(`${path}.target contains invalid characters`);
    }
    if (key === 'rel' && !/^[A-Za-z0-9 _-]+$/.test(value)) {
      throw invalidDocument(`${path}.rel contains invalid characters`);
    }
  }
}

function validateTableFields(node: NodeRecord, path: string): void {
  if (hasOwn(node, 'colWidths')) {
    if (
      !Array.isArray(node.colWidths) ||
      node.colWidths.length > MAX_TABLE_COLUMNS
    ) {
      throw invalidDocument(
        `${path}.colWidths must contain at most ${MAX_TABLE_COLUMNS} entries`,
      );
    }
    node.colWidths.forEach((width, index) => {
      requirePositiveDimension(width, `${path}.colWidths[${index}]`);
    });
  }
  for (const key of ['frozenColumnCount', 'frozenRowCount'] as const) {
    if (hasOwn(node, key)) {
      requireIntegerRange(node[key], `${path}.${key}`, 0, MAX_TABLE_COLUMNS);
    }
  }
  if (hasOwn(node, 'rowStriping') && typeof node.rowStriping !== 'boolean') {
    throw invalidDocument(`${path}.rowStriping must be a boolean`);
  }
}

function validateTableCellFields(node: NodeRecord, path: string): void {
  requireIntegerRange(node.headerState, `${path}.headerState`, 0, 3);
  for (const key of ['colSpan', 'rowSpan'] as const) {
    if (hasOwn(node, key)) {
      requireIntegerRange(node[key], `${path}.${key}`, 1, MAX_TABLE_COLUMNS);
    }
  }
  if (hasOwn(node, 'width')) {
    requirePositiveDimension(node.width, `${path}.width`);
  }
  if (hasOwn(node, 'backgroundColor') && node.backgroundColor !== null) {
    requireBoundedString(node.backgroundColor, `${path}.backgroundColor`, 128);
    if (!isSafeColor(node.backgroundColor) || UNSAFE_CSS_RE.test(node.backgroundColor)) {
      throw invalidDocument(`${path}.backgroundColor must be a safe CSS color`);
    }
  }
  if (hasOwn(node, 'verticalAlign')) {
    requireEnum(node.verticalAlign, ['bottom', 'middle'], `${path}.verticalAlign`);
  }
}

function validateTextNode(node: NodeRecord, path: string, context: ValidationContext): void {
  requireBoundedString(node.text, `${path}.text`, MAX_TEXT_CHARS);
  if (hasOwn(node, 'detail')) {
    requireIntegerRange(node.detail, `${path}.detail`, 0, 3);
  }
  if (hasOwn(node, 'format')) {
    requireIntegerRange(node.format, `${path}.format`, 0, MAX_TEXT_FLAGS);
  }
  if (hasOwn(node, 'mode')) {
    requireEnum(node.mode, ['normal', 'token', 'segmented'], `${path}.mode`);
  }
  if (hasOwn(node, 'style')) {
    node.style = sanitizeStyle(node.style, `${path}.style`, context);
  }
}

function validateImageNode(node: NodeRecord, path: string, context: ValidationContext): void {
  if (typeof node.assetId !== 'string' || !UUID_RE.test(node.assetId)) {
    throw invalidAsset(`${path}.assetId must be a UUID`);
  }
  requireBoundedString(node.alt, `${path}.alt`, MAX_ALT_CHARS, {rejectControls: true});
  for (const key of ['width', 'height'] as const) {
    if (node[key] !== null) {
      requirePositiveDimension(node[key], `${path}.${key}`);
    }
  }
  if (
    typeof node.width === 'number' &&
    typeof node.height === 'number' &&
    node.width > context.options.limits.maxTotalPixels / node.height
  ) {
    throw invalidDocument(`${path} dimensions exceed the pixel limit`);
  }
  context.referencedAssetIds.add(node.assetId);
  if (
    context.options.assetIds !== undefined &&
    !context.options.assetIds.has(node.assetId)
  ) {
    throw invalidAsset(`${path} references missing asset '${node.assetId}'`);
  }
}

function hostAnchorProblem(node: NodeRecord): string | null {
  if (
    typeof node.anchorType !== 'string' ||
    node.anchorType.trim() === '' ||
    node.anchorType.length > MAX_ANCHOR_TYPE_CHARS ||
    CONTROL_OR_LINE_BREAK_RE.test(node.anchorType)
  ) {
    return 'anchorType is invalid';
  }
  if (typeof node.ref !== 'string' || node.ref.trim() === '') {
    return 'ref is invalid';
  }
  if (node.ref.length > MAX_ANCHOR_REF_CHARS) {
    return 'ref truncated';
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(node.ref)) {
    return 'ref contains control characters';
  }
  if (
    typeof node.label !== 'string' ||
    node.label.length > MAX_ANCHOR_LABEL_CHARS ||
    CONTROL_OR_LINE_BREAK_RE.test(node.label)
  ) {
    return 'label is invalid';
  }
  if (node.display !== 'inline' && node.display !== 'block') {
    return 'display must be inline or block';
  }
  return null;
}

function mentionProblem(node: NodeRecord): string | null {
  if (
    typeof node.id !== 'string' ||
    node.id.trim() === '' ||
    node.id.length > MAX_MENTION_ID_CHARS
  ) {
    return 'id is invalid';
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(node.id)) {
    return 'id contains control characters';
  }
  if (
    typeof node.label !== 'string' ||
    node.label.trim() === '' ||
    node.label.length > MAX_MENTION_LABEL_CHARS
  ) {
    return 'label is invalid';
  }
  if (CONTROL_OR_LINE_BREAK_RE.test(node.label)) {
    return 'label contains control characters';
  }
  return null;
}

function replaceInvalidMention(
  node: NodeRecord,
  path: string,
  problem: string,
  context: ValidationContext,
): void {
  if (context.options.mode === 'export') {
    throw invalidMention(`${path}: ${problem}`);
  }
  addWarning(context, 'invalid mention replaced with its label');
  const state = hasOwn(node, '$') ? node.$ : undefined;
  const rawLabel = typeof node.label === 'string' ? node.label : '';
  const rawId = typeof node.id === 'string' ? node.id : '';
  const text =
    rawLabel.trim() !== ''
      ? rawLabel
          .slice(0, MAX_MENTION_LABEL_CHARS)
          .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, ' ')
      : `@${rawId.slice(0, MAX_MENTION_ID_CHARS)}`;
  for (const key of Object.keys(node)) {
    delete node[key];
  }
  Object.assign(node, {
    type: 'text',
    version: 1,
    detail: 0,
    format: 0,
    mode: 'normal',
    style: '',
    text,
  });
  if (state !== undefined) {
    node.$ = state;
  }
}

function replaceInvalidHostAnchor(
  node: NodeRecord,
  path: string,
  problem: string,
  context: ValidationContext,
): void {
  if (context.options.mode === 'export') {
    throw invalidAnchor(`${path}: ${problem}`);
  }
  addWarning(
    context,
    problem === 'ref truncated'
      ? 'host anchor ref truncated'
      : 'invalid host anchor replaced with label',
  );
  const state = hasOwn(node, '$') ? node.$ : undefined;
  const label =
    typeof node.label === 'string'
      ? node.label
          .slice(0, MAX_ANCHOR_LABEL_CHARS)
          .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, '')
      : '';
  const display = node.display;
  for (const key of Object.keys(node)) {
    delete node[key];
  }
  if (display === 'block') {
    Object.assign(node, {
      type: 'paragraph',
      version: 1,
      children: [
        {
          type: 'text',
          version: 1,
          detail: 0,
          format: 0,
          mode: 'normal',
          style: '',
          text: label,
        },
      ],
      direction: null,
      format: '',
      indent: 0,
      textFormat: 0,
      textStyle: '',
    });
  } else {
    Object.assign(node, {
      type: 'text',
      version: 1,
      detail: 0,
      format: 0,
      mode: 'normal',
      style: '',
      text: label,
    });
  }
  if (state !== undefined) {
    node.$ = state;
  }
}

function assertAllowedChild(parent: NodeRecord, child: NodeRecord, path: string): void {
  const parentType = parent.type as string;
  const allowedChildren =
    parentType === 'quote' && parent.shadowRoot === true
      ? BLOCK_CHILDREN
      : ALLOWED_CHILDREN[parentType];
  const childType = child.type;
  if (typeof childType !== 'string' || !allowedChildren?.has(childType)) {
    throw invalidDocument(
      `${path}: ${parentType} cannot contain ${String(childType)}`,
    );
  }
  if (childType === 'host-anchor') {
    const expected =
      parentType === 'root' ||
      parentType === 'section' ||
      parentType === 'tablecell'
        ? 'block'
        : 'inline';
    if (child.display !== expected) {
      throw invalidDocument(
        `${path}: ${parentType} requires a ${expected} host anchor`,
      );
    }
  }
}

function visitNode(node: unknown, path: string, context: ValidationContext): void {
  if (!isObject(node)) {
    throw invalidDocument(`${path} must be a node object`);
  }
  if (typeof node.type !== 'string') {
    throw invalidDocument(`${path}.type must be a string`);
  }
  const type = node.type;
  if (!Object.hasOwn(KNOWN_NODE_TYPES, type)) {
    throw new FlowdocError(
      422,
      'UnsupportedNodeType',
      `Unsupported node type '${type}' at ${path}`,
    );
  }
  validateVersion(node, type, path);
  for (const key of Object.keys(node)) {
    if (!NODE_FIELDS[type].has(key)) {
      throw invalidDocument(`${path} contains unknown field '${key}'`);
    }
  }

  if (type === 'host-anchor') {
    const problem = hostAnchorProblem(node);
    if (problem !== null) {
      replaceInvalidHostAnchor(node, path, problem, context);
    }
  }

  if (type === 'mention') {
    const problem = mentionProblem(node);
    if (problem !== null) {
      replaceInvalidMention(node, path, problem, context);
    }
  }

  const currentType = node.type as string;
  validateNodeState(node, path, context);
  if (currentType === 'text' || currentType === 'tab') {
    validateTextNode(node, path, context);
    return;
  }
  if (currentType === 'horizontalrule') {
    return;
  }
  if (currentType === 'lce-image') {
    validateImageNode(node, path, context);
    return;
  }
  if (
    currentType === 'linebreak' ||
    currentType === 'host-anchor' ||
    currentType === 'mention'
  ) {
    return;
  }

  if (!Object.hasOwn(ALLOWED_CHILDREN, currentType)) {
    throw invalidDocument(`${path} has an invalid node type ${currentType}`);
  }
  validateElementFields(node, currentType, path, context);
  const children = node.children as unknown[];
  for (let index = 0; index < children.length; index += 1) {
    const childPath = `${path}.children[${index}]`;
    visitNode(children[index], childPath, context);
    assertAllowedChild(node, children[index] as NodeRecord, childPath);
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

export function validateDocumentState(
  state: unknown,
  options: DocumentValidationOptions,
): DocumentValidationResult {
  rejectPrototypeKeys(state);
  if (!isObject(state) || !hasOwn(state, 'root')) {
    throw invalidDocument('state must be an object with a root node');
  }
  checkDocumentBounds(state.root, options.limits);
  const cloned = cloneState(state);
  if (!isObject(cloned) || !isObject(cloned.root)) {
    throw invalidDocument('state.root must be a node object');
  }
  if (cloned.root.type !== 'root') {
    throw invalidDocument("state.root.type must be 'root'");
  }
  for (const key of Object.keys(cloned)) {
    if (key !== 'root') {
      throw invalidDocument(`state contains unknown top-level field '${key}'`);
    }
  }
  const context: ValidationContext = {
    options,
    referencedAssetIds: new Set<string>(),
    threadIds: new Set<string>(),
    blockIds: new Set<string>(),
    warnings: [],
  };
  visitNode(cloned.root, 'root', context);
  return {
    document: cloned as unknown as SerializedEditorState,
    referencedAssetIds: context.referencedAssetIds,
    threadIds: context.threadIds,
    warnings: context.warnings,
  };
}

export function stripCommentMarks(state: SerializedEditorState): {
  document: SerializedEditorState;
  stripped: number;
} {
  const document = structuredClone(state);
  let stripped = 0;
  const pending: unknown[] = [document];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value !== 'object' || value === null || visited.has(value)) {
      continue;
    }
    visited.add(value);
    const record = value as NodeRecord;
    if (isObject(record.$) && hasOwn(record.$, 'markIds')) {
      stripped += Array.isArray(record.$.markIds) ? record.$.markIds.length : 1;
      delete record.$.markIds;
      if (Object.keys(record.$).length === 0) {
        delete record.$;
      }
    }
    for (const child of Object.values(record)) {
      pending.push(child);
    }
  }
  return {document, stripped};
}

export function remapDocumentState(
  state: SerializedEditorState,
  maps: DocumentRemapMaps,
  options: RemapDocumentStateOptions = {},
): {document: SerializedEditorState; warnings: string[]} {
  const document = structuredClone(state);
  const warnings: string[] = [];
  const orphanMarks = new Set<string>();
  const pending: unknown[] = [document.root];
  const visited = new WeakSet<object>();

  while (pending.length > 0) {
    const value = pending.pop();
    if (!isObject(value) || visited.has(value)) {
      continue;
    }
    visited.add(value);
    if (value.type === 'lce-image' && typeof value.assetId === 'string') {
      const replacement = maps.assetIds.get(value.assetId);
      if (replacement !== undefined) {
        value.assetId = replacement;
      } else if (options.allowMissingAssets !== true) {
        throw invalidAsset(`no remapping exists for asset '${value.assetId}'`);
      }
    }
    if (isObject(value.$) && Array.isArray(value.$.markIds)) {
      const remapped: string[] = [];
      for (const mark of value.$.markIds) {
        if (typeof mark !== 'string' || !ID_RE.test(mark)) {
          warnings.push(`invalid comment mark ${String(mark)} stripped`);
          continue;
        }
        const replacement = maps.threadIds.get(mark);
        if (replacement !== undefined) {
          remapped.push(replacement);
        } else {
          remapped.push(mark);
          if (!orphanMarks.has(mark)) {
            warnings.push(`orphan comment mark ${mark}`);
            orphanMarks.add(mark);
          }
        }
      }
      value.$.markIds = remapped;
      if (remapped.length === 0 && Object.keys(value.$).length === 1) {
        delete value.$;
      }
    }
    if (Array.isArray(value.children)) {
      pending.push(...value.children);
    }
  }
  return {document, warnings};
}
