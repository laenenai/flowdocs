import {useMemo, type JSX} from 'react';
import {isRtlLanguage, segmentsToHtml} from './markdownHtml';
import type {TranslationSnapshot} from './types';
import './translation.css';

export type TranslationPaneProps = {
  /** The snapshot to render. `null` shows an empty state. */
  snapshot: TranslationSnapshot | null;
  /**
   * Writing direction. Defaults to RTL for Arabic and other RTL languages,
   * LTR otherwise.
   */
  dir?: 'ltr' | 'rtl' | 'auto';
  /** Extra class name(s) applied to the pane root. */
  className?: string;
};

function joinClassNames(...values: Array<string | false | undefined>): string {
  return values.filter(Boolean).join(' ');
}

/**
 * Read-only rendering of a translation snapshot. Each stored block is shown in
 * document order and carries its `data-block-id`, so hosts can map pane blocks
 * back to editor blocks.
 */
export function TranslationPane({
  snapshot,
  dir,
  className,
}: TranslationPaneProps): JSX.Element {
  const rendered = useMemo(
    () => (snapshot === null ? [] : segmentsToHtml(snapshot.segments)),
    [snapshot],
  );
  const resolvedDir =
    dir ??
    (snapshot !== null && isRtlLanguage(snapshot.language) ? 'rtl' : 'ltr');

  return (
    <section
      aria-label="Translation"
      className={joinClassNames(
        'lce-root',
        'lce-translation-pane',
        resolvedDir === 'rtl' && 'lce-translation-pane--rtl',
        className,
      )}
      data-language={snapshot?.language}
      dir={resolvedDir}
      lang={snapshot?.language}
    >
      {snapshot === null ? (
        <p className="lce-translation-empty">
          No translation yet. Choose a language and select Translate.
        </p>
      ) : rendered.length === 0 ? (
        <p className="lce-translation-empty">
          This document has no translatable blocks yet.
        </p>
      ) : (
        rendered.map((segment) => (
          <div
            className="lce-translation-segment"
            data-block-id={segment.blockId}
            key={segment.blockId}
          >
            <div
              className="lce-translation-content"
              dangerouslySetInnerHTML={{__html: segment.html}}
            />
          </div>
        ))
      )}
    </section>
  );
}
