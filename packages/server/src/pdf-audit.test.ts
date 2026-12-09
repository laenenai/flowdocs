import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {beforeEach, afterEach, describe, expect, it, vi} from 'vitest';

import {pool} from './db-pool.js';
import {metrics} from './metrics.js';
import {
  recordPdfAuditEvent,
  type PdfAuditAction,
  type PdfAuditResult,
} from './pdf-audit.js';

const ACTIONS: PdfAuditAction[] = [
  'upload',
  'view',
  'download',
  'annotation.create',
  'annotation.update',
  'annotation.delete',
  'worker.failure',
  'feature.denied',
];
const RESULTS: PdfAuditResult[] = ['success', 'failure', 'denied'];

function input(overrides: Partial<Parameters<typeof recordPdfAuditEvent>[0]> = {}) {
  return {
    actorId: 'pdf-audit-unit-actor',
    documentId: '11111111-1111-4111-8111-111111111111',
    assetId: '22222222-2222-4222-8222-222222222222',
    annotationId: 'annotation-1',
    action: 'upload' as const,
    result: 'success' as const,
    requestId: 'pdf-audit-unit-request',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('recordPdfAuditEvent failure semantics', () => {
  beforeEach(() => {
    metrics.pdfAuditFailures.reset();
  });

  it.each(['upload', 'annotation.create', 'annotation.update', 'annotation.delete'] as const)(
    'propagates an insert failure for mutation %s',
    async (action) => {
      vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('audit unavailable'));
      await expect(recordPdfAuditEvent(input({action}))).rejects.toThrow('audit unavailable');
    },
  );

  it.each(['view', 'download'] as const)(
    'does not fail a readable %s when the audit insert fails',
    async (action) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.spyOn(pool, 'query').mockRejectedValueOnce(new Error('audit unavailable'));

      await expect(recordPdfAuditEvent(input({action}))).resolves.toBeUndefined();

      const output = log.mock.calls.map((call) => String(call[0])).join('\n');
      expect(output).toContain('PdfAuditFailed');
      expect(output).not.toContain('audit unavailable');
      const scrape = await metrics.registry.metrics();
      expect(scrape).toMatch(/flowdoc_pdf_audit_failures_total\{[^}]*\} 1(?:\.\d+)?/);
    },
  );
});

describe.skipIf(!TEST_DATABASE_URL)('PDF audit Postgres schema and rows', () => {
  const actorId = `pdf-audit-integration-${crypto.randomUUID()}`;

  afterEach(async () => {
    await pool.query('DELETE FROM pdf_audit_events WHERE actor_id = $1', [actorId]);
  });

  it('has only identifier and audit-metadata columns, the scoped index, and an identifiers-only comment', async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'pdf_audit_events'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id', 'at', 'actor_id', 'document_id', 'asset_id', 'annotation_id',
      'action', 'result', 'request_id',
    ]);

    const index = await pool.query<{indexdef: string}>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = current_schema() AND tablename = 'pdf_audit_events'
          AND indexname = 'pdf_audit_events_document_idx'`,
    );
    expect(index.rows[0]?.indexdef).toContain('(document_id, at DESC)');

    const comment = await pool.query<{description: string}>(
      `SELECT obj_description('pdf_audit_events'::regclass, 'pg_class') AS description`,
    );
    expect(comment.rows[0]?.description).toMatch(/identifiers only/i);
    expect(comment.rows[0]?.description).toMatch(/never.*(?:bodies|quotes|bytes)/i);
  });

  it.each(ACTIONS.flatMap((action) => RESULTS.map((result) => ({action, result}))))(
    'persists $action/$result without content fields',
    async ({action, result}) => {
      const requestId = `${actorId}-${action}-${result}`;
      await recordPdfAuditEvent({
        actorId,
        documentId: 'doc-fixture',
        assetId: 'asset-fixture',
        annotationId: 'annotation-fixture',
        action,
        result,
        requestId,
      });

      const row = await pool.query(
        `SELECT actor_id, document_id, asset_id, annotation_id, action, result, request_id
           FROM pdf_audit_events WHERE request_id = $1`,
        [requestId],
      );
      expect(row.rows).toEqual([{
        actor_id: actorId,
        document_id: 'doc-fixture',
        asset_id: 'asset-fixture',
        annotation_id: 'annotation-fixture',
        action,
        result,
        request_id: requestId,
      }]);
      expect(Object.keys(row.rows[0] ?? {})).not.toEqual(expect.arrayContaining([
        'body', 'bytes', 'quote', 'document_uri', 'blocked_uri',
      ]));
    },
  );
});
