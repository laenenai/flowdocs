-- Reverse of 0014_pdf_audit_events. Dropping this table destroys its audit
-- history; use only for rollback tooling and disposable environments.
DROP TABLE IF EXISTS pdf_audit_events;
