-- Reverse of 0004_flowdoc_transfers: drop the import staging and transfer
-- audit tables. Indexes drop with their tables; every statement is
-- idempotent. Staging rows are transient, but dropping flowdoc_transfers
-- destroys the audit history — production policy is forward-fix; this file
-- serves the rollback tooling and disposable environments.

DROP TABLE IF EXISTS flowdoc_imports;
DROP TABLE IF EXISTS flowdoc_transfers;
