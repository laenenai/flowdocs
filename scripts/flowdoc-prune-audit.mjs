#!/usr/bin/env node
/**
 * Prune expired rows from flowdoc_transfers only (never flowdoc_imports).
 * No DDL is executed. Requires DATABASE_URL; prefer --dry-run before deleting.
 */
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--dry-run') || args.length > 1) {
  console.error('Usage: DATABASE_URL=... node scripts/flowdoc-prune-audit.mjs [--dry-run]');
  process.exit(2);
}

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  console.error('DATABASE_URL is required');
  process.exit(2);
}
process.env.DATABASE_URL = databaseUrl;

const rawDays = process.env.FLOWDOC_AUDIT_RETENTION_DAYS?.trim() ?? '365';
if (!/^\d+$/.test(rawDays) || !Number.isSafeInteger(Number(rawDays)) || Number(rawDays) <= 0) {
  console.error('FLOWDOC_AUDIT_RETENTION_DAYS must be a positive integer');
  process.exit(2);
}

const dryRun = args.includes('--dry-run');
let pool;
let unregister;
try {
  const {register} = await import('tsx/esm/api');
  unregister = await register();
  ({pool} = await import('../packages/server/src/db-pool.ts'));
  const {pruneFlowdocAudit} = await import(
    '../packages/server/src/flowdoc/audit-retention.ts'
  );
  const result = await pruneFlowdocAudit({
    olderThanDays: Number(rawDays),
    dryRun,
  });
  console.log(
    dryRun
      ? `FlowDoc audit dry-run: ${result.candidates} rows are older than ${rawDays} days; deleted 0`
      : `FlowDoc audit pruning: deleted ${result.deleted} rows in ${result.batches} batches`,
  );
} catch (error) {
  console.error(
    `FlowDoc audit pruning failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
} finally {
  try {
    await pool?.end();
  } catch (error) {
    console.error(
      `FlowDoc audit database shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
  await unregister?.();
}
