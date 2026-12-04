import {pool} from './db.js';
import type {
  TranslationSaveInput,
  TranslationSegment,
  TranslationSnapshot,
} from './translation-types.js';

/**
 * Translations are keyed by the source block id. `sourceMarkdown` is kept
 * alongside the translated markdown so a refresh can tell which blocks
 * actually changed without calling the provider for unchanged blocks.
 */
type StoredSegment = TranslationSegment & {sourceMarkdown?: string};

type TranslationRow = {
  document_id: string;
  language: string;
  source_hash: string;
  source_language: string;
  segments: unknown;
  provider: string;
  updated_at: Date;
};

export type CachedTranslation = {
  snapshot: TranslationSnapshot;
  sourceSegments: TranslationSegment[];
  sourceLanguage: string;
};

function readStoredSegments(value: unknown): StoredSegment[] {
  if (!Array.isArray(value)) {
    throw new Error('Stored translation segments must be an array');
  }
  const segments: StoredSegment[] = [];
  for (const item of value) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const candidate = item as {
      blockId?: unknown;
      markdown?: unknown;
      sourceMarkdown?: unknown;
    };
    if (
      typeof candidate.blockId !== 'string' ||
      typeof candidate.markdown !== 'string'
    ) {
      continue;
    }
    segments.push({
      blockId: candidate.blockId,
      markdown: candidate.markdown,
      ...(typeof candidate.sourceMarkdown === 'string'
        ? {sourceMarkdown: candidate.sourceMarkdown}
        : {}),
    });
  }
  return segments;
}

function toCachedTranslation(row: TranslationRow): CachedTranslation {
  const stored = readStoredSegments(row.segments);
  return {
    snapshot: {
      documentId: row.document_id,
      language: row.language,
      sourceHash: row.source_hash,
      segments: stored.map(({blockId, markdown}) => ({blockId, markdown})),
      updatedAt: new Date(row.updated_at).toISOString(),
      provider: row.provider,
    },
    sourceSegments: stored
      .filter((segment) => segment.sourceMarkdown !== undefined)
      .map((segment) => ({
        blockId: segment.blockId,
        markdown: segment.sourceMarkdown as string,
      })),
    sourceLanguage: row.source_language,
  };
}

export async function getCachedTranslation(
  documentId: string,
  language: string,
): Promise<CachedTranslation | null> {
  const result = await pool.query<TranslationRow>(
    `SELECT document_id, language, source_hash, source_language,
            segments, provider, updated_at
       FROM document_translations
      WHERE document_id = $1 AND language = $2`,
    [documentId, language],
  );
  return result.rows[0] ? toCachedTranslation(result.rows[0]) : null;
}

export async function getTranslation(
  documentId: string,
  language: string,
): Promise<TranslationSnapshot | null> {
  const cached = await getCachedTranslation(documentId, language);
  return cached?.snapshot ?? null;
}

export async function listTranslations(
  documentId: string,
): Promise<TranslationSnapshot[]> {
  const result = await pool.query<TranslationRow>(
    `SELECT document_id, language, source_hash, source_language,
            segments, provider, updated_at
       FROM document_translations
      WHERE document_id = $1
      ORDER BY language ASC`,
    [documentId],
  );
  return result.rows.map((row) => toCachedTranslation(row).snapshot);
}

export async function saveTranslation(
  input: TranslationSaveInput,
): Promise<TranslationSnapshot> {
  const sourceByBlockId = new Map(
    input.sourceSegments.map((segment) => [segment.blockId, segment.markdown]),
  );
  const stored: StoredSegment[] = input.segments.map((segment) => ({
    blockId: segment.blockId,
    markdown: segment.markdown,
    sourceMarkdown: sourceByBlockId.get(segment.blockId) ?? '',
  }));

  const result = await pool.query<TranslationRow>(
    `INSERT INTO document_translations
       (document_id, language, source_hash, source_language, segments, provider, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, now())
     ON CONFLICT (document_id, language)
     DO UPDATE SET
       source_hash = EXCLUDED.source_hash,
       source_language = EXCLUDED.source_language,
       segments = EXCLUDED.segments,
       provider = EXCLUDED.provider,
       updated_at = now()
     RETURNING document_id, language, source_hash, source_language,
               segments, provider, updated_at`,
    [
      input.documentId,
      input.language,
      input.sourceHash,
      input.sourceLanguage,
      JSON.stringify(stored),
      input.provider,
    ],
  );
  return toCachedTranslation(result.rows[0]).snapshot;
}

export async function deleteTranslation(
  documentId: string,
  language: string,
): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM document_translations WHERE document_id = $1 AND language = $2',
    [documentId, language],
  );
  return result.rowCount === 1;
}
