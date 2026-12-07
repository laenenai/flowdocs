import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  LexicalTypeaheadMenuPlugin,
  MenuOption,
  useBasicTypeaheadTriggerMatch,
} from '@lexical/react/LexicalTypeaheadMenuPlugin';
import {$getSelection, $isRangeSelection, type TextNode} from 'lexical';
import {useCallback, useMemo, useState, type JSX} from 'react';
import {createPortal} from 'react-dom';

import {
  $canMutateSelection,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from '../sections/policy';
import {TableSizePicker} from '../table/TableSizePicker';
import {TypeaheadMenu} from '../typeahead/TypeaheadMenu';
import {queryTextParts} from '../typeahead/queryText';
import {
  applyBlockMenuKind,
  insertTableAtSelection,
  insertTextAtSelection,
} from './blockCommands';
import {buildCommandOptions, type CommandOption} from './commandOptions';
import type {CommandsConfig} from './types';

class CommandMenuOption extends MenuOption {
  command: CommandOption;

  constructor(command: CommandOption) {
    super(command.id);
    this.command = command;
  }
}

export type SlashCommandPluginProps = {
  commands?: CommandsConfig;
  assetsAvailable: boolean;
  anchorsAvailable: boolean;
  sections?: SectionPolicyMap;
  blocks?: BlockPolicyMap;
  readOnly?: boolean;
};

/**
 * The `/` menu. FlowDoc owns the built-in block commands; the host can append
 * its own. Applying a built-in and applying the same choice from the toolbar
 * share one implementation (`applyBlockMenuKind`).
 */
export function SlashCommandPlugin({
  commands,
  assetsAvailable,
  anchorsAvailable,
  sections,
  blocks,
  readOnly = false,
}: SlashCommandPluginProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [query, setQuery] = useState<string | null>(null);
  const [tableAnchor, setTableAnchor] = useState<{left: number; top: number} | null>(
    null,
  );
  const triggerFn = useBasicTypeaheadTriggerMatch('/', {
    maxLength: 24,
    minLength: 0,
  });

  const options = useMemo(
    () =>
      buildCommandOptions({
        includeAnchors: anchorsAvailable,
        includeBuiltins: commands?.includeBuiltins,
        includeImages: assetsAvailable,
        hostCommands: commands?.items,
        query: query ?? '',
      }).map((command) => new CommandMenuOption(command)),
    [
      anchorsAvailable,
      assetsAvailable,
      commands?.includeBuiltins,
      commands?.items,
      query,
    ],
  );

  const onSelectOption = useCallback(
    (
      option: CommandMenuOption,
      textNodeContainingQuery: TextNode | null,
      closeMenu: () => void,
      matchingString: string,
    ) => {
      const allowed = editor
        .getEditorState()
        .read(() => $canMutateSelection(sections ?? {}, blocks ?? {}));

      editor.update(
        () => {
          if (textNodeContainingQuery === null) {
            return;
          }
          const {before, after} = queryTextParts(
            textNodeContainingQuery.getTextContent(),
            matchingString,
          );
          textNodeContainingQuery.setTextContent(before + after);
          textNodeContainingQuery.select(before.length, before.length);
        },
        {discrete: true},
      );

      closeMenu();
      if (!allowed) {
        return;
      }

      const {command} = option;
      if (command.builtin === 'table') {
        const anchorKey = editor.getEditorState().read(() => {
          const selection = $getSelection();
          return $isRangeSelection(selection)
            ? selection.anchor.getNode().getKey()
            : null;
        });
        const rect =
          (anchorKey === null
            ? null
            : editor.getElementByKey(anchorKey)?.getBoundingClientRect()) ??
          editor.getRootElement()?.getBoundingClientRect();
        if (rect !== undefined) {
          setTableAnchor({left: rect.left, top: rect.bottom + 6});
        }
        return;
      }
      if (command.host !== undefined) {
        command.host.run({
          insertText: (text) => insertTextAtSelection(editor, text),
        });
      } else if (command.builtin !== undefined) {
        applyBlockMenuKind(editor, command.builtin);
        editor.focus();
      }
    },
    [blocks, editor, sections],
  );

  if (readOnly) {
    return null;
  }

  const insertTable = (rows: number, columns: number) => {
    const allowed = editor
      .getEditorState()
      .read(() => $canMutateSelection(sections ?? {}, blocks ?? {}));
    if (allowed) {
      insertTableAtSelection(editor, {columns, rows});
      editor.focus();
    }
    setTableAnchor(null);
  };

  return (
    <>
    {tableAnchor !== null ? (
      <TableSizePicker
        anchor={tableAnchor}
        onClose={() => setTableAnchor(null)}
        onSelect={insertTable}
      />
    ) : null}
    <LexicalTypeaheadMenuPlugin<CommandMenuOption>
      menuRenderFn={(anchorElementRef, itemProps) => {
        if (anchorElementRef.current === null) {
          return null;
        }
        return createPortal(
          <TypeaheadMenu
            emptyLabel="No commands"
            itemRef={(index, element) =>
              options[index]?.setRefElement(element)
            }
            items={options.map((option) => ({
              hint: option.command.hint,
              id: option.key,
              label: option.command.label,
            }))}
            label="Commands"
            onHighlight={itemProps.setHighlightedIndex}
            onSelect={(index) => {
              const option = options[index];
              if (option !== undefined) {
                itemProps.selectOptionAndCleanUp(option);
              }
            }}
            selectedIndex={itemProps.selectedIndex}
          />,
          anchorElementRef.current,
        );
      }}
      onQueryChange={setQuery}
      onSelectOption={onSelectOption}
      options={options}
      preselectFirstItem
      triggerFn={triggerFn}
    />
    </>
  );
}
