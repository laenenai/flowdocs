-- FlowDoc Postgres roles: least-privilege split between the runtime API and
-- the migration runner.
--
-- Run by the bootstrap administrator (superuser) on a fresh cluster, and
-- RE-RUN it after the migrations have applied: the migration runner
-- creates the `schema_migrations` bookkeeping table as `flowdoc_migrate`,
-- so the blanket ALTER DEFAULT PRIVILEGES below grants the runtime role
-- DML on it too — the per-table DO block re-pins it read-only, and that
-- only takes effect once the table exists. Every statement in this file
-- is idempotent, so re-running is always safe. Bootstrap order for a
-- fresh database:
--
--   1. CREATE DATABASE flowdoc;
--   2. run this file as the bootstrap admin (roles, grants, TLS floor);
--   3. ALTER DATABASE flowdoc OWNER TO flowdoc_migrate;
--      (the migration role must own the schema objects so ALTER TABLE in
--       later migrations is permitted; the runtime role never owns
--       anything)
--   4. run migrations AS flowdoc_migrate
--      (node packages/server/dist/migrate-cli.js up with
--       DATABASE_URL=postgres://flowdoc_migrate:...@host/flowdoc?uselibpqcompat=true&sslmode=verify-full&sslrootcert=/etc/flowdoc/postgres-ca.pem);
--   5. run this file AGAIN (the revoke in the DO block now fires and
--      leaves schema_migrations read-only for the runtime role; also
--      grants DML on every table step 4 created);
--   6. start the API instances AS flowdoc_runtime.
--
--   The runtime role: DML only (SELECT/INSERT/UPDATE/DELETE) on the
--   application tables and the migration bookkeeping table (read-only —
--   the app reports pending migrations in /api/ready), sequence usage,
--   and NOTHING else: no CREATE/ALTER/DROP (no DDL), no ownership, no
--   role management.
--
--   The migration role: owns the schema and may create/alter/drop
--   application objects (CREATE on schema public). It is used only by the
--   migration job, never by the serving fleet. The runner serializes
--   itself with a session advisory lock, so exactly one migration job can
--   apply at a time.
--
-- TLS-required connections: pg_hba.conf must gate the flowdoc database to
-- TLS-only for these roles (plaintext is rejected explicitly), and the
-- cluster must run with ssl=on plus server certificate material:
--
--   hostssl   flowdoc  flowdoc_runtime   10.20.30.0/24  scram-sha-256
--   hostssl   flowdoc  flowdoc_migrate   10.20.30.0/24  scram-sha-256
--   hostnossl flowdoc  all               0.0.0.0/0     reject
--
-- The protocol floor (TLSv1.2) is pinned cluster-wide further below.
--
-- Passwords are placeholders: provision real values through OpenBao's
-- database secrets engine (static roles rotate these on a schedule):
--
--   bao write database/static-roles/flowdoc-runtime \
--     db-name=flowdoc username=flowdoc_runtime \
--     rotation-period=24h
--
-- The Nomad jobs read the current credentials from
-- database/static-creds/flowdoc-runtime (API job) and
-- database/static-creds/flowdoc-migrate (migration job).

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------

DO $create_roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flowdoc_runtime') THEN
    CREATE ROLE flowdoc_runtime LOGIN
      PASSWORD 'REPLACE_WITH_OPENBAO_ISSUED_PASSWORD'
      CONNECTION LIMIT 100;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flowdoc_migrate') THEN
    CREATE ROLE flowdoc_migrate LOGIN
      PASSWORD 'REPLACE_WITH_OPENBAO_ISSUED_PASSWORD'
      CONNECTION LIMIT 3;
  END IF;
END
$create_roles$;

-- Revoke dangerous attributes in case the roles pre-existed with them.
ALTER ROLE flowdoc_runtime NOCREATEDB NOCREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS;
ALTER ROLE flowdoc_migrate NOCREATEDB NOCREATEROLE NOSUPERUSER NOREPLICATION NOBYPASSRLS;

-- TLS is required for both roles. The per-role gate lives in pg_hba.conf
-- (hostssl only for these roles, hostnossl ... reject — see the lines at
-- the top of this file). The protocol floor is cluster-wide:
-- ssl_min_protocol_version is a SIGHUP-context parameter, so per-role
-- ALTER ROLE ... SET cannot pin it (PostgreSQL rejects it with
-- "parameter cannot be changed now" — verified on PG 17). ALTER SYSTEM is
-- the SQL-reachable mechanism and applies on reload; the cluster must
-- also be configured with ssl=on and server certificate material.
ALTER SYSTEM SET ssl_min_protocol_version = 'TLSv1.2';
SELECT pg_reload_conf();

GRANT CONNECT ON DATABASE flowdoc TO flowdoc_runtime, flowdoc_migrate;

-- ---------------------------------------------------------------------------
-- Schema access
-- ---------------------------------------------------------------------------

-- Runtime: may use existing objects, never create new ones (no CREATE on
-- the schema = no DDL).
GRANT USAGE ON SCHEMA public TO flowdoc_runtime;

-- Migration: owns/creates/alters application objects.
GRANT USAGE, CREATE ON SCHEMA public TO flowdoc_migrate;

-- ---------------------------------------------------------------------------
-- Runtime DML on the application tables (idempotent, and safe on a fresh
-- database where migrations have not run yet: absent tables are skipped).
-- ---------------------------------------------------------------------------

DO $grant_runtime$
DECLARE
  app_table text;
  app_tables text[] := ARRAY[
    'documents',
    'document_keys',
    'document_assets',
    'document_asset_variants',
    'comment_threads',
    'comment_replies',
    'document_versions',
    'document_translations',
    'buckets',
    'document_moves',
    'flowdoc_transfers',
    'flowdoc_imports',
    'flowdoc_concurrency_leases',
    -- Bookkeeping for the migration runner: the API reads it to report
    -- pending migrations in readiness; the migration role writes it.
    'schema_migrations'
  ];
BEGIN
  FOREACH app_table IN ARRAY app_tables LOOP
    IF to_regclass('public.' || app_table) IS NOT NULL THEN
      IF app_table = 'schema_migrations' THEN
        -- Read-only bookkeeping: the API reports pending migrations in
        -- /api/ready but never writes migration records. ALTER DEFAULT
        -- PRIVILEGES below grants DML on every table the migration role
        -- creates — including this one, which the runner creates — so
        -- re-pin it read-only on every run of this file.
        EXECUTE format(
          'GRANT SELECT ON TABLE public.%I TO flowdoc_runtime', app_table);
        EXECUTE format(
          'REVOKE INSERT, UPDATE, DELETE ON TABLE public.%I FROM flowdoc_runtime',
          app_table);
      ELSE
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO flowdoc_runtime',
          app_table);
      END IF;
    END IF;
  END LOOP;
END
$grant_runtime$;

-- Serial columns (documents, comment_threads, ...) draw from sequences.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO flowdoc_runtime;

-- ---------------------------------------------------------------------------
-- Future objects: tables and sequences created by later migrations (run
-- AS flowdoc_migrate) inherit the runtime grants automatically, so this
-- file only has to be re-run for role-level changes, not for new tables.
-- ---------------------------------------------------------------------------

ALTER DEFAULT PRIVILEGES FOR ROLE flowdoc_migrate IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO flowdoc_runtime;

ALTER DEFAULT PRIVILEGES FOR ROLE flowdoc_migrate IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO flowdoc_runtime;
