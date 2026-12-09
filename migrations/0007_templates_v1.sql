-- FlowDoc templates: a published template version is an immutable, tree-only
-- manifest that a document is created from. Bucket-scoped templates belong to
-- exactly one bucket; deployment-scoped templates are available everywhere.
--
-- This is the fresh v1 baseline: there is no template schema version column.
-- A stored manifest is always `schema: 1`, `kind: "tree"`, enforced here so a
-- document-template row can never enter the registry.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

CREATE TABLE IF NOT EXISTS templates (
  template_id   text NOT NULL,
  version       text NOT NULL,
  scope         text NOT NULL CHECK (scope IN ('bucket', 'deployment')),
  bucket        text REFERENCES buckets(name) ON DELETE RESTRICT,
  status        text NOT NULL CHECK (status IN ('draft', 'published', 'deprecated')),
  label         jsonb NOT NULL,
  manifest      jsonb NOT NULL,
  manifest_hash text NOT NULL,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (template_id, version),
  CHECK ((scope = 'bucket' AND bucket IS NOT NULL)
      OR (scope = 'deployment' AND bucket IS NULL)),
  -- A CHECK passes on SQL NULL, and a JSON null comparison yields NULL. Require
  -- both keys and force the whole predicate to true so absent and JSON-null
  -- values can never enter the registry.
  CONSTRAINT templates_manifest_v1_check CHECK ((
    manifest ? 'schema' AND manifest ? 'kind'
    AND manifest->>'schema' = '1' AND manifest->>'kind' = 'tree'
  ) IS TRUE)
);

CREATE INDEX IF NOT EXISTS templates_scope_idx
  ON templates (bucket, status, published_at DESC);
