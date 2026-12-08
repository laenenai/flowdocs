import {pool} from '../db-pool.js';
import {registerTreeArtifactCopy} from '../tree/activity-store.js';
import type {FlowdocProfile} from './types.js';

export type FlowdocTransferDirection = 'export' | 'import';

export type FlowdocTransferStatus = 'success' | 'failure' | 'denied';

/** A single `flowdoc_transfers` audit row (migration 0004). */
export type FlowdocTransferAuditInput = {
  requestId: string;
  direction: FlowdocTransferDirection;
  status: FlowdocTransferStatus;
  /** Null unless the failure was mapped to a machine-readable code. */
  errorCode: string | null;
  /** Null when the request failed before a document was resolved. */
  documentId: string | null;
  bucket: string;
  /** Null when the request failed before an object key was resolved. */
  key: string | null;
  actorId: string;
  profile: FlowdocProfile;
  includeHistory: boolean;
  formatVersion: number;
  /** The source document revision at export time, when known. */
  sourceRevision: number | null;
  archiveSha256: string | null;
  byteSize: number | null;
  /** Already validated and capped by the caller; stored verbatim. */
  warnings: string[];
};

/**
 * Append-only audit for every FlowDoc export and import attempt. Audit is
 * part of the operation, not a side effect: a database failure here must
 * reach the caller instead of silently losing the record.
 */
export async function recordFlowdocTransfer(
  input: FlowdocTransferAuditInput,
): Promise<void> {
  await pool.query(
    `INSERT INTO flowdoc_transfers
       (request_id, direction, status, error_code, document_id, bucket,
        key, actor_id, profile, include_history, format_version,
        source_revision, archive_sha256, byte_size, warnings)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
    [
      input.requestId,
      input.direction,
      input.status,
      input.errorCode,
      input.documentId,
      input.bucket,
      input.key,
      input.actorId,
      input.profile,
      input.includeHistory,
      input.formatVersion,
      input.sourceRevision,
      input.archiveSha256,
      input.byteSize,
      JSON.stringify(input.warnings),
    ],
  );
  if (input.direction === 'export' && input.status === 'success' && input.documentId !== null && input.archiveSha256 !== null) {
    await registerTreeArtifactCopy({
      id: `export-${input.archiveSha256}`,copyKind: 'export',targetDocumentId: input.documentId,
      retentionClass: 'backups',ownerArtifactId: input.documentId,blocksContent: false,
    });
  }
}
