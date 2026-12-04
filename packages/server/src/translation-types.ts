export type TranslationSegment = {
  blockId: string;
  markdown: string;
};

export type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  updatedAt: string;
  provider: string;
};

export type TranslationProvider = {
  name: string;
  translate(input: {
    segments: TranslationSegment[];
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<TranslationSegment[]>;
};

export type TranslationSaveInput = {
  documentId: string;
  language: string;
  sourceHash: string;
  segments: TranslationSegment[];
  sourceSegments: TranslationSegment[];
  sourceLanguage: string;
  provider: string;
};
