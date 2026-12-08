import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {config as loadEnv} from 'dotenv';

import {
  createMigration,
  getMigrationStatus,
  rollbackMigration,
  runMigrations,
} from './migrations.js';
import {operationalError} from './observability.js';

loadEnv({quiet: true});
loadEnv({
  path: path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../.env',
  ),
  quiet: true,
});

process.env.DATABASE_URL ??=
  'postgres://lexical:lexical@localhost:5434/lexical';

async function main(): Promise<number> {
  const args = process.argv.slice(2).filter((argument) => argument !== '--');
  const [command, ...positional] = args;

  if (command === 'up') {
    const result = await runMigrations({
      logger: (message) => console.log(message),
    });
    if (result.applied.length === 0) {
      console.log('Database schema is up to date.');
    } else {
      console.log(`Applied migrations:\n  ${result.applied.join('\n  ')}`);
    }
    return 0;
  }

  if (command === 'status') {
    const status = await getMigrationStatus();
    console.log(`Applied: ${status.applied.length}`);
    for (const record of status.applied) {
      console.log(`  ${record.name} (${record.appliedAt})`);
    }
    console.log(`Pending: ${status.pending.length}`);
    for (const name of status.pending) {
      console.log(`  ${name}`);
    }
    if (status.drifted.length > 0) {
      operationalError('MigrationFailed');
      return 1;
    }
    return status.pending.length > 0 ? 1 : 0;
  }

  if (command === 'create') {
    const name = positional.join(' ').trim();
    if (name === '') {
      console.error('Usage: npm run db:migrate:create -- <name>');
      return 2;
    }
    const created = await createMigration(name);
    console.log(`Created ${path.relative(process.cwd(), created)}`);
    return 0;
  }

  if (command === 'down') {
    if (process.env.NODE_ENV === 'production') {
      console.error(
        'db:migrate:down is a development tool; production policy is forward-fix.',
      );
      return 2;
    }
    const number = Number(positional[0]);
    if (!Number.isInteger(number) || number <= 0) {
      console.error('Usage: npm run db:migrate:down -- <migration-number>');
      return 2;
    }
    const result = await rollbackMigration(number);
    console.log(
      result.reverted.length === 0
        ? 'Nothing to roll back.'
        : `Reverted migrations:\n  ${result.reverted.join('\n  ')}`,
    );
    return 0;
  }

  console.error(
    'Usage: migrate-cli <up|status|create|down> [-- <name|number>]',
  );
  return 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    operationalError('MigrationFailed');
    process.exitCode = 1;
  });
