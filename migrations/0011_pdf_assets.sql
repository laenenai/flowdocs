-- PDF assets carry page-level metadata alongside the existing page-1
-- dimensions in width/height:
--
-- - page_count drives the client viewer's page list and find surface.
-- - pdf_metadata keeps the page-1 MediaBox/CropBox, rotation, and UserUnit
--   snapshot so the client can lay out the block before the first render.
--
-- Both columns are nullable: image assets have neither, and PDF assets
-- record null boxes when the page-1 dictionaries could not be read.

ALTER TABLE document_assets
  ADD COLUMN IF NOT EXISTS page_count   integer,
  ADD COLUMN IF NOT EXISTS pdf_metadata jsonb;
