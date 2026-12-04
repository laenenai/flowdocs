import {describe, expect, it, vi} from 'vitest';

import {
  computeSourceHash,
  runTranslation,
  type TranslationCache,
} from './translation.js';
import type {
  TranslationProvider,
  TranslationSaveInput,
  TranslationSegment,
  TranslationSnapshot,
} from './translation-types.js';

const DOCUMENT_ID = '00000000-0000-4000-8000-000000000001';
const LANGUAGE = 'ar';
const UPDATED_AT = '2026-01-01T00:00:00.000Z';
type TranslateInput = Parameters<TranslationProvider['translate']>[0];

function snapshot(
  sourceHash: string,
  segments: TranslationSegment[],
  provider = 'mock',
): TranslationSnapshot {
  return {
    documentId: DOCUMENT_ID,
    language: LANGUAGE,
    sourceHash,
    segments,
    updatedAt: UPDATED_AT,
    provider,
  };
}

function cachedTranslation(input: {
  sourceSegments: TranslationSegment[];
  translations: TranslationSegment[];
  sourceLanguage?: string;
  provider?: string;
}): TranslationCache {
  return {
    snapshot: snapshot(
      'previous-hash',
      input.translations,
      input.provider ?? 'mock',
    ),
    sourceSegments: input.sourceSegments,
    sourceLanguage: input.sourceLanguage ?? 'en',
  };
}

function saveSnapshot(
  input: TranslationSaveInput,
): Promise<TranslationSnapshot> {
  return Promise.resolve({
    documentId: input.documentId,
    language: input.language,
    sourceHash: input.sourceHash,
    segments: input.segments,
    updatedAt: UPDATED_AT,
    provider: input.provider,
  });
}

function providerWithSpy(
  translate: TranslationProvider['translate'],
  name = 'mock',
): TranslationProvider {
  return {name, translate};
}

describe('translation planning', () => {
  it('does not call the provider when the source hash matches', async () => {
    const segments = [{blockId: 'a', markdown: 'Hello'}];
    const cached: TranslationCache = {
      snapshot: snapshot(
        computeSourceHash(segments, 'en', 'mock'),
        [{blockId: 'a', markdown: '[ar] Hello'}],
      ),
      sourceSegments: segments,
      sourceLanguage: 'en',
    };
    const translate: TranslationProvider['translate'] = vi.fn(async (input: TranslateInput) =>
      input.segments.map((segment) => ({
        blockId: segment.blockId,
        markdown: `[ar] ${segment.markdown}`,
      })),
    );
    const save = vi.fn(saveSnapshot);

    const result = await runTranslation({
      documentId: DOCUMENT_ID,
      language: LANGUAGE,
      sourceLanguage: 'en',
      segments,
      cached,
      provider: providerWithSpy(translate),
      save,
    });

    expect(result).toBe(cached.snapshot);
    expect(translate).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('sends only changed blocks to the provider and reuses reordered blocks', async () => {
    const cached: TranslationCache = cachedTranslation({
      sourceSegments: [
        {blockId: 'a', markdown: 'Alpha'},
        {blockId: 'b', markdown: 'Beta'},
        {blockId: 'c', markdown: 'Gamma'},
      ],
      translations: [
        {blockId: 'a', markdown: '[ar] Alpha'},
        {blockId: 'b', markdown: '[ar] Beta'},
        {blockId: 'c', markdown: '[ar] Gamma'},
      ],
    });
    const segments = [
      {blockId: 'c', markdown: 'Gamma'},
      {blockId: 'a', markdown: 'Alpha'},
      {blockId: 'b', markdown: 'Beta changed'},
    ];
    const translate: TranslationProvider['translate'] = vi.fn(
      async (input: TranslateInput) =>
        input.segments.map((segment) => ({
          blockId: segment.blockId,
          markdown: `[ar] ${segment.markdown}`,
        })),
    );
    const save = vi.fn(saveSnapshot);

    const result = await runTranslation({
      documentId: DOCUMENT_ID,
      language: LANGUAGE,
      sourceLanguage: 'en',
      segments,
      cached,
      provider: providerWithSpy(translate),
      save,
    });

    expect(translate).toHaveBeenCalledTimes(1);
    const call = vi.mocked(translate).mock.calls[0][0];
    expect(call.segments.map((segment) => segment.blockId)).toEqual(['b']);
    expect(call.sourceLanguage).toBe('en');
    expect(call.targetLanguage).toBe(LANGUAGE);
    expect(result.segments).toEqual([
      {blockId: 'c', markdown: '[ar] Gamma'},
      {blockId: 'a', markdown: '[ar] Alpha'},
      {blockId: 'b', markdown: '[ar] Beta changed'},
    ]);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('drops removed blocks without calling the provider', async () => {
    const cached: TranslationCache = cachedTranslation({
      sourceSegments: [
        {blockId: 'a', markdown: 'Alpha'},
        {blockId: 'b', markdown: 'Beta'},
      ],
      translations: [
        {blockId: 'a', markdown: '[ar] Alpha'},
        {blockId: 'b', markdown: '[ar] Beta'},
      ],
    });
    const segments = [{blockId: 'a', markdown: 'Alpha'}];
    const translate: TranslationProvider['translate'] = vi.fn();
    const save = vi.fn(saveSnapshot);

    const result = await runTranslation({
      documentId: DOCUMENT_ID,
      language: LANGUAGE,
      sourceLanguage: 'en',
      segments,
      cached,
      provider: providerWithSpy(translate),
      save,
    });

    expect(translate).not.toHaveBeenCalled();
    expect(result.segments).toEqual([
      {blockId: 'a', markdown: '[ar] Alpha'},
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(save).mock.calls[0][0].segments.map(
        (segment) => segment.blockId,
      ),
    ).toEqual(['a']);
    expect(vi.mocked(save).mock.calls[0][0].sourceSegments).toEqual(segments);
  });

  it('does not save when the provider rejects', async () => {
    const cached: TranslationCache = cachedTranslation({
      sourceSegments: [{blockId: 'a', markdown: 'Alpha'}],
      translations: [{blockId: 'a', markdown: '[ar] Alpha'}],
    });
    const originalSnapshot = cached.snapshot;
    const segments = [{blockId: 'a', markdown: 'Alpha changed'}];
    const translate: TranslationProvider['translate'] = vi.fn(async () => {
      throw new Error('provider down');
    });
    const save = vi.fn(saveSnapshot);

    await expect(
      runTranslation({
        documentId: DOCUMENT_ID,
        language: LANGUAGE,
        sourceLanguage: 'en',
        segments,
        cached,
        provider: providerWithSpy(translate),
        save,
      }),
    ).rejects.toThrow('provider down');

    expect(save).not.toHaveBeenCalled();
    expect(cached.snapshot).toEqual(originalSnapshot);
  });

  it('forces re-translation when the source language or provider changes', async () => {
    const segments = [{blockId: 'a', markdown: 'Alpha'}];
    const baseHash = computeSourceHash(segments, 'en', 'mock');
    expect(computeSourceHash(segments, 'fr', 'mock')).not.toBe(baseHash);
    expect(computeSourceHash(segments, 'en', 'http')).not.toBe(baseHash);

    const cached: TranslationCache = {
      snapshot: snapshot(baseHash, [{blockId: 'a', markdown: '[ar] Alpha'}]),
      sourceSegments: segments,
      sourceLanguage: 'en',
    };
    const translateLanguage: TranslationProvider['translate'] = vi.fn(
      async (input: TranslateInput) =>
        input.segments.map((segment) => ({
          blockId: segment.blockId,
          markdown: `[ar] ${segment.markdown}`,
        })),
    );
    await runTranslation({
      documentId: DOCUMENT_ID,
      language: LANGUAGE,
      sourceLanguage: 'fr',
      segments,
      cached,
      provider: providerWithSpy(translateLanguage),
      save: saveSnapshot,
    });
    expect(translateLanguage).toHaveBeenCalledTimes(1);

    const translateProvider: TranslationProvider['translate'] = vi.fn(
      async (input: TranslateInput) =>
        input.segments.map((segment) => ({
          blockId: segment.blockId,
          markdown: `[ar] ${segment.markdown}`,
        })),
    );
    const result = await runTranslation({
      documentId: DOCUMENT_ID,
      language: LANGUAGE,
      sourceLanguage: 'en',
      segments,
      cached,
      provider: providerWithSpy(translateProvider, 'http'),
      save: saveSnapshot,
    });
    expect(translateProvider).toHaveBeenCalledTimes(1);
    expect(result.provider).toBe('http');
  });
});
