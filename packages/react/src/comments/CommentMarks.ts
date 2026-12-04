import {getExtensionDependencyFromEditor} from '@lexical/extension';
import {MarkStateExtension} from '@lexical/mark';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {useCallback, useEffect} from 'react';
import {isImageThread, type CommentThread} from './types';

/**
 * Threads that participate in Lexical mark highlighting. Image pins live on
 * the displayed image and must never be looked up as text marks.
 */
export function textCommentThreads(
  threads: CommentThread[],
): CommentThread[] {
  return threads.filter((thread) => !isImageThread(thread));
}

/**
 * Hides resolved thread highlights while leaving the ids in the document.
 * Assigning a new predicate is what makes Lexical re-render marked leaves.
 */
export function useSyncCommentMarks(
  threads: CommentThread[],
  enabled: boolean,
): void {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const output = getExtensionDependencyFromEditor(
      editor,
      MarkStateExtension,
    ).output;
    if (!enabled) {
      output.isMarkIDShown.value = () => true;
      return;
    }
    const resolved = new Set(
      textCommentThreads(threads)
        .filter((thread) => thread.resolved)
        .map((thread) => thread.id),
    );
    output.isMarkIDShown.value = (id: string) => !resolved.has(id);
  }, [editor, enabled, threads]);
}

/**
 * Adds the active class to every marked leaf belonging to one thread while it
 * is hovered or focused, then removes it when the thread changes.
 */
export function useHighlightCommentThread(threadId: string | null): void {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!threadId) {
      return;
    }

    const output = getExtensionDependencyFromEditor(
      editor,
      MarkStateExtension,
    ).output;

    let elements: HTMLElement[] = [];
    const apply = () => {
      for (const element of elements) {
        element.classList.remove('lce-comment-mark--active');
      }
      elements = (output.markIDNodeKeys.value.get(threadId) ?? [])
        .map((key) => editor.getElementByKey(key))
        .filter((element): element is HTMLElement => element !== null);
      for (const element of elements) {
        element.classList.add('lce-comment-mark--active');
      }
    };

    apply();
    const unregister = editor.registerUpdateListener(apply);

    return () => {
      unregister();
      for (const element of elements) {
        element.classList.remove('lce-comment-mark--active');
      }
      elements = [];
    };
  }, [editor, threadId]);
}

/**
 * Scrolls the first marked leaf for a thread into view.
 */
function flashAnchor(element: Element | null | undefined): void {
  if (!element) {
    return;
  }
  element.classList.add('lce-anchor-flash');
  window.setTimeout(() => {
    element.classList.remove('lce-anchor-flash');
  }, 1600);
}

export function useFocusCommentThread(): (threadId: string) => void {
  const [editor] = useLexicalComposerContext();

  return useCallback(
    (threadId: string) => {
      const output = getExtensionDependencyFromEditor(
        editor,
        MarkStateExtension,
      ).output;
      const keys = output.markIDNodeKeys.value.get(threadId);
      const key = keys?.[0];
      if (key) {
        const element = editor.getElementByKey(key);
        element?.scrollIntoView({behavior: 'smooth', block: 'center'});
        flashAnchor(element);
        return;
      }

      // Image threads have no Lexical mark. Scroll to the pin in the editor
      // (or the lightbox pin when the viewer is open) and pulse it so the
      // relation to the sidebar card is unmistakable.
      const pin =
        document.querySelector<HTMLElement>(
          `.lce-image-frame .lce-image-pin[data-thread-id="${threadId}"]`,
        ) ??
        document.querySelector<HTMLElement>(
          `.lce-image-pin[data-thread-id="${threadId}"]`,
        );
      if (pin !== null) {
        pin.scrollIntoView({behavior: 'smooth', block: 'center'});
        flashAnchor(pin);
        return;
      }

      // The anchor may be on a resolved or deleted asset; fall back to the
      // sidebar card so the action still gives visible feedback.
      const card = document.querySelector<HTMLElement>(
        `.lce-comments [data-thread-id="${threadId}"]`,
      );
      if (card !== null) {
        card.scrollIntoView({behavior: 'smooth', block: 'center'});
        card.focus({preventScroll: true});
      }
    },
    [editor],
  );
}
