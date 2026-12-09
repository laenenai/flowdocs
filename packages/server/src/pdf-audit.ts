import type {PoolClient} from 'pg';

import {pool} from './db-pool.js';
import {metrics} from './metrics.js';
import {operationalError} from './observability.js';

export type PdfAuditAction =
  | 'upload'
  | 'download'
  | 'annotation.create'
  | 'annotation.update'
  | 'annotation.delete'
  | 'worker.failure'
  | 'feature.denied';

export type PdfAuditResult = 'success' | 'failure' | 'denied';

/** Identifiers only: never PDF bodies, annotation quotes, URIs, or bytes. */
export type PdfAuditInput = {
  actorId: string;
  documentId?: string | null;
  assetId?: string | null;
  annotationId?: string | null;
  action: PdfAuditAction;
  result: PdfAuditResult;
  requestId: string;
};

/**
 * Append one identifier-only PDF audit row. Mutation audit is part of the
 * operation, so insert failures propagate. Read audit is best-effort: a
 * readable PDF must remain downloadable during an audit-database outage, so
 * download-audit failures instead produce a sanitized event and a counter.
 */
export async function recordPdfAuditEvent(
  input: PdfAuditInput,
  client?: PoolClient,
): Promise<void> {
  try {
    await (client ?? pool).query(
      `INSERT INTO pdf_audit_events
         (actor_id, document_id, asset_id, annotation_id, action, result, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.actorId,
        input.documentId ?? null,
        input.assetId ?? null,
        input.annotationId ?? null,
        input.action,
        input.result,
        input.requestId,
      ],
    );
  } catch (error) {
    if (input.action !== 'download') throw error;
    metrics.pdfAuditFailures.inc();
    operationalError('PdfAuditFailed');
  }
}
