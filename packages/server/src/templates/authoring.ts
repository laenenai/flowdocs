import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
} from 'yaml';

import {TemplateValidationError} from './types.js';

/**
 * Tags the YAML 1.2 core schema may attach explicitly. Anything else is a
 * custom/application tag and is rejected so the file stays portable.
 */
const CORE_TAGS: ReadonlySet<string> = new Set([
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:seq',
]);

const ROOT_PATH = '$';
const MAX_TREE_SOURCE_BYTES = 256 * 1024;
const MAX_TREE_YAML_DEPTH = 64;

function fail(path: string, message: string): never {
  throw new TemplateValidationError(path, message);
}

function childPath(base: string, key: string): string {
  return base === ROOT_PATH ? `$.${key}` : `${base}.${key}`;
}

function indexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

/**
 * Reject the YAML features that make a published template non-portable. The
 * `yaml` parser resolves aliases during `toJS`, so the checks must run on the
 * AST before conversion.
 */
function assertPortable(node: unknown, path: string): void {
  if (node === null || node === undefined) {
    return;
  }

  if (isAlias(node)) {
    fail(path, 'aliases are not allowed in template files; inline the value');
  }

  if (isMap(node)) {
    assertNoAnchor(node.anchor, path);
    assertCoreTag(node.tag, path);
    for (const pair of node.items) {
      const key = pair.key;
      if (!isScalar(key) || typeof key.value !== 'string') {
        fail(
          path,
          'mapping keys must be strings; quote the key or use a string slug',
        );
      }
      const pairPath = childPath(path, key.value);
      assertPortable(key, pairPath);
      assertPortable(pair.value, pairPath);
    }
    return;
  }

  if (isSeq(node)) {
    assertNoAnchor(node.anchor, path);
    assertCoreTag(node.tag, path);
    node.items.forEach((item, index) => {
      assertPortable(item, indexPath(path, index));
    });
    return;
  }

  if (isScalar(node)) {
    assertNoAnchor(node.anchor, path);
    assertCoreTag(node.tag, path);
  }
}

function assertNoAnchor(anchor: string | null | undefined, path: string): void {
  if (anchor !== null && anchor !== undefined) {
    fail(path, `anchors are not allowed in template files ("&${anchor}")`);
  }
}

function assertCoreTag(tag: string | null | undefined, path: string): void {
  if (tag !== null && tag !== undefined && !CORE_TAGS.has(tag)) {
    fail(path, `unsupported YAML tag "${tag}"; custom tags are not allowed`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `version` is a SemVer string in the manifest. YAML reads an unquoted `1.0`
 * as a number, so catch it here with a field path before the validator sees a
 * confusingly typed value.
 */
function assertQuotedVersion(value: unknown): void {
  if (!isPlainObject(value) || !('version' in value)) {
    return;
  }
  if (typeof value.version !== 'string') {
    fail(
      '$.version',
      'version must be a quoted string such as "1.0.0"; YAML reads an unquoted number as a number',
    );
  }
}

/** Locate the exact duplicate mapping key so the error carries a field path. */
function findDuplicateKeyPath(node: unknown, path: string): string | null {
  if (isMap(node)) {
    const seen = new Set<string>();
    for (const pair of node.items) {
      const key = pair.key;
      if (!isScalar(key) || typeof key.value !== 'string') {
        continue;
      }
      if (seen.has(key.value)) {
        return childPath(path, key.value);
      }
      seen.add(key.value);
      const nested = findDuplicateKeyPath(pair.value, childPath(path, key.value));
      if (nested !== null) {
        return nested;
      }
    }
    return null;
  }
  if (isSeq(node)) {
    for (const [index, item] of node.items.entries()) {
      const nested = findDuplicateKeyPath(item, indexPath(path, index));
      if (nested !== null) {
        return nested;
      }
    }
  }
  return null;
}

function sourceBytes(text: string): number {
  return Buffer.byteLength(text.replace(/\r\n/g, '\n').normalize('NFC'), 'utf8');
}

function looksLikeTreeJson(text: string): boolean {
  return /["']schema["']\s*:\s*1(?:\s*[,}])/.test(text);
}

function isTreeYamlDocument(contents: unknown): boolean {
  if (!isMap(contents)) return false;
  return contents.items.some(
    (pair) =>
      isScalar(pair.key) &&
      pair.key.value === 'schema' &&
      isScalar(pair.value) &&
      pair.value.value === 1,
  );
}

function assertTreeSourceSize(text: string): void {
  if (sourceBytes(text) > MAX_TREE_SOURCE_BYTES) {
    fail(ROOT_PATH, 'schema-1 source exceeds 262144 normalized UTF-8 bytes');
  }
}

/** Depth counts nested YAML maps/sequences, with the document root at depth 1. */
function assertTreeYamlDepth(node: unknown, path: string, depth = 1): void {
  if (depth > MAX_TREE_YAML_DEPTH) {
    fail(path, `schema-1 YAML exceeds depth ${MAX_TREE_YAML_DEPTH}`);
  }
  if (isMap(node)) {
    for (const pair of node.items) {
      if (isMap(pair.value) || isSeq(pair.value)) {
        assertTreeYamlDepth(pair.value, childPath(path, isScalar(pair.key) ? String(pair.key.value) : 'key'), depth + 1);
      }
    }
    return;
  }
  if (isSeq(node)) {
    node.items.forEach((item, index) => {
      if (isMap(item) || isSeq(item)) {
        assertTreeYamlDepth(item, indexPath(path, index), depth + 1);
      }
    });
  }
}

function parseYaml(text: string, filename: string): unknown {
  let document;
  try {
    document = parseDocument(text, {
      schema: 'core',
      uniqueKeys: true,
      prettyErrors: true,
    });
  } catch (error) {
    fail(
      ROOT_PATH,
      `could not parse ${filename}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (document.errors.length > 0) {
    const first = document.errors[0]!;
    const detail = first.message.split('\n')[0]!.replace(/:$/, '');
    const path =
      first.code === 'DUPLICATE_KEY'
        ? (findDuplicateKeyPath(document.contents, ROOT_PATH) ?? ROOT_PATH)
        : ROOT_PATH;
    fail(path, `could not parse ${filename}: ${detail}`);
  }

  if (isTreeYamlDocument(document.contents)) {
    // The AST supplies the schema before aliases can be expanded or a deep JS
    // object can be materialized. Legacy document-template parsing is unchanged.
    assertTreeSourceSize(text);
    assertTreeYamlDepth(document.contents, ROOT_PATH);
  }

  assertPortable(document.contents, ROOT_PATH);

  const value = document.toJS() as unknown;
  assertQuotedVersion(value);
  return value;
}

function parseJson(text: string, filename: string): unknown {
  // The common JSON spelling is rejected before JSON.parse allocates the value;
  // the post-parse check also covers escaped/whitespace variants.
  if (looksLikeTreeJson(text)) assertTreeSourceSize(text);
  try {
    const value = JSON.parse(text) as unknown;
    if (isPlainObject(value) && value.schema === 1) assertTreeSourceSize(text);
    return value;
  } catch (error) {
    fail(
      ROOT_PATH,
      `could not parse ${filename}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Load an authored template file into a plain JSON value.
 *
 * YAML is an authoring format only: this function never emits YAML, and the
 * returned value is exactly what `parseTemplateManifest` validates. `.yaml`
 * and `.yml` use the YAML 1.2 core schema; `.json` uses `JSON.parse`.
 */
export function loadTemplateSource(text: string, filename: string): unknown {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
    return parseYaml(text, filename);
  }
  if (lower.endsWith('.json')) {
    return parseJson(text, filename);
  }
  fail(
    ROOT_PATH,
    `unsupported template file "${filename}"; expected .yaml, .yml, or .json`,
  );
}
