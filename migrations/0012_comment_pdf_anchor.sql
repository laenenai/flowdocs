-- PDF threads reuse asset_id and link to an annotation on a zero-based page.
-- Nullable columns keep legacy text and image rows unchanged.
ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS annotation_id text,
  ADD COLUMN IF NOT EXISTS page integer;

-- Do not validate legacy rows: anchorOf deliberately renders malformed old
-- anchors as text, while new writes may use only the three supported kinds.
ALTER TABLE comment_threads
  ADD CONSTRAINT comment_threads_anchor_kind_check
  CHECK (anchor_kind IN ('text', 'image', 'pdf')) NOT VALID;
