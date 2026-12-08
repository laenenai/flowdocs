\set ON_ERROR_STOP on

-- Run after migration 0017 with two pre-created LOGIN roles:
-- psql "$DATABASE_URL" \
--   -v runtime_login=flowdoc_api \
--   -v retention_login=flowdoc_retention \
--   -f scripts/provision-tree-role-membership.sql
-- Credentials belong in FLOWDOC_RUNTIME_DATABASE_URL and
-- FLOWDOC_RETENTION_DATABASE_URL respectively, never in this file.

DO $verify$
BEGIN
  IF current_user IN (:'runtime_login', :'retention_login') THEN
    RAISE EXCEPTION 'Run membership provisioning as the migration operator, not an application login';
  END IF;
END
$verify$;

GRANT flowdoc_tree_runtime TO :"runtime_login";
GRANT flowdoc_tree_retention TO :"retention_login";

-- Membership is intentionally singular: sharing either login across duties
-- makes the production readiness/worker role proofs fail closed.
REVOKE flowdoc_tree_retention FROM :"runtime_login";
REVOKE flowdoc_tree_runtime FROM :"retention_login";
