ALTER TABLE comment_threads
  DROP CONSTRAINT IF EXISTS comment_threads_anchor_kind_check,
  DROP COLUMN IF EXISTS annotation_id,
  DROP COLUMN IF EXISTS page;
