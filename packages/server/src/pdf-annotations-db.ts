import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import {pool} from './db-pool.js';
import type {
  PdfAnnotation,
  PdfAnnotationInput,
  PdfAnnotationKind,
} from './pdf-annotations.js';

type PdfAnnotationRow = {
  id: string;
  asset_id: string;
  page: number;
  kind: PdfAnnotationKind;
  geometry: PdfAnnotation['geometry'];
  quote: string;
  style: Record<string, unknown>;
  author_id: string;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = `id, asset_id, page, kind, geometry, quote, style, author_id,
  created_at, updated_at`;

function annotationOf(row: PdfAnnotationRow): PdfAnnotation {
  return {
    id: row.id,
    assetId: row.asset_id,
    page: row.page,
    kind: row.kind,
    geometry: row.geometry,
    quote: row.quote,
    style: row.style,
    authorId: row.author_id,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function listPdfAnnotationsForDocument(
  documentId: string,
  client?: PoolClient,
): Promise<PdfAnnotation[]> {
  const result = await (client ?? pool).query<PdfAnnotationRow>(
    `SELECT ${COLUMNS}
       FROM pdf_annotations
      WHERE document_id = $1 AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC`,
    [documentId],
  );
  return result.rows.map(annotationOf);
}

/** Insert one validated, already-remapped archive set atomically. */
export async function insertImportedPdfAnnotations(
  documentId: string,
  annotations: PdfAnnotation[],
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const annotation of annotations) {
      await client.query(
        `INSERT INTO pdf_annotations
           (id, document_id, asset_id, page, kind, geometry, quote, style,
            author_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10, $11)`,
        [
          annotation.id,
          documentId,
          annotation.assetId,
          annotation.page,
          annotation.kind,
          JSON.stringify(annotation.geometry),
          annotation.quote,
          JSON.stringify(annotation.style),
          annotation.authorId,
          new Date(annotation.createdAt),
          new Date(annotation.updatedAt),
        ],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function listPdfAnnotations(
  documentId: string,
  assetId: string,
): Promise<PdfAnnotation[]> {
  const result = await pool.query<PdfAnnotationRow>(
    `SELECT ${COLUMNS}
       FROM pdf_annotations
      WHERE document_id = $1 AND asset_id = $2 AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC`,
    [documentId, assetId],
  );
  return result.rows.map(annotationOf);
}

/** Live rows only; document and asset predicates prevent cross-scope oracles. */
export async function getPdfAnnotation(
  documentId: string,
  assetId: string,
  annotationId: string,
): Promise<PdfAnnotation | null> {
  const result = await pool.query<PdfAnnotationRow>(
    `SELECT ${COLUMNS}
       FROM pdf_annotations
      WHERE document_id = $1 AND asset_id = $2 AND id = $3
        AND deleted_at IS NULL`,
    [documentId, assetId, annotationId],
  );
  const row = result.rows[0];
  return row === undefined ? null : annotationOf(row);
}

export async function createPdfAnnotation(
  documentId: string,
  assetId: string,
  authorId: string,
  input: PdfAnnotationInput,
  client?: PoolClient,
): Promise<PdfAnnotation> {
  const id = randomUUID();
  const result = await (client ?? pool).query<PdfAnnotationRow>(
    `INSERT INTO pdf_annotations
       (id, document_id, asset_id, page, kind, geometry, quote, style, author_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9)
     RETURNING ${COLUMNS}`,
    [
      id,
      documentId,
      assetId,
      input.page,
      input.kind,
      JSON.stringify(input.geometry),
      input.quote,
      JSON.stringify(input.style),
      authorId,
    ],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('PDF annotation was not created');
  return annotationOf(row);
}

export async function updatePdfAnnotation(
  documentId: string,
  assetId: string,
  annotationId: string,
  input: PdfAnnotationInput,
  client?: PoolClient,
): Promise<PdfAnnotation | null> {
  const result = await (client ?? pool).query<PdfAnnotationRow>(
    `UPDATE pdf_annotations
        SET page = $4, kind = $5, geometry = $6::jsonb,
            quote = $7, style = $8::jsonb, updated_at = now()
      WHERE document_id = $1 AND asset_id = $2 AND id = $3
        AND deleted_at IS NULL
      RETURNING ${COLUMNS}`,
    [
      documentId,
      assetId,
      annotationId,
      input.page,
      input.kind,
      JSON.stringify(input.geometry),
      input.quote,
      JSON.stringify(input.style),
    ],
  );
  const row = result.rows[0];
  return row === undefined ? null : annotationOf(row);
}

export async function deletePdfAnnotation(
  documentId: string,
  assetId: string,
  annotationId: string,
  client?: PoolClient,
): Promise<boolean> {
  const result = await (client ?? pool).query(
    `UPDATE pdf_annotations
        SET deleted_at = now(), updated_at = now()
      WHERE document_id = $1 AND asset_id = $2 AND id = $3
        AND deleted_at IS NULL
      RETURNING id`,
    [documentId, assetId, annotationId],
  );
  return result.rows.length > 0;
}
