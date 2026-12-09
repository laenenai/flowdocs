export type YamlPathSegment = string | '[]';

export type YamlContext = {
  /** Parent path to the mapping or sequence item containing the cursor. */
  path: YamlPathSegment[];
  mode: 'key' | 'value';
  /** Value-mode property name. */
  key: string | null;
  /** Effective mapping indent (dash + 2 for a sequence item line). */
  indent: number;
  /** Keys already present in the current mapping. */
  siblingKeys: string[];
  /** The cursor line is a `- ` item line (resolution appends `[]`). */
  onSequenceItem: boolean;
};

export type SchemaOption = {
  label: string;
  type: 'property' | 'enum' | 'value';
  detail?: string;
  info?: string;
};

type SchemaNode = Record<string, unknown>;
type AncestorFrame = {indent: number; key: string | null};

function objectValue(value: unknown): SchemaNode | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as SchemaNode)
    : null;
}

function mappingColon(content: string): number {
  let quote: '"' | "'" | null = null;
  let bracketDepth = 0;

  for (let index = 0; index < content.length; index += 1) {
    const character = content[index];
    if (quote) {
      if (quote === '"' && character === '\\') {
        index += 1;
      } else if (character === quote) {
        if (quote === "'" && content[index + 1] === "'") {
          index += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '[' || character === '{') {
      bracketDepth += 1;
    } else if (character === ']' || character === '}') {
      bracketDepth = Math.max(0, bracketDepth - 1);
    } else if (
      character === ':' &&
      bracketDepth === 0 &&
      (index === content.length - 1 || /\s/.test(content[index + 1]))
    ) {
      return index;
    }
  }

  return -1;
}

function unquoteKey(key: string): string {
  const trimmed = key.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripDash(content: string): string {
  const rest = content.slice(1);
  return rest.startsWith(' ') ? rest.slice(1) : rest;
}

function leadingSpaces(line: string): number {
  return line.length - line.trimStart().length;
}

function mappingKey(content: string): string | null {
  const colon = mappingColon(content);
  return colon < 0 ? null : unquoteKey(content.slice(0, colon));
}

function popFrames(frames: AncestorFrame[], indent: number): void {
  while (frames.length > 0 && frames[frames.length - 1].indent >= indent) {
    frames.pop();
  }
}

function readSiblingKeys(lines: string[], indent: number): string[] {
  const keys: string[] = [];

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const lineIndent = leadingSpaces(line);
    const content = line.slice(lineIndent);
    if (!content.trim() || content.startsWith('#')) continue;

    if (content === '-' || content.startsWith('- ')) {
      if (lineIndent + 2 === indent) {
        const key = mappingKey(stripDash(content));
        if (key !== null) keys.unshift(key);
      }
      if (lineIndent < indent) break;
      continue;
    }

    if (lineIndent < indent) break;
    if (lineIndent === indent) {
      const key = mappingKey(content);
      if (key !== null) keys.unshift(key);
    }
  }

  return keys;
}

export function readYamlPath(text: string, pos: number): YamlContext {
  const lines = text.slice(0, pos).split('\n');
  const cursorLine = lines[lines.length - 1] ?? '';
  const previousLines = lines.slice(0, -1);
  const cursorIndent = leadingSpaces(cursorLine);
  let content = cursorLine.slice(cursorIndent);
  const onSequenceItem = content === '-' || content.startsWith('- ');
  if (onSequenceItem) content = stripDash(content);

  const indent = onSequenceItem ? cursorIndent + 2 : cursorIndent;
  const colon = mappingColon(content);
  const mode = colon < 0 ? 'key' : 'value';
  const key = colon < 0 ? null : unquoteKey(content.slice(0, colon));
  const frames: AncestorFrame[] = [];

  for (const line of previousLines) {
    const lineIndent = leadingSpaces(line);
    let lineContent = line.slice(lineIndent);
    if (!lineContent.trim() || lineContent.startsWith('#')) continue;

    if (lineContent === '-' || lineContent.startsWith('- ')) {
      popFrames(frames, lineIndent);
      let itemIndent = lineIndent;
      while (lineContent === '-' || lineContent.startsWith('- ')) {
        frames.push({indent: itemIndent, key: null});
        lineContent = stripDash(lineContent);
        itemIndent += 2;
      }
      const itemKey = mappingKey(lineContent);
      if (itemKey !== null) frames.push({indent: itemIndent, key: itemKey});
      continue;
    }

    const ancestorKey = mappingKey(lineContent);
    if (ancestorKey !== null) {
      popFrames(frames, lineIndent);
      frames.push({indent: lineIndent, key: ancestorKey});
    }
  }

  const ancestors = [...frames];
  popFrames(ancestors, onSequenceItem ? cursorIndent : indent);

  return {
    path: ancestors.map((frame) => frame.key ?? '[]'),
    mode,
    key,
    indent,
    siblingKeys: onSequenceItem ? [] : readSiblingKeys(previousLines, indent),
    onSequenceItem,
  };
}

function dereference(root: SchemaNode, value: SchemaNode): SchemaNode {
  let node = value;
  const seen = new Set<string>();

  while (typeof node.$ref === 'string' && node.$ref.startsWith('#/definitions/')) {
    const ref = node.$ref;
    if (seen.has(ref)) return node;
    seen.add(ref);
    const definitions = objectValue(root.definitions);
    const target = objectValue(definitions?.[ref.slice('#/definitions/'.length)]);
    if (!target) return node;
    node = target;
  }

  return node;
}

function alternatives(node: SchemaNode): SchemaNode[] {
  return ['oneOf', 'anyOf'].flatMap((keyword) => {
    const branches = node[keyword];
    return Array.isArray(branches)
      ? branches.map(objectValue).filter((branch): branch is SchemaNode => branch !== null)
      : [];
  });
}

// Path-based cycle guard: `visited` holds the schema nodes on the current
// recursion path, so a node reached again on the same path is returned as-is
// instead of being walked forever, while shared DAG nodes on different paths
// are still merged normally.
function mergeAlternatives(
  root: SchemaNode,
  value: SchemaNode,
  visited: Set<SchemaNode> = new Set(),
): SchemaNode {
  const node = dereference(root, value);
  const branches = alternatives(node);
  if (branches.length === 0 || visited.has(node)) return node;

  visited.add(node);
  const directProperties = objectValue(node.properties);
  let properties = directProperties ? {...directProperties} : undefined;
  let items = objectValue(node.items);

  for (const branchValue of branches) {
    const branch = mergeAlternatives(root, branchValue, visited);
    const branchProperties = objectValue(branch.properties);
    if (branchProperties) {
      const mergedProperties = properties ?? {};
      properties = mergedProperties;
      for (const [key, property] of Object.entries(branchProperties)) {
        const existing = objectValue(mergedProperties[key]);
        const collision = objectValue(property);
        mergedProperties[key] = existing && collision
          ? {oneOf: [existing, collision]}
          : property;
      }
    }
    if (!items) items = objectValue(branch.items);
  }
  visited.delete(node);

  return {
    ...node,
    ...(properties ? {properties} : {}),
    ...(items ? {items} : {}),
  };
}

function resolveProperty(root: SchemaNode, value: SchemaNode, key: string): SchemaNode | null {
  const node = dereference(root, value);
  const directProperties = objectValue(node.properties);
  const directProperty = objectValue(directProperties?.[key]);
  if (directProperty) return directProperty;

  const merged = mergeAlternatives(root, node);
  const properties = objectValue(merged.properties);
  const property = objectValue(properties?.[key]);
  if (property) return property;

  return objectValue(merged.additionalProperties);
}

function resolveItems(root: SchemaNode, value: SchemaNode): SchemaNode | null {
  const node = dereference(root, value);
  return objectValue(node.items) ?? objectValue(mergeAlternatives(root, node).items);
}

export function resolveSchemaNode(
  schema: Record<string, unknown>,
  context: YamlContext,
): Record<string, unknown> | null {
  let node: SchemaNode | null = schema;

  for (const segment of context.path) {
    if (!node) return null;
    node = segment === '[]'
      ? resolveItems(schema, node)
      : resolveProperty(schema, node, segment);
  }

  if (node && context.onSequenceItem) node = resolveItems(schema, node);
  if (node && context.mode === 'value') {
    if (context.key === null) return null;
    node = resolveProperty(schema, node, context.key);
  }

  if (!node) return null;
  const merged = mergeAlternatives(schema, node);
  const items = objectValue(merged.items);
  return items ? {...merged, items: mergeAlternatives(schema, items)} : merged;
}

function optionDetail(property: SchemaNode): string | undefined {
  if (typeof property.$ref === 'string') return property.$ref.split('/').pop();
  if ('const' in property || Array.isArray(property.enum)) return 'enum';
  if (typeof property.type === 'string') return property.type;
  if (objectValue(property.properties)) return 'object';
  if (objectValue(property.items)) return 'array';

  // A bare {oneOf: [...]} wrapper is produced by mergeAlternatives when two
  // branches declare the same key. Derive a detail from the branches so the
  // collision does not silently lose its metadata.
  const branches = alternatives(property);
  if (branches.length === 0) return undefined;
  if (branches.some((branch) => 'const' in branch || Array.isArray(branch.enum))) return 'enum';
  const [first] = branches;
  if (typeof first.$ref === 'string') return first.$ref.split('/').pop();
  if (typeof first.type === 'string') return first.type;
  if (objectValue(first.properties)) return 'object';
  if (objectValue(first.items)) return 'array';
  return undefined;
}

function optionInfo(node: SchemaNode): {info?: string} {
  return typeof node.description === 'string' ? {info: node.description} : {};
}

// Same path-based cycle guard as mergeAlternatives: a node already on the
// current recursion path is skipped instead of being walked forever.
function enumValues(
  node: SchemaNode,
  values: unknown[],
  visited: Set<SchemaNode> = new Set(),
): void {
  if (visited.has(node)) return;
  visited.add(node);
  if ('const' in node) values.push(node.const);
  if (Array.isArray(node.enum)) values.push(...node.enum);
  for (const branch of alternatives(node)) enumValues(branch, values, visited);
  visited.delete(node);
}

export function schemaOptions(
  node: Record<string, unknown> | null,
  context: YamlContext,
): SchemaOption[] {
  if (!node) return [];

  if (context.mode === 'key') {
    const properties = objectValue(node.properties);
    if (!properties) return [];
    const siblings = new Set(context.siblingKeys);

    return Object.entries(properties)
      .filter(([key]) => !siblings.has(key))
      .map(([label, value]) => {
        const property = objectValue(value) ?? {};
        const detail = optionDetail(property);
        return {
          label,
          type: 'property',
          ...(detail ? {detail} : {}),
          ...optionInfo(property),
        };
      });
  }

  const values: unknown[] = [];
  enumValues(node, values);
  if (node.type === 'array') {
    const items = objectValue(node.items);
    if (items) enumValues(items, values);
  }
  const hasBoolean = node.type === 'boolean' || alternatives(node).some((branch) => branch.type === 'boolean');
  if (hasBoolean) values.push(true, false);

  const seen = new Set<string>();
  return values.flatMap((value): SchemaOption[] => {
    const label = String(value);
    if (seen.has(label)) return [];
    seen.add(label);
    return [{
      label,
      type: typeof value === 'boolean' && !('const' in node) && !Array.isArray(node.enum)
        ? 'value'
        : 'enum',
      ...optionInfo(node),
    }];
  });
}
