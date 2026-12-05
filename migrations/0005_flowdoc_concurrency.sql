-- Cross-instance FlowDoc transfer leases. Each acquisition transaction takes
-- a direction-scoped advisory lock before pruning expired rows and applying
-- the limit, so separate server instances cannot over-admit a direction.

CREATE TABLE IF NOT EXISTS flowdoc_concurrency_leases (
  direction  text NOT NULL CHECK (direction IN ('import','export')),
  lease_id   text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flowdoc_concurrency_direction_expiry_idx
  ON flowdoc_concurrency_leases (direction, expires_at);
