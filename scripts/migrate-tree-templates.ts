import {readFile} from 'node:fs/promises';

import {SERVICE_ACTOR} from '../packages/server/src/auth.js';
import {internalOperationContext} from '../packages/server/src/auth-request.js';
import {pool} from '../packages/server/src/db-pool.js';
import {ensureBuiltInTreeTemplates} from '../packages/server/src/templates/default-tree.js';
import {migrateLegacyTrees} from '../packages/server/src/tree/migration.js';
import type {SignedLegacyMigrationEvidence} from '../packages/server/src/tree/migration-policy.js';

async function main(): Promise<number> {
  const args = process.argv.slice(2).filter((argument) => argument !== '--');
  const evidence = new Map<string, SignedLegacyMigrationEvidence>();
  let retryUnrepresentableTreeId: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--retry-unrepresentable') {
      retryUnrepresentableTreeId = args[++index];
      if (retryUnrepresentableTreeId === undefined) throw new Error('--retry-unrepresentable requires a tree id');
      continue;
    }
    if (argument === '--evidence') {
      const specification = args[++index] ?? '';
      const separator = specification.indexOf(':');
      if (separator <= 0 || separator === specification.length - 1) {
        throw new Error('--evidence requires <tree-id>:<signed-json-file>');
      }
      const treeId = specification.slice(0, separator);
      const filename = specification.slice(separator + 1);
      // Unknown JSON is not converted or completed here. The policy verifies
      // the complete signed envelope and every typed assignment.
      evidence.set(treeId, JSON.parse(await readFile(filename, 'utf8')) as SignedLegacyMigrationEvidence);
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  await ensureBuiltInTreeTemplates();
  const result = await migrateLegacyTrees({
    actor: internalOperationContext(SERVICE_ACTOR).user,
    externalEvidenceByTree: evidence,
    ...(retryUnrepresentableTreeId === undefined ? {} : {retryUnrepresentableTreeId}),
  });
  // Counts only: never print principals, capabilities, signed evidence, diffs,
  // content ids, or labels into an operational log.
  console.log(JSON.stringify(result));
  return result.failed > 0 || result.unrepresentable > 0 ? 1 : 0;
}

main()
  .then((code) => {process.exitCode = code;})
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Tree migration failed');
    process.exitCode = 1;
  })
  .finally(async () => {await pool.end();});
