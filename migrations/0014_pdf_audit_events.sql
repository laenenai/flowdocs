-- PDF access and failure audit trail. Rows deliberately carry no foreign keys
-- so the audit survives document and asset deletion.
CREATE TABLE IF NOT EXISTS pdf_audit_events (
  id            bigserial PRIMARY KEY,
  at            timestamptz NOT NULL DEFAULT now(),
  actor_id      text NOT NULL,
  document_id   text,
  asset_id      text,
  annotation_id text,
  action        text NOT NULL CHECK (action IN (
    'upload', 'view', 'download', 'annotation.create', 'annotation.update',
    'annotation.delete', 'worker.failure', 'feature.denied'
  )),
  result        text NOT NULL CHECK (result IN ('success', 'failure', 'denied')),
  request_id    text NOT NULL
);

CREATE INDEX IF NOT EXISTS pdf_audit_events_document_idx
  ON pdf_audit_events (document_id, at DESC);

COMMENT ON TABLE pdf_audit_events IS
  'PDF audit identifiers only: never bodies, quotes, document bytes, URIs, or other content.';
