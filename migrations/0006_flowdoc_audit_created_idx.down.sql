-- Reverse of 0006_flowdoc_audit_created_idx; idempotent for rollback tooling.

DROP INDEX IF EXISTS flowdoc_transfers_created_at_idx;
