/**
 * A host-supplied slash command. FlowDoc removes the typed `/query`, then
 * calls `run`. `insertText` inserts plain text at the caret; a host that
 * needs richer behavior can call back into its own services.
 */
export type HostCommand = {
  /** Stable id, also matched by the query. */
  id: string;
  label: string;
  /** Optional right-aligned hint, for example a shortcut. */
  hint?: string;
  /** Extra words that should find this command. */
  keywords?: string[];
  run: (context: CommandContext) => void;
};

export type CommandContext = {
  /** Insert plain text at the caret, replacing the selected range. */
  insertText: (text: string) => void;
};

export type CommandsConfig = {
  items: HostCommand[];
  /** Keep the built-in block/image/anchor commands. Defaults to true. */
  includeBuiltins?: boolean;
};
