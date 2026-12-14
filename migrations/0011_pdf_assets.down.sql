-- PDF metadata is derived at upload and never referenced elsewhere, so
-- rolling back only drops the two columns. Image assets were stored with
-- both null and lose nothing.
ALTER TABLE document_assets
  DROP COLUMN IF EXISTS page_count,
  DROP COLUMN IF EXISTS pdf_metadata;
