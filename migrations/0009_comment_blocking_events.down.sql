-- Reverse of 0009_comment_blocking_events.

DROP INDEX IF EXISTS comment_blocking_events_thread_idx;
DROP TABLE IF EXISTS comment_blocking_events;
