import {pathToFileURL} from 'node:url';

import {assertRetentionDatabaseRole,pool,retentionPool} from '../packages/server/src/db-pool.js';
import {readLifecycleDays,retentionPurgeAuthorized,runTreeRetention} from '../packages/server/src/tree/lifecycle.js';

export async function main(): Promise<void> {
  const execute = process.argv.includes('--execute');
  const days = readLifecycleDays(process.env);
  const dryRun = !execute || process.argv.includes('--dry-run') || !retentionPurgeAuthorized(process.env,days);
  try {
    await assertRetentionDatabaseRole();
    const result = await runTreeRetention({now: new Date(),dryRun});
    // Explicitly bounded operational output: no receipt/resource hashes or IDs.
    console.log(JSON.stringify({candidates: result.candidates,batches: result.batches,
      receiptCount: result.receipts.length,mode: dryRun ? 'dry-run' : 'authorized-purge'}));
  } catch {
    console.error(JSON.stringify({result: 'failure',errorCode: 'TreeRetentionFailed'}));
    process.exitCode = 1;
  } finally {
    await Promise.all([pool.end(),retentionPool.end()]);
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
