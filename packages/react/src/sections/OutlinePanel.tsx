import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  type LexicalNode,
} from 'lexical';
import {useEffect, useState, type JSX} from 'react';

import {
  $buildOutlineEntries,
  type OutlineEntry,
} from './sectionView';
import {sectionForNode, type SectionPolicyMap} from './policy';
import {useSectionView} from './SectionViewContext';

export const OUTLINE_PANEL_ID = 'lce-outline-panel';

export type OutlinePanelProps = {
  sections: SectionPolicyMap;
  readOnly?: boolean;
  onClose: () => void;
};

type OutlineState = {
  activeSectionKey: string | null;
  entries: OutlineEntry[];
};

function $readOutline(sections: SectionPolicyMap): OutlineState {
  const selection = $getSelection();
  let anchor: LexicalNode | null = null;
  if ($isRangeSelection(selection)) {
    anchor = selection.anchor.getNode();
  } else if ($isNodeSelection(selection)) {
    anchor = selection.getNodes()[0] ?? null;
  }
  return {
    activeSectionKey: sectionForNode(anchor),
    entries: $buildOutlineEntries(sections),
  };
}

function progressLabel(entry: OutlineEntry): string | null {
  if (entry.requiredMet === undefined || entry.requiredTotal === undefined) {
    return null;
  }
  return `${entry.requiredMet}/${entry.requiredTotal} required`;
}

/**
 * A compact navigation popover over the editor. It is intentionally a view
 * over the live tree: entries are rebuilt from the current editor state, and
 * nothing here mutates the document.
 */
export function OutlinePanel({
  sections,
  readOnly = false,
  onClose,
}: OutlinePanelProps): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const {folded, navigateToSection, toggleFold} = useSectionView();
  const [state, setState] = useState<OutlineState>(() =>
    editor.getEditorState().read(() => $readOutline(sections)),
  );

  useEffect(() => {
    const refresh = () => {
      setState(editor.getEditorState().read(() => $readOutline(sections)));
    };
    refresh();
    return editor.registerUpdateListener(refresh);
  }, [editor, sections]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <aside
      aria-label="Document outline"
      className="lce-outline"
      id={OUTLINE_PANEL_ID}
    >
      <div className="lce-outline-header">
        <h2 className="lce-outline-title">Outline</h2>
        <button
          aria-label="Close outline"
          className="lce-outline-close"
          onClick={onClose}
          type="button"
        >
          ×
        </button>
      </div>
      {state.entries.length === 0 ? (
        <p className="lce-outline-empty">No sections yet.</p>
      ) : (
        <ol className="lce-outline-list">
          {state.entries.map((entry) => {
            const isFolded = folded.has(entry.sectionKey);
            const progress = progressLabel(entry);
            const isActive = state.activeSectionKey === entry.sectionKey;
            return (
              <li
                className={`lce-outline-item${
                  isActive ? ' lce-outline-item--active' : ''
                }`}
                key={entry.sectionKey}
              >
                <button
                  aria-current={isActive ? 'location' : undefined}
                  className="lce-outline-entry"
                  onClick={() => navigateToSection(entry.sectionKey)}
                  type="button"
                >
                  <span className="lce-outline-label">{entry.label}</span>
                  <span className="lce-outline-meta">
                    {entry.blockCount}{' '}
                    {entry.blockCount === 1 ? 'block' : 'blocks'}
                    {progress !== null ? ` · ${progress}` : ''}
                  </span>
                </button>
                <button
                  aria-expanded={!isFolded}
                  aria-label={`${
                    isFolded ? 'Expand' : 'Collapse'
                  } ${entry.label}`}
                  className="lce-outline-fold"
                  onClick={() => toggleFold(entry.sectionKey)}
                  title={`${isFolded ? 'Expand' : 'Collapse'} ${entry.label}`}
                  type="button"
                >
                  {isFolded ? '▸' : '▾'}
                </button>
              </li>
            );
          })}
        </ol>
      )}
      <p className="lce-outline-hint">
        {readOnly
          ? 'Select a section to scroll and focus its header.'
          : 'Select a section to jump to its first block.'}
      </p>
    </aside>
  );
}
