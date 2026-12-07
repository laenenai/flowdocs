import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {$getRoot, type LexicalEditor} from 'lexical';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

import {$isSectionNode} from './SectionNode';
import {
  $countSectionBlocks,
  $moveSelectionOutOfFoldedSection,
  $selectSectionStart,
} from './sectionView';

export type SectionViewContextValue = {
  /** Section keys folded in this editor instance only. */
  folded: ReadonlySet<string>;
  toggleFold: (sectionKey: string) => void;
  setFold: (sectionKey: string, folded: boolean) => void;
  /** Scroll to a section and put the caret in its first block. */
  navigateToSection: (sectionKey: string) => void;
};

const SectionViewContext = createContext<SectionViewContextValue | null>(null);

export function useSectionView(): SectionViewContextValue {
  const value = useContext(SectionViewContext);
  if (value === null) {
    throw new Error('useSectionView must be used inside SectionViewProvider');
  }
  return value;
}

type SectionViewState = {
  elementKey: string;
  sectionKey: string;
  label: string;
  blockCount: number;
};

function $readSectionViewState(): SectionViewState[] {
  const states: SectionViewState[] = [];
  for (const child of $getRoot().getChildren()) {
    if (!$isSectionNode(child)) {
      continue;
    }
    states.push({
      blockCount: $countSectionBlocks(child),
      elementKey: child.getKey(),
      label: child.getLabel(),
      sectionKey: child.getSectionKey(),
    });
  }
  return states;
}

function isElement(value: unknown): value is Element {
  return (
    typeof Element !== 'undefined' && value instanceof Element
  );
}

function applySectionView(
  editor: LexicalEditor,
  folded: ReadonlySet<string>,
): void {
  const states = editor.getEditorState().read(() => $readSectionViewState());

  for (const state of states) {
    const element = editor.getElementByKey(state.elementKey);
    if (element === null) {
      continue;
    }
    const isFolded = folded.has(state.sectionKey);
    element.setAttribute('data-folded', String(isFolded));

    const button = element.querySelector<HTMLButtonElement>(
      '.lce-section-fold',
    );
    if (button !== null) {
      button.setAttribute('aria-expanded', String(!isFolded));
      const action = isFolded ? 'Expand' : 'Collapse';
      button.setAttribute('aria-label', `${action} ${state.label}`);
      button.title = `${action} ${state.label}`;
      button.textContent = isFolded ? '▸' : '▾';
    }

    const content = element.querySelector<HTMLElement>(
      '[data-section-content]',
    );
    if (content !== null) {
      // `hidden` removes the body from layout and the accessibility tree;
      // `inert` independently blocks focus and editing in supporting browsers.
      content.hidden = isFolded;
      if (isFolded) {
        content.setAttribute('inert', '');
        content.setAttribute('aria-hidden', 'true');
      } else {
        content.removeAttribute('inert');
        content.removeAttribute('aria-hidden');
      }
    }

    const blockCount = element.querySelector<HTMLElement>(
      '[data-section-block-count]',
    );
    if (blockCount !== null) {
      blockCount.setAttribute(
        'data-block-count',
        `${state.blockCount} ${state.blockCount === 1 ? 'block' : 'blocks'}`,
      );
    }
  }
}

export type SectionViewProviderProps = {
  children: ReactNode;
  /** Read-only navigation focuses the section header instead of a block. */
  readOnly?: boolean;
};

/**
 * Owns fold state for one editor instance. Fold state is deliberately React
 * state, applied to the DOM after Lexical reconciles: it is never written into
 * `SectionNode` JSON, Yjs, or the server projection, so folding cannot change
 * the document or its digest.
 */
export function SectionViewProvider({
  children,
  readOnly = false,
}: SectionViewProviderProps): JSX.Element {
  const [editor] = useLexicalComposerContext();
  const [folded, setFolded] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const foldedRef = useRef(folded);
  foldedRef.current = folded;

  const setFold = useCallback((sectionKey: string, shouldFold: boolean) => {
    setFolded((current) => {
      if (current.has(sectionKey) === shouldFold) {
        return current;
      }
      const next = new Set(current);
      if (shouldFold) {
        next.add(sectionKey);
      } else {
        next.delete(sectionKey);
      }
      return next;
    });
  }, []);

  const toggleFold = useCallback((sectionKey: string) => {
    setFolded((current) => {
      const next = new Set(current);
      if (next.has(sectionKey)) {
        next.delete(sectionKey);
      } else {
        next.add(sectionKey);
      }
      return next;
    });
  }, []);

  // Apply fold state after every editor update as well as on fold changes, so
  // sections created by collaboration are folded consistently.
  useEffect(() => {
    let frame: number | null = null;

    const apply = () => {
      applySectionView(editor, folded);
    };
    const schedule = () => {
      if (typeof requestAnimationFrame !== 'function') {
        apply();
        return;
      }
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        apply();
      });
    };

    // Selection writes must happen inside an editor update. Moving the caret
    // only changes selection, never document content.
    let moved = false;
    editor.update(
      () => {
        moved = $moveSelectionOutOfFoldedSection(folded);
      },
      {discrete: true},
    );
    if (moved) {
      const active = typeof document === 'undefined' ? null : document.activeElement;
      // Keep keyboard focus on the fold button that triggered the change.
      if (!isElement(active) || active.closest('.lce-section-fold') === null) {
        editor.focus();
      }
    }

    apply();
    const unregister = editor.registerUpdateListener(schedule);
    return () => {
      unregister();
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
  }, [editor, folded]);

  useEffect(() => {
    let detach: (() => void) | null = null;

    const attach = (root: HTMLElement | null) => {
      detach?.();
      detach = null;
      if (root === null) {
        return;
      }
      const onClick = (event: Event) => {
        if (!isElement(event.target)) {
          return;
        }
        const button = event.target.closest<HTMLButtonElement>(
          '.lce-section-fold',
        );
        if (button === null) {
          return;
        }
        const section = button.closest<HTMLElement>('.lce-section');
        const sectionKey = section?.dataset.sectionKey;
        if (sectionKey === undefined) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        toggleFold(sectionKey);
      };
      root.addEventListener('click', onClick);
      detach = () => root.removeEventListener('click', onClick);
    };

    const unregister = editor.registerRootListener(attach);
    return () => {
      unregister();
      detach?.();
    };
  }, [editor, toggleFold]);

  const navigateToSection = useCallback(
    (sectionKey: string) => {
      const focus = () => {
        const root = editor.getRootElement();
        if (root === null) {
          return;
        }
        const section = Array.from(
          root.querySelectorAll<HTMLElement>('.lce-section'),
        ).find((element) => element.dataset.sectionKey === sectionKey);
        if (section === undefined) {
          return;
        }
        section.scrollIntoView?.({block: 'start'});
        if (readOnly) {
          section
            .querySelector<HTMLElement>('.lce-section-header')
            ?.focus();
          return;
        }
        editor.update(
          () => {
            $selectSectionStart(sectionKey);
          },
          {discrete: true},
        );
        editor.focus();
      };

      if (foldedRef.current.has(sectionKey)) {
        setFold(sectionKey, false);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(focus));
        } else {
          focus();
        }
        return;
      }
      focus();
    },
    [editor, readOnly, setFold],
  );

  return (
    <SectionViewContext.Provider
      value={{folded, navigateToSection, setFold, toggleFold}}
    >
      {children}
    </SectionViewContext.Provider>
  );
}
