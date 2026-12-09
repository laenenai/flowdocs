import type {Completion, CompletionSource} from '@codemirror/autocomplete';

import {
  readYamlPath,
  resolveSchemaNode,
  schemaOptions,
  type SchemaOption,
} from './yaml-context.js';

function scanTokenStart(text: string, pos: number): number {
  let start = pos;
  while (start > 0 && /[\w-]/.test(text[start - 1])) start -= 1;
  return start;
}

function toCompletion(option: SchemaOption): Completion {
  return {
    label: option.label,
    type: option.type,
    ...(option.detail ? {detail: option.detail} : {}),
    ...(option.info ? {info: option.info} : {}),
  };
}

/**
 * Builds a CodeMirror completion source from the advisory manifest schema.
 * Returns null when the cursor position resolves to no schema node or the
 * node offers no options, so the editor never shows an empty list.
 */
export function yamlManifestCompletion(
  schema: Record<string, unknown>,
): CompletionSource {
  return (context) => {
    const {state, pos} = context;
    const parsed = readYamlPath(state.doc.toString(), pos);
    const node = resolveSchemaNode(schema, parsed);
    if (node === null) return null;
    const options = schemaOptions(node, parsed);
    if (options.length === 0) return null;
    const prefixStart = scanTokenStart(state.doc.toString(), pos);
    return {
      from: prefixStart,
      options: options.map(toCompletion),
      validFor: /^[\w-]*$/,
    };
  };
}
