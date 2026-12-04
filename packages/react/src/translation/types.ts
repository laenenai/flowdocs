export type TranslationSegment = {
  blockId: string;
  markdown: string;
};

/**
 * A cached, block-level translation of a document at a point in time.
 * `sourceHash` identifies the source segments the translation was built from.
 */
export type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  updatedAt: string;
  provider: string;
};

export type TranslateOptions = {
  /** Language the source document is written in. Server default is `en`. */
  sourceLanguage?: string;
};

/**
 * Implement this against any backend. `get` returns `null` when no translation
 * has been generated yet; `translate` forces a (usually incremental) refresh.
 */
export type TranslationAdapter = {
  get(
    documentId: string,
    language: string,
    signal?: AbortSignal,
  ): Promise<TranslationSnapshot | null>;
  translate(
    documentId: string,
    language: string,
    options?: TranslateOptions,
  ): Promise<TranslationSnapshot>;
  remove(documentId: string, language: string): Promise<void>;
};

export type TranslationLanguage = {
  /** BCP 47 language tag, e.g. `ar` or `pt-BR`. */
  code: string;
  /** Human-readable name shown in the language selects. */
  label: string;
};

export type TranslationConfig = {
  /**
   * The backend adapter. Hoist this value (module level or `useMemo`); a new
   * adapter identity re-runs the cached GET. Do not call
   * `createHttpTranslationAdapter()` during render.
   */
  adapter: TranslationAdapter;
  /** Default language of the source editor. */
  sourceLanguage: string;
  /** Default language shown in the translated pane. */
  targetLanguage: string;
  /**
   * Languages offered by the source/target selects. Defaults to a small
   * built-in list that includes Arabic.
   */
  languages?: TranslationLanguage[];
};
