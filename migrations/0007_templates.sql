-- FlowDoc templates: a published template version is an immutable manifest
-- that a document is created from. Bucket-scoped templates belong to exactly
-- one bucket; deployment-scoped templates are available everywhere.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

CREATE TABLE IF NOT EXISTS templates (
  template_id   text NOT NULL,
  version       text NOT NULL,
  scope         text NOT NULL CHECK (scope IN ('bucket', 'deployment')),
  bucket        text REFERENCES buckets(name) ON DELETE CASCADE,
  status        text NOT NULL CHECK (status IN ('draft', 'published', 'deprecated')),
  label         jsonb NOT NULL,
  manifest      jsonb NOT NULL,
  manifest_hash text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (template_id, version),
  CHECK ((scope = 'bucket' AND bucket IS NOT NULL)
      OR (scope = 'deployment' AND bucket IS NULL))
);

CREATE INDEX IF NOT EXISTS templates_scope_idx
  ON templates (bucket, status, published_at DESC);
