import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  LexicalTypeaheadMenuPlugin,
  MenuOption,
  useBasicTypeaheadTriggerMatch,
} from '@lexical/react/LexicalTypeaheadMenuPlugin';
import {
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  type TextNode,
} from 'lexical';
import {useCallback, useEffect, useMemo, useState, type JSX} from 'react';
import {createPortal} from 'react-dom';

import {
  $canMutateSelection,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from '../sections/policy';
import {TypeaheadMenu} from '../typeahead/TypeaheadMenu';
import {queryTextParts} from '../typeahead/queryText';
import {
  $createMentionNode,
  normalizeMentionPayload,
} from './MentionNode';
import type {MentionCandidate, MentionsConfig} from './types';

const DEFAULT_MAX_RESULTS = 8;
const MAX_DETAIL_LENGTH = 120;
const SEARCH_DEBOUNCE_MS = 80;

class MentionMenuOption extends MenuOption {
  candidate: MentionCandidate;

  constructor(candidate: MentionCandidate) {
    super(candidate.id);
    this.candidate = candidate;
  }
}

export type MentionPluginProps = {
  config: MentionsConfig;
  sections?: SectionPolicyMap;
  blocks?: BlockPolicyMap;
  readOnly?: boolean;
};

function sanitizeCandidates(
  result: unknown,
  maxResults: number,
): MentionCandidate[] {
  if (!Array.isArray(result)) {
    return [];
  }
  const seen = new Set<string>();
  const candidates: MentionCandidate[] = [];
  for (const value of result) {
    const normalized = normalizeMentionPayload(value);
    if (normalized === null || seen.has(normalized.id)) {
      continue;
    }
    const detail =
      typeof value === 'object' && value !== null &&
      typeof (value as {detail?: unknown}).detail === 'string'
        ? ((value as {detail: string}).detail.slice(0, MAX_DETAIL_LENGTH))
        : undefined;
    seen.add(normalized.id);
    candidates.push({...normalized, detail});
    if (candidates.length >= maxResults) {
      break;
    }
  }
  return candidates;
}

/**
 * The `@` menu. The host searches its own directory; FlowDoc debounces the
 * query, aborts stale requests, validates every candidate, and inserts only
 * the opaque `{id, label}` pair into the document.
 */
export function MentionPlugin({
  config,
  sections,
  blocks,
  readOnly = false,
}: MentionPluginProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [query, setQuery] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<MentionCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const maxResults = config.maxResults ?? DEFAULT_MAX_RESULTS;
  const triggerFn = useBasicTypeaheadTriggerMatch('@', {
    maxLength: 40,
    minLength: 0,
  });

  useEffect(() => {
    if (query === null) {
      setCandidates([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    const timer = setTimeout(() => {
      Promise.resolve(config.search(query, controller.signal))
        .then((result) => {
          if (!active || controller.signal.aborted) {
            return;
          }
          setCandidates(sanitizeCandidates(result, maxResults));
          setLoading(false);
        })
        .catch(() => {
          if (!active || controller.signal.aborted) {
            return;
          }
          setCandidates([]);
          setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [config, maxResults, query]);

  const options = useMemo(
    () => candidates.map((candidate) => new MentionMenuOption(candidate)),
    [candidates],
  );

  const onSelectOption = useCallback(
    (
      option: MentionMenuOption,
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
          textNodeContainingQuery.setTextContent(before);
          textNodeContainingQuery.select(before.length, before.length);
          if (!allowed) {
            return;
          }
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertNodes([
              $createMentionNode(option.candidate),
              $createTextNode(after === '' ? ' ' : ` ${after}`),
            ]);
          }
        },
        {discrete: true},
      );

      closeMenu();
      if (allowed) {
        editor.focus();
      }
    },
    [blocks, editor, sections],
  );

  if (readOnly) {
    return null;
  }

  return (
    <LexicalTypeaheadMenuPlugin<MentionMenuOption>
      menuRenderFn={(anchorElementRef, itemProps) => {
        if (anchorElementRef.current === null) {
          return null;
        }
        return createPortal(
          <TypeaheadMenu
            emptyLabel="No people found"
            itemRef={(index, element) =>
              options[index]?.setRefElement(element)
            }
            items={options.map((option) => ({
              detail: option.candidate.detail,
              id: option.key,
              label: option.candidate.label,
            }))}
            label="People"
            loading={loading}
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
  );
}
