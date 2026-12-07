import type {BlockMenuCommandKind} from './blockCommands';
import type {HostCommand} from './types';

export type CommandOption = {
  id: string;
  label: string;
  hint?: string;
  /** Built-in commands are applied by FlowDoc; host commands call `run`. */
  builtin?: BlockMenuCommandKind;
  host?: HostCommand;
};

type BuiltinDefinition = {
  id: BlockMenuCommandKind;
  label: string;
  hint: string;
  keywords: string[];
};

const BUILTINS: readonly BuiltinDefinition[] = [
  {id: 'paragraph', label: 'Paragraph', hint: '¶', keywords: ['text', 'body']},
  {id: 'h1', label: 'Heading 1', hint: '#', keywords: ['title', 'heading']},
  {id: 'h2', label: 'Heading 2', hint: '##', keywords: ['subtitle']},
  {id: 'h3', label: 'Heading 3', hint: '###', keywords: ['section']},
  {id: 'quote', label: 'Quote', hint: '❝', keywords: ['blockquote']},
  {id: 'bullet', label: 'Bullet list', hint: '•', keywords: ['unordered', 'list']},
  {id: 'number', label: 'Numbered list', hint: '1.', keywords: ['ordered', 'list']},
  {id: 'check', label: 'Check list', hint: '☑', keywords: ['todo', 'task', 'list']},
  {id: 'divider', label: 'Divider', hint: '—', keywords: ['rule', 'separator', 'hr']},
  {id: 'table', label: 'Table', hint: '3×3', keywords: ['grid', 'rows', 'columns']},
];

const IMAGE: BuiltinDefinition = {
  id: 'image',
  label: 'Image',
  hint: 'Upload',
  keywords: ['picture', 'photo', 'asset'],
};

const ANCHOR: BuiltinDefinition = {
  id: 'anchor',
  label: 'Host anchor',
  hint: 'Inline',
  keywords: ['reference', 'record', 'link'],
};

function matches(
  query: string,
  fields: Array<string | undefined>,
): boolean {
  if (query === '') {
    return true;
  }
  return fields.some((field) => field?.toLowerCase().includes(query) === true);
}

/**
 * The option list for the current `/` query. Host commands are appended so a
 * host can extend the menu without replacing FlowDoc's block commands.
 */
export function buildCommandOptions(input: {
  query: string;
  includeImages: boolean;
  includeAnchors: boolean;
  hostCommands?: HostCommand[];
  includeBuiltins?: boolean;
}): CommandOption[] {
  const query = input.query.trim().toLowerCase();
  const options: CommandOption[] = [];

  if (input.includeBuiltins !== false) {
    const definitions = [
      ...BUILTINS,
      ...(input.includeImages ? [IMAGE] : []),
      ...(input.includeAnchors ? [ANCHOR] : []),
    ];
    for (const definition of definitions) {
      if (
        matches(query, [
          definition.id,
          definition.label,
          ...definition.keywords,
        ])
      ) {
        options.push({
          id: definition.id,
          label: definition.label,
          hint: definition.hint,
          builtin: definition.id,
        });
      }
    }
  }

  for (const command of input.hostCommands ?? []) {
    if (matches(query, [command.id, command.label, ...(command.keywords ?? [])])) {
      options.push({
        id: command.id,
        label: command.label,
        hint: command.hint,
        host: command,
      });
    }
  }

  return options;
}
