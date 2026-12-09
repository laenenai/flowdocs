DROP TABLE IF EXISTS tree_content_invalidations;
DROP INDEX IF EXISTS document_tree_events_room_head_idx;
-- Review activity can create several rows per tree_version. Remove exactly the
-- rows this migration introduced before restoring the one-event-per-version
-- constraint; structural rows stay.
DELETE FROM document_tree_events WHERE review_only = true;
ALTER TABLE document_tree_events DROP COLUMN IF EXISTS review_only;
ALTER TABLE document_tree_events
  ADD CONSTRAINT document_tree_events_document_id_tree_version_key
  UNIQUE (document_id, tree_version);
