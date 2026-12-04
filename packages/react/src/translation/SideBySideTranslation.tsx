import {useCallback, useEffect, useRef, useState, type JSX} from 'react';
import {CollaborativeEditor} from '../CollaborativeEditor';
import type {CollaborativeEditorProps} from '../types';
import {TranslationPane} from './TranslationPane';
import {isRtlLanguage} from './markdownHtml';
import type {
  TranslationConfig,
  TranslationLanguage,
} from './types';
import {useTranslation} from './useTranslation';
import './translation.css';

const DEFAULT_LANGUAGES: readonly TranslationLanguage[] = [
  {code: 'ar', label: 'Arabic'},
  {code: 'de', label: 'German'},
  {code: 'en', label: 'English'},
  {code: 'es', label: 'Spanish'},
  {code: 'fr', label: 'French'},
  {code: 'hi', label: 'Hindi'},
  {code: 'ja', label: 'Japanese'},
  {code: 'ko', label: 'Korean'},
  {code: 'pt', label: 'Portuguese'},
  {code: 'ru', label: 'Russian'},
  {code: 'zh', label: 'Chinese'},
];

export type SideBySideTranslationProps = CollaborativeEditorProps & {
  /**
   * Translation adapter and default languages. Hoist `createHttpTranslationAdapter()`
   * (module level or `useMemo`) so its identity stays stable across renders.
   */
  translation: TranslationConfig;
  /**
   * Show the “Live” toggle. Defaults to `true`. This only controls whether the
   * toggle is visible; live translation stays enabled when it is hidden.
   */
  showLiveToggle?: boolean;
};

function languageOptions(
  languages: readonly TranslationLanguage[] | undefined,
  ...required: string[]
): TranslationLanguage[] {
  const options = languages ?? DEFAULT_LANGUAGES;
  const result = options.slice();
  for (const code of required) {
    if (!result.some((option) => option.code === code)) {
      result.push({code, label: code});
    }
  }
  return result;
}

/**
 * A collaborative source editor beside a read-only translation of the same
 * document. The live toggle re-translates 800ms after the source content
 * changes; the Translate button forces a refresh on demand.
 */
export function SideBySideTranslation(
  props: SideBySideTranslationProps,
): JSX.Element {
  const {
    documentId,
    onDocumentChange,
    showLiveToggle = true,
    translation: config,
    ...editorProps
  } = props;

  const [sourceLanguage, setSourceLanguage] = useState(
    config.sourceLanguage,
  );
  const [targetLanguage, setTargetLanguage] = useState(
    config.targetLanguage,
  );
  const [live, setLive] = useState(true);
  const [busy, setBusy] = useState(false);
  const firstDocumentChangeRef = useRef(true);

  useEffect(() => {
    setSourceLanguage(config.sourceLanguage);
  }, [config.sourceLanguage]);

  useEffect(() => {
    setTargetLanguage(config.targetLanguage);
  }, [config.targetLanguage]);

  const {error, loading, snapshot, translate} = useTranslation(
    config.adapter,
    documentId,
    targetLanguage,
  );

  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
  }, [live]);

  const translateNow = useCallback(async () => {
    setBusy(true);
    try {
      await translate({sourceLanguage});
    } catch {
      // The hook exposes the error; keep the pane and toolbar mounted.
    } finally {
      setBusy(false);
    }
  }, [sourceLanguage, translate]);

  const handleDocumentChange = useCallback(() => {
    onDocumentChange?.();
    // The first content update after mount is the initial collaborative sync.
    // Only load the cached snapshot at mount; do not auto-translate until the
    // user (or a remote peer) makes a later change.
    if (firstDocumentChangeRef.current) {
      firstDocumentChangeRef.current = false;
      return;
    }
    if (liveRef.current) {
      void translateNow();
    }
  }, [onDocumentChange, translateNow]);

  const languages = languageOptions(
    config.languages,
    config.sourceLanguage,
    config.targetLanguage,
  );
  const targetLabel =
    languages.find((option) => option.code === targetLanguage)?.label ??
    targetLanguage;

  let status: string;
  if (busy) {
    status = `Translating to ${targetLabel}…`;
  } else if (loading) {
    status = 'Loading translation…';
  } else if (error !== null) {
    status = 'Translation failed';
  } else if (snapshot !== null) {
    status = `Translated to ${targetLabel} · ${snapshot.provider}`;
  } else {
    status = 'No translation yet';
  }

  return (
    <div className="lce-root lce-side-by-side">
      <div
        aria-label="Translation controls"
        className="lce-translation-toolbar"
        role="group"
      >
        <label className="lce-translation-field">
          Source
          <select
            aria-label="Source language"
            className="lce-translation-select"
            onChange={(event) => setSourceLanguage(event.target.value)}
            value={sourceLanguage}
          >
            {languages.map((option) => (
              <option key={option.code} value={option.code}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <label className="lce-translation-field">
          Target
          <select
            aria-label="Target language"
            className="lce-translation-select"
            onChange={(event) => setTargetLanguage(event.target.value)}
            value={targetLanguage}
          >
            {languages.map((option) => (
              <option key={option.code} value={option.code}>
                {option.label}
              </option>
            ))}
          </select>
        </label>

        <button
          aria-busy={busy}
          className="lce-translation-button"
          disabled={busy}
          onClick={() => void translateNow()}
          type="button"
        >
          Translate
        </button>

        {showLiveToggle ? (
          <label className="lce-translation-toggle">
            <input
              aria-label="Live translation"
              checked={live}
              onChange={(event) => setLive(event.target.checked)}
              type="checkbox"
            />
            Live
          </label>
        ) : null}

        <span
          aria-live="polite"
          className="lce-translation-status"
          role="status"
        >
          {status}
        </span>
      </div>

      {error !== null ? (
        <div className="lce-translation-error" role="alert">
          {error.message}
        </div>
      ) : null}

      <div className="lce-side-by-side-panes">
        <div className="lce-side-by-side-source">
          <CollaborativeEditor
            {...editorProps}
            documentId={documentId}
            onDocumentChange={handleDocumentChange}
          />
        </div>

        <div
          aria-busy={busy || loading}
          className="lce-side-by-side-target"
          dir={isRtlLanguage(targetLanguage) ? 'rtl' : 'ltr'}
        >
          <TranslationPane snapshot={snapshot} />
        </div>
      </div>
    </div>
  );
}
