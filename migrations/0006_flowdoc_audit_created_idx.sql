-- Support retention dry-runs and cutoff-ordered, batched audit pruning.
-- Numbered 0006 to leave 0005 for the concurrent limiter migration.

CREATE INDEX IF NOT EXISTS flowdoc_transfers_created_at_idx
  ON flowdoc_transfers (created_at);
