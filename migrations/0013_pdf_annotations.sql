-- PDF marks are document- and asset-scoped rows. Comments link to them by id
-- but remain independent: deleting a mark is reversible at the data layer and
-- never deletes a comment thread.
CREATE TABLE IF NOT EXISTS pdf_annotations (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  asset_id    text NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
  page        integer NOT NULL CHECK (page >= 0),
  kind        text NOT NULL CHECK (
    kind IN ('highlight', 'underline', 'strikeout', 'pin', 'rect', 'ink')
  ),
  geometry    jsonb NOT NULL,
  quote       text NOT NULL,
  style       jsonb NOT NULL,
  author_id   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz
);

CREATE INDEX IF NOT EXISTS pdf_annotations_document_asset_idx
  ON pdf_annotations (document_id, asset_id, deleted_at);
