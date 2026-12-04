import {createHash} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';

import {readDocumentSegments} from './markdown.js';
import {getCachedTranslation, saveTranslation} from './translation-db.js';
import {getTranslationProvider} from './translation-provider.js';
import type {
  TranslationProvider,
  TranslationSaveInput,
  TranslationSegment,
  TranslationSnapshot,
} from './translation-types.js';

export type TranslationCache = {
  snapshot: TranslationSnapshot;
  sourceSegments: TranslationSegment[];
  sourceLanguage: string;
};

export type TranslationPlan = {
  sourceHash: string;
  cacheHit: boolean;
  changed: TranslationSegment[];
  reused: Map<string, string>;
  identityChanged: boolean;
};

/**
 * Hashes everything that determines whether a cached snapshot is usable:
 * the current source blocks, the source language, and the provider.
 */
export function computeSourceHash(
  segments: TranslationSegment[],
  sourceLanguage: string,
  providerName: string,
): string {
  // Canonicalize the fields we care about so JSON serialization order cannot
  // change the hash.
  const canonical = {
    sourceLanguage,
    provider: providerName,
    segments: segments.map((segment) => [
      segment.blockId,
      segment.markdown,
    ]),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Decides which current blocks need a provider call and which can reuse the
 * previous snapshot. Unchanged blocks are matched by block id, so reordering
 * respects the current document order without re-translating.
 */
export function planTranslation(input: {
  segments: TranslationSegment[];
  cached: TranslationCache | null;
  sourceLanguage: string;
  providerName: string;
}): TranslationPlan {
  const {segments, cached, sourceLanguage, providerName} = input;
  const sourceHash = computeSourceHash(
    segments,
    sourceLanguage,
    providerName,
  );

  if (cached && cached.snapshot.sourceHash === sourceHash) {
    return {
      sourceHash,
      cacheHit: true,
      changed: [],
      reused: new Map(),
      identityChanged: false,
    };
  }

  const previousSources = new Map(
    (cached?.sourceSegments ?? []).map((segment) => [
      segment.blockId,
      segment.markdown,
    ]),
  );
  const previousTranslations = new Map(
    (cached?.snapshot.segments ?? []).map((segment) => [
      segment.blockId,
      segment.markdown,
    ]),
  );
  const identityChanged =
    cached !== null &&
    (cached.sourceLanguage !== sourceLanguage ||
      cached.snapshot.provider !== providerName);

  const changed = segments.filter((segment) => {
    if (identityChanged) {
      return true;
    }
    return (
      previousSources.get(segment.blockId) !== segment.markdown ||
      !previousTranslations.has(segment.blockId)
    );
  });
  const changedIds = new Set(changed.map((segment) => segment.blockId));
  const reused = new Map<string, string>();
  for (const segment of segments) {
    if (!changedIds.has(segment.blockId)) {
      reused.set(
        segment.blockId,
        previousTranslations.get(segment.blockId) as string,
      );
    }
  }

  return {sourceHash, cacheHit: false, changed, reused, identityChanged};
}

/**
 * Merges the provider output for changed blocks with reused translations,
 * preserving the current document order and validating provider coverage.
 */
export function mergeTranslations(input: {
  segments: TranslationSegment[];
  plan: TranslationPlan;
  translated: TranslationSegment[];
}): TranslationSegment[] {
  const changedIds = new Set(
    input.plan.changed.map((segment) => segment.blockId),
  );
  const freshByBlockId = new Map<string, string>();
  for (const segment of input.translated) {
    if (changedIds.has(segment.blockId)) {
      freshByBlockId.set(segment.blockId, segment.markdown);
    }
  }
  for (const blockId of changedIds) {
    if (!freshByBlockId.has(blockId)) {
      throw new Error(
        `Translation provider did not return a translation for block ${blockId}`,
      );
    }
  }

  return input.segments.map((segment) => {
    const translated = freshByBlockId.get(segment.blockId);
    if (translated !== undefined) {
      return {blockId: segment.blockId, markdown: translated};
    }
    const reused = input.plan.reused.get(segment.blockId);
    if (reused === undefined) {
      throw new Error(
        `No translation available for unchanged block ${segment.blockId}`,
      );
    }
    return {blockId: segment.blockId, markdown: reused};
  });
}

/**
 * Pure orchestration around the provider and the persistence callback. A
 * rejected provider throws before `save` is called, so the previous cached
 * snapshot is never overwritten.
 */
export async function runTranslation(input: {
  documentId: string;
  language: string;
  sourceLanguage: string;
  segments: TranslationSegment[];
  cached: TranslationCache | null;
  provider: TranslationProvider;
  save: (input: TranslationSaveInput) => Promise<TranslationSnapshot>;
}): Promise<TranslationSnapshot> {
  const plan = planTranslation({
    segments: input.segments,
    cached: input.cached,
    sourceLanguage: input.sourceLanguage,
    providerName: input.provider.name,
  });

  if (plan.cacheHit && input.cached) {
    return input.cached.snapshot;
  }

  let translated: TranslationSegment[] = [];
  if (plan.changed.length > 0) {
    translated = await input.provider.translate({
      segments: plan.changed,
      sourceLanguage: input.sourceLanguage,
      targetLanguage: input.language,
    });
  }

  return input.save({
    documentId: input.documentId,
    language: input.language,
    sourceHash: plan.sourceHash,
    segments: mergeTranslations({
      segments: input.segments,
      plan,
      translated,
    }),
    sourceSegments: input.segments,
    sourceLanguage: input.sourceLanguage,
    provider: input.provider.name,
  });
}

export async function translateDocument(
  hocuspocus: Hocuspocus,
  documentId: string,
  language: string,
  sourceLanguage = 'en',
  provider: TranslationProvider = getTranslationProvider(),
): Promise<TranslationSnapshot> {
  const segments = await readDocumentSegments(hocuspocus, documentId);
  const cached = await getCachedTranslation(documentId, language);
  return runTranslation({
    documentId,
    language,
    sourceLanguage,
    segments,
    cached,
    provider,
    save: saveTranslation,
  });
}
