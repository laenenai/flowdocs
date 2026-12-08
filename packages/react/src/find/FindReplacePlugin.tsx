import {$getBlockId} from '@lexical/extension';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $createRangeSelection,
  $getDOMTextNode,
  $getNodeByKey,
  $getRoot,
  $isTextNode,
  $setSelection,
  type LexicalEditor,
  type TextNode,
} from 'lexical';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import {
  applyTextEdits,
  FIND_MAX_MATCHES,
  FIND_MAX_SCAN_BYTES,
  findMatches,
  FindLimitError,
  lockedBlockIds,
  planReplaceAll,
  resolveCurrentIndex,
  type FindMatch,
  type FindTextSegment,
  type TextEdit,
} from './findMatches';
import {runWithCollaborationPreflight} from '../collaboration-limits';
import {
  $blockForNode,
  canEditSection,
  isBlockLocked,
  sectionForNode,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from '../sections/policy';
import './find-replace.css';

export const FIND_MATCH_HIGHLIGHT = 'lce-find-match';
export const FIND_CURRENT_HIGHLIGHT = 'lce-find-current';

export type CollaborationReplacementProvider = {
  sendStateless(payload: string): void;
  on(event: 'stateless', listener: (event: {payload: string}) => void): unknown;
  off(event: 'stateless', listener: (event: {payload: string}) => void): unknown;
};

export type FindReplacePluginProps = {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  sections?: SectionPolicyMap;
  blocks?: BlockPolicyMap;
  readOnly?: boolean;
  provider?: CollaborationReplacementProvider;
};

type ReplacementResponse = {
  replaced: number;
  stale: number;
};

function preflightTargets(edits: readonly TextEdit[]) {
  return edits.map((edit, index) => ({
    id: `${edit.nodeKey}:${edit.start}:${edit.end}:${index}`,
    replacement: edit.replacement,
  }));
}

function preflightError(code: 'ReplacePayloadTooLarge' | 'YjsUpdateTooLarge'): string {
  return code === 'ReplacePayloadTooLarge'
    ? 'Replacement payload exceeds 64 KiB'
    : 'Yjs update exceeds 256 KiB';
}

function requestReplacement(
  provider: CollaborationReplacementProvider,
  edits: readonly TextEdit[],
): Promise<ReplacementResponse> {
  const operationId = globalThis.crypto?.randomUUID?.() ??
    `replace-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      provider.off('stateless', onStateless);
    };
    const onStateless = ({payload}: {payload: string}) => {
      let response: Record<string, unknown>;
      try {
        response = JSON.parse(payload) as Record<string, unknown>;
      } catch {
        return;
      }
      if (response.type !== 'flowdoc.replace-all.result' || response.operationId !== operationId) return;
      cleanup();
      if (response.ok === true && typeof response.replaced === 'number' && typeof response.stale === 'number') {
        resolve({replaced: response.replaced, stale: response.stale});
      } else {
        reject(new Error(typeof response.message === 'string' ? response.message : 'Replacement failed'));
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Replacement timed out; retry'));
    }, 10_000);
    provider.on('stateless', onStateless);
    provider.sendStateless(JSON.stringify({
      type: 'flowdoc.replace-all', operationId,
      edits: edits.map((edit) => ({
        nodeKey: edit.nodeKey, start: edit.start, end: edit.end,
        expected: edit.expected, replacement: edit.replacement,
        blockId: edit.blockId, textIndex: edit.blockTextIndex,
      })),
    }));
  });
}

type RangeHighlightConstructor = new (...ranges: Range[]) => unknown;

type HighlightRegistry = {
  set: (name: string, highlight: unknown) => void;
  delete: (name: string) => void;
};

type HighlightResult = 'css' | 'selection' | 'none';

const NO_SECTIONS: SectionPolicyMap = {};
const NO_BLOCKS: BlockPolicyMap = {};

const SCAN_LIMIT_MESSAGE = `Search text exceeds the ${
  FIND_MAX_SCAN_BYTES / (1024 * 1024)
} MiB limit; narrow the document to search.`;
const MATCH_LIMIT_MESSAGE = `Showing the first ${FIND_MAX_MATCHES.toLocaleString(
  'en-US',
)} matches; refine the search to replace.`;

function highlightRegistry(): HighlightRegistry | null {
  const css = (globalThis as {CSS?: {highlights?: HighlightRegistry}}).CSS;
  return css?.highlights ?? null;
}

function highlightConstructor(): RangeHighlightConstructor | null {
  const ctor = (globalThis as {Highlight?: RangeHighlightConstructor})
    .Highlight;
  return typeof ctor === 'function' ? ctor : null;
}

/** Removes the ranges this plugin owns; other highlights are left alone. */
export function clearFindHighlights(): void {
  const registry = highlightRegistry();
  if (registry === null) {
    return;
  }
  registry.delete(FIND_MATCH_HIGHLIGHT);
  registry.delete(FIND_CURRENT_HIGHLIGHT);
}

function rangeForMatch(
  editor: LexicalEditor,
  match: FindMatch,
): Range | null {
  return editor.getEditorState().read(() => {
    const node = $getNodeByKey(match.nodeKey);
    if (!$isTextNode(node)) {
      return null;
    }
    const keyedDOM = editor.getElementByKey(match.nodeKey);
    if (keyedDOM === null) {
      return null;
    }
    const textDOM = $getDOMTextNode(node, keyedDOM, editor);
    if (textDOM === null) {
      return null;
    }
    if (
      match.start < 0 ||
      match.end > textDOM.length ||
      match.start > match.end
    ) {
      return null;
    }
    const range = textDOM.ownerDocument.createRange();
    range.setStart(textDOM, match.start);
    range.setEnd(textDOM, match.end);
    return range;
  });
}

function selectDOMRange(range: Range, editor: LexicalEditor): void {
  const ownerDocument = editor.getRootElement()?.ownerDocument ?? null;
  const active = ownerDocument?.activeElement;
  // Keep the search/replace inputs usable while CSS highlights are missing;
  // navigation still sets the Lexical selection.
  if (
    active !== null &&
    active !== undefined &&
    (active.tagName === 'INPUT' ||
      active.tagName === 'TEXTAREA' ||
      (active as HTMLElement).isContentEditable)
  ) {
    return;
  }
  const selection = ownerDocument?.getSelection?.() ?? null;
  if (selection === null) {
    return;
  }
  try {
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // A detached range is not worth surfacing; navigation already worked.
  }
}

/**
 * Highlights every match without touching the document. The CSS Custom
 * Highlight API is preferred because it never mutates the editor DOM; hosts
 * without it fall back to selecting the current match.
 */
export function applyFindHighlights(
  editor: LexicalEditor,
  matches: readonly FindMatch[],
  currentIndex: number,
): HighlightResult {
  clearFindHighlights();
  if (matches.length === 0) {
    return 'none';
  }

  const registry = highlightRegistry();
  const HighlightCtor = highlightConstructor();
  if (registry !== null && HighlightCtor !== null) {
    const ranges: Range[] = [];
    for (const match of matches) {
      const range = rangeForMatch(editor, match);
      if (range !== null) {
        ranges.push(range);
      }
    }
    if (ranges.length > 0) {
      try {
        registry.set(FIND_MATCH_HIGHLIGHT, new HighlightCtor(...ranges));
        const current = matches[currentIndex];
        if (current !== undefined) {
          const currentRange = rangeForMatch(editor, current);
          if (currentRange !== null) {
            registry.set(
              FIND_CURRENT_HIGHLIGHT,
              new HighlightCtor(currentRange),
            );
          }
        }
        return 'css';
      } catch {
        // A partial registry or a detached range falls through to the
        // selection fallback instead of taking down the editor.
      }
    }
  }

  const current = matches[currentIndex];
  if (current !== undefined) {
    const range = rangeForMatch(editor, current);
    if (range !== null) {
      selectDOMRange(range, editor);
      return 'selection';
    }
  }
  return 'none';
}

function $collectSegments(): FindTextSegment[] {
  const segments: FindTextSegment[] = [];
  const ordinals = new Map<string, number>();
  for (const node of $getRoot().getAllTextNodes()) {
    const block = $blockForNode(node);
    const blockId = block === null ? null : $getBlockId(block);
    const ordinalKey = blockId ?? '<root>';
    const blockTextIndex = ordinals.get(ordinalKey) ?? 0;
    ordinals.set(ordinalKey, blockTextIndex + 1);
    segments.push({
      blockId,
      blockTextIndex,
      nodeKey: node.getKey(),
      sectionKey: sectionForNode(node),
      text: node.getTextContent(),
    });
  }
  return segments;
}

function $isNodeEligible(
  node: TextNode,
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
  readOnly: boolean,
): boolean {
  if (readOnly) {
    return false;
  }
  if (!canEditSection(sections, sectionForNode(node))) {
    return false;
  }
  const block = $blockForNode(node);
  const blockId = block === null ? null : $getBlockId(block);
  return !isBlockLocked(lockedBlockIds(blocks), blockId);
}

function focusEditorRoot(editor: LexicalEditor): void {
  // Lexical's `focus()` only makes the selection dirty; it does not call
  // HTMLElement.focus(), so move DOM focus explicitly for hosts that navigate
  // from a toolbar or input.
  editor.getRootElement()?.focus({preventScroll: true});
  editor.focus();
}

function groupEditsByNode(edits: readonly TextEdit[]): Map<string, TextEdit[]> {
  const grouped = new Map<string, TextEdit[]>();
  for (const edit of edits) {
    const current = grouped.get(edit.nodeKey);
    if (current === undefined) {
      grouped.set(edit.nodeKey, [edit]);
    } else {
      current.push(edit);
    }
  }
  return grouped;
}

function replaceAllStatus(
  replaced: number,
  policySkipped: number,
  stale: number,
): string {
  const skipped = policySkipped + stale;
  if (skipped === 0) {
    return `Replaced ${replaced}`;
  }
  const reason =
    policySkipped > 0 && stale > 0
      ? 'locked/read-only or changed'
      : policySkipped > 0
        ? 'locked/read-only'
        : 'changed';
  return `Replaced ${replaced} · ${skipped} skipped (${reason})`;
}

/**
 * Search and replace over the live document. The plugin owns no document
 * state: the query, replacement, and open state are React state. Collaboration
 * replacements run on the server; standalone editors retain `editor.update`.
 */
export function FindReplacePlugin({
  open,
  onOpen,
  onClose,
  sections = NO_SECTIONS,
  blocks = NO_BLOCKS,
  readOnly = false,
  provider,
}: FindReplacePluginProps): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [matches, setMatches] = useState<FindMatch[]>([]);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const [truncated, setTruncated] = useState(false);
  const [limitNotice, setLimitNotice] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const queryInputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousMatchRef = useRef<FindMatch | null>(null);
  const wasOpenRef = useRef(open);

  const refresh = useCallback(() => {
    // Closed bars should not scan the document on every keystroke.
    if (!open) {
      previousMatchRef.current = null;
      setMatches([]);
      setCurrentIndex(-1);
      setTruncated(false);
      setLimitNotice(null);
      return;
    }
    const segments = editor.getEditorState().read(() => $collectSegments());
    let next: FindMatch[];
    try {
      const result = findMatches(segments, query, {
        blocks,
        matchCase,
        readOnly,
        sections,
      });
      next = result.matches;
      setTruncated(result.truncated);
      setLimitNotice(result.truncated ? MATCH_LIMIT_MESSAGE : null);
    } catch (error) {
      if (!(error instanceof FindLimitError)) {
        throw error;
      }
      // The client cap is an early abort; the server remains authoritative.
      previousMatchRef.current = null;
      setMatches([]);
      setCurrentIndex(-1);
      setTruncated(false);
      setLimitNotice(SCAN_LIMIT_MESSAGE);
      return;
    }
    const index = resolveCurrentIndex(previousMatchRef.current, next);
    previousMatchRef.current = index === -1 ? null : next[index] ?? null;
    setMatches(next);
    setCurrentIndex(index);
  }, [blocks, editor, matchCase, open, query, readOnly, sections]);

  useEffect(() => {
    refresh();
    return editor.registerUpdateListener(({dirtyElements, dirtyLeaves}) => {
      // Selection-only updates do not change the search results.
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
        return;
      }
      refresh();
    });
  }, [editor, refresh]);

  // Opening focuses the query and selects the previous term so typing
  // replaces it, matching the browser find affordance.
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const input = queryInputRef.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
  }, [open]);

  // Closing focuses the editor only after the panel has unmounted; focusing
  // while the input still owns focus would let unmounting it blur to <body>.
  useEffect(() => {
    if (wasOpenRef.current && !open) {
      focusEditorRoot(editor);
    }
    wasOpenRef.current = open;
  }, [editor, open]);

  useEffect(() => {
    applyFindHighlights(editor, open ? matches : [], currentIndex);
    return () => {
      clearFindHighlights();
    };
  }, [currentIndex, editor, matches, open]);

  useEffect(() => {
    if (typeof document === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && key === 'f' && !event.altKey) {
        const root = editor.getRootElement();
        const active = document.activeElement;
        const inEditor =
          root !== null &&
          active !== null &&
          root.contains(active);
        const inPanel =
          panelRef.current !== null &&
          active !== null &&
          panelRef.current.contains(active);
        if (!open && !inEditor && !inPanel) {
          return;
        }
        event.preventDefault();
        if (!open) {
          onOpen();
        } else {
          const input = queryInputRef.current;
          if (input !== null) {
            input.focus();
            input.select();
          }
        }
        return;
      }

      if (event.key === 'Escape' && open) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [editor, onClose, onOpen, open]);

  const currentMatch =
    currentIndex >= 0 && currentIndex < matches.length
      ? matches[currentIndex] ?? null
      : null;
  const editorReadOnly = readOnly || !editor.isEditable();
  const canReplaceCurrent =
    !editorReadOnly &&
    !truncated &&
    currentMatch !== null &&
    currentMatch.eligible &&
    replacement !== '';
  const canReplaceAll =
    !editorReadOnly &&
    !truncated &&
    matches.length > 0 &&
    replacement !== '';

  const selectMatch = useCallback(
    (index: number, focusEditor: boolean) => {
      const match = matches[index];
      if (match === undefined) {
        return;
      }
      previousMatchRef.current = match;
      setCurrentIndex(index);
      setStatus(null);

      if (focusEditor) {
        // Focus before setting the range: Lexical's focus() seeds a default
        // selection when the editor has none, and a later update overwrites
        // it with the match we actually want.
        focusEditorRoot(editor);
      }

      let selected = false;
      editor.update(
        () => {
          const node = $getNodeByKey(match.nodeKey);
          if (!$isTextNode(node)) {
            return;
          }
          const text = node.getTextContent();
          if (text.slice(match.start, match.end) !== match.text) {
            return;
          }
          const selection = $createRangeSelection();
          selection.anchor.set(node.getKey(), match.start, 'text');
          selection.focus.set(node.getKey(), match.end, 'text');
          $setSelection(selection);
          selected = true;
        },
        {discrete: true},
      );

      if (!selected) {
        setStatus('The document changed; search again.');
        return;
      }

      const scroll = () => {
        const element = editor.getElementByKey(match.nodeKey);
        element?.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(scroll);
      } else {
        scroll();
      }
    },
    [editor, matches],
  );

  const goTo = useCallback(
    (delta: number, focusEditor: boolean) => {
      if (matches.length === 0) {
        return;
      }
      const next =
        currentIndex < 0
          ? delta > 0
            ? 0
            : matches.length - 1
          : (currentIndex + delta + matches.length) % matches.length;
      selectMatch(next, focusEditor);
    },
    [currentIndex, matches.length, selectMatch],
  );

  const replaceCurrent = useCallback(async () => {
    if (truncated) {
      setStatus(MATCH_LIMIT_MESSAGE);
      return;
    }
    if (currentMatch === null || replacement === '' || editorReadOnly) {
      return;
    }
    const edit = {
      blockId: currentMatch.blockId,
      blockTextIndex: currentMatch.blockTextIndex,
      nodeKey: currentMatch.nodeKey,
      start: currentMatch.start,
      end: currentMatch.end,
      expected: currentMatch.text,
      replacement,
    };
    const preflight = runWithCollaborationPreflight(
      preflightTargets([edit]),
      () => [edit],
    );
    if (!preflight.ok) {
      setStatus(preflightError(preflight.code));
      return;
    }
    if (provider !== undefined) {
      try {
        const response = await requestReplacement(provider, preflight.result);
        setStatus(response.replaced === 1 ? 'Replaced 1' : 'The document changed; search again.');
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Replacement failed');
      }
      return;
    }
    const result: {value: 'replaced' | 'policy' | 'stale'} = {value: 'stale'};
    editor.update(
      () => {
        const node = $getNodeByKey(currentMatch.nodeKey);
        if (!$isTextNode(node)) {
          return;
        }
        const text = node.getTextContent();
        if (
          text.slice(currentMatch.start, currentMatch.end) !== currentMatch.text
        ) {
          return;
        }
        if (!$isNodeEligible(node, sections, blocks, editorReadOnly)) {
          result.value = 'policy';
          return;
        }
        const nextText =
          text.slice(0, currentMatch.start) +
          replacement +
          text.slice(currentMatch.end);
        node.setTextContent(nextText);
        const caret = currentMatch.start + replacement.length;
        const selection = $createRangeSelection();
        selection.anchor.set(node.getKey(), caret, 'text');
        selection.focus.set(node.getKey(), caret, 'text');
        $setSelection(selection);
        result.value = 'replaced';
      },
      {discrete: true},
    );
    const outcome = result.value;

    if (outcome === 'policy') {
      setStatus('This match is in a locked or read-only section.');
    } else if (outcome === 'stale') {
      setStatus('The document changed; search again.');
    } else {
      setStatus('Replaced 1');
    }
  }, [
    blocks,
    currentMatch,
    editor,
    editorReadOnly,
    provider,
    replacement,
    sections,
    truncated,
  ]);

  const replaceAll = useCallback(async () => {
    if (truncated) {
      setStatus(MATCH_LIMIT_MESSAGE);
      return;
    }
    if (replacement === '' || editorReadOnly) {
      setStatus('Enter replacement text.');
      return;
    }
    const plan = planReplaceAll(matches, replacement);
    if (plan.edits.length === 0) {
      setStatus(
        replaceAllStatus(0, plan.policySkipped, 0),
      );
      return;
    }
    const preflight = runWithCollaborationPreflight(
      preflightTargets(plan.edits),
      () => plan.edits,
    );
    if (!preflight.ok) {
      setStatus(preflightError(preflight.code));
      return;
    }
    if (provider !== undefined) {
      try {
        const result = await requestReplacement(provider, preflight.result);
        setStatus(replaceAllStatus(result.replaced, plan.policySkipped, result.stale));
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Replacement failed');
      }
      return;
    }

    let replaced = 0;
    let policySkipped = plan.policySkipped;
    let stale = 0;
    editor.update(
      () => {
        for (const [nodeKey, edits] of groupEditsByNode(plan.edits)) {
          const node = $getNodeByKey(nodeKey);
          if (!$isTextNode(node)) {
            stale += edits.length;
            continue;
          }
          if (!$isNodeEligible(node, sections, blocks, editorReadOnly)) {
            policySkipped += edits.length;
            continue;
          }
          const result = applyTextEdits(node.getTextContent(), edits);
          replaced += result.applied;
          stale += result.stale;
          if (result.applied > 0) {
            node.setTextContent(result.text);
          }
        }
      },
      {discrete: true},
    );

    setStatus(replaceAllStatus(replaced, policySkipped, stale));
  }, [
    blocks,
    editor,
    editorReadOnly,
    matches,
    provider,
    replacement,
    sections,
    truncated,
  ]);

  const onQueryKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    // Keep the input focused for repeated Enter presses; the Lexical
    // selection is set regardless.
    goTo(event.shiftKey ? -1 : 1, false);
  };

  const onReplaceKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') {
      return;
    }
    event.preventDefault();
    if (event.shiftKey) {
      goTo(-1, false);
    } else {
      replaceCurrent();
    }
  };

  const close = () => {
    onClose();
  };

  if (!open) {
    return null;
  }

  const count =
    matches.length === 0
      ? '0 of 0'
      : `${Math.max(currentIndex + 1, 1)} of ${matches.length}${
          truncated ? '+' : ''
        }`;
  const replaceDisabledReason =
    currentMatch !== null && !currentMatch.eligible
      ? 'This match is in a locked or read-only section.'
      : undefined;

  return (
    <div
      aria-label="Find and replace"
      className="lce-find"
      ref={panelRef}
      role="search"
    >
      <div className="lce-find-row">
        <label className="lce-find-field">
          <span className="lce-find-label">Find</span>
          <input
            aria-label="Find"
            autoComplete="off"
            className="lce-find-input"
            onChange={(event) => {
              setQuery(event.target.value);
              setStatus(null);
              setLimitNotice(null);
            }}
            onKeyDown={onQueryKeyDown}
            placeholder="Find"
            ref={queryInputRef}
            spellCheck={false}
            type="text"
            value={query}
          />
        </label>
        <span aria-live="polite" className="lce-find-count">
          {count}
        </span>
        <button
          aria-label="Previous match"
          className="lce-find-button lce-find-button--icon"
          disabled={matches.length === 0}
          onClick={() => goTo(-1, true)}
          type="button"
        >
          ↑
        </button>
        <button
          aria-label="Next match"
          className="lce-find-button lce-find-button--icon"
          disabled={matches.length === 0}
          onClick={() => goTo(1, true)}
          type="button"
        >
          ↓
        </button>
        <button
          aria-label="Match case"
          aria-pressed={matchCase}
          className={`lce-find-button lce-find-button--toggle${
            matchCase ? ' lce-find-button--active' : ''
          }`}
          onClick={() => {
            setMatchCase((current) => !current);
            setStatus(null);
          }}
          type="button"
        >
          Aa
        </button>
        <button
          aria-label="Close find"
          className="lce-find-button lce-find-button--icon"
          onClick={close}
          type="button"
        >
          ×
        </button>
      </div>

      {editorReadOnly ? (
        <p className="lce-find-note">Read-only: replacements are disabled.</p>
      ) : (
        <div className="lce-find-row">
          <label className="lce-find-field">
            <span className="lce-find-label">Replace</span>
            <input
              aria-label="Replace with"
              autoComplete="off"
              className="lce-find-input"
              onChange={(event) => {
                setReplacement(event.target.value);
                setStatus(null);
              }}
              onKeyDown={onReplaceKeyDown}
              placeholder="Replace with"
              spellCheck={false}
              type="text"
              value={replacement}
            />
          </label>
          <button
            className="lce-find-button"
            disabled={!canReplaceCurrent}
            onClick={replaceCurrent}
            title={replaceDisabledReason}
            type="button"
          >
            Replace
          </button>
          <button
            className="lce-find-button lce-find-button--primary"
            disabled={!canReplaceAll}
            onClick={replaceAll}
            type="button"
          >
            Replace all
          </button>
        </div>
      )}

      {limitNotice !== null ? (
        <p
          aria-live="polite"
          className="lce-find-status lce-find-status--limit"
          role="status"
        >
          {limitNotice}
        </p>
      ) : null}

      {status !== null ? (
        <p aria-live="polite" className="lce-find-status" role="status">
          {status}
        </p>
      ) : null}
    </div>
  );
}
