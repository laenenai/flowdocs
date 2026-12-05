# ADR 0019: Versioned SQL migrations with AUTO_MIGRATE and a CLI

- **Status:** Accepted; implementation in progress
- **Date:** 2026-12-05
- **Related:** ADR 0006, ADR 0016, ADR 0020

## Context

`initSchema()` runs `CREATE TABLE IF NOT EXISTS` and
`ALTER TABLE … ADD COLUMN IF NOT EXISTS` on every startup. It has no history,
ordering, checksums, or concurrency control, cannot express data migrations,
and couples DDL to app rollout. That is not safe for production or multiple
instances.

## Decision

Use versioned SQL migrations in `migrations/`, with:

- a `schema_migrations` table (`name`, SHA-256 `checksum`, `applied_at`);
- a Postgres advisory lock so concurrent runners serialize;
- filename order, one logical change per migration;
- a transaction per migration unless the file starts with
  `-- flowdoc:no-transaction` (for `CREATE INDEX CONCURRENTLY`);
- immutable applied migrations; checksum drift is a hard error;
- a baseline migration for the existing schema and a buckets/keys migration
  using expand/contract;
- batched, idempotent backfills.

Commands: `npm run db:migrate`, `db:migrate:status`,
`db:migrate:create -- <name>`, and a dev-only `db:migrate:down`.

Startup uses `AUTO_MIGRATE`. When true, migrations run before the server
listens. When false, startup checks status and fails fast with a clear “run
`npm run db:migrate`” error if migrations are pending. Default false in
production, true in dev/test, with an explicit test override.

CI migrates from an empty database and checks status. The preferred production
path remains a separate deploy job; `AUTO_MIGRATE` is an operational option,
not the primary strategy.

## Consequences

- Schema changes become reviewable, ordered, and auditable.
- Multiple instances can start safely; only one runner holds the lock.
- Expand/contract is required for zero-downtime changes.
- Long locks and non-concurrent index builds must be avoided deliberately.
- The runtime database role no longer needs DDL privileges in production.
- The buckets slice is the first real migration and exercises the runner.

## References

- `docs/SECURITY.md` §7
- `docs/superpowers/specs/2026-12-05-buckets-keys-design.md`
- Design discussion, 2026-12-05
