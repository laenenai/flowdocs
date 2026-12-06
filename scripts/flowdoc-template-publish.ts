/**
 * Publish an immutable FlowDoc template version.
 *
 * Usage:
 *   npm run templates:publish -- templates/policy.json --scope bucket --bucket acme
 *   npm run templates:publish -- templates/policy.json --scope deployment
 *
 * The manifest is validated before the database is touched. Connection details
 * come from DATABASE_URL (and the package .env files); secrets are never read
 * from argv.
 */
import {readFile} from 'node:fs/promises';

import {validateBucketName} from '../packages/server/src/scope.js';
import type {TemplateScope} from '../packages/server/src/templates/types.js';
import {parseTemplateManifest} from '../packages/server/src/templates/validate.js';

type PublishArgs = {
  file: string;
  scope: TemplateScope;
  bucket: string | null;
  createdBy: string | null;
};

const USAGE =
  'Usage: templates:publish -- <manifest.json> --scope bucket --bucket <name> [--created-by <id>] | --scope deployment [--created-by <id>]';

function readArgs(argv: readonly string[]): PublishArgs {
  let file: string | null = null;
  let scope: TemplateScope | null = null;
  let bucket: string | null = null;
  let createdBy: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith('--')) {
      if (file !== null) {
        throw new Error(`Unexpected argument "${arg}". ${USAGE}`);
      }
      file = arg;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${arg}. ${USAGE}`);
    }
    index += 1;

    switch (arg) {
      case '--scope':
        if (value !== 'bucket' && value !== 'deployment') {
          throw new Error(`--scope must be bucket or deployment. ${USAGE}`);
        }
        scope = value;
        break;
      case '--bucket':
        bucket = validateBucketName(value);
        break;
      case '--created-by':
        createdBy = value;
        break;
      default:
        throw new Error(`Unknown option ${arg}. ${USAGE}`);
    }
  }

  if (file === null) {
    throw new Error(`Missing manifest file. ${USAGE}`);
  }
  if (scope === null) {
    throw new Error(`Missing --scope. ${USAGE}`);
  }
  if (scope === 'bucket' && bucket === null) {
    throw new Error(`--scope bucket requires --bucket. ${USAGE}`);
  }
  if (scope === 'deployment' && bucket !== null) {
    throw new Error(`--scope deployment must not set --bucket. ${USAGE}`);
  }

  return {file, scope, bucket, createdBy};
}

async function main(): Promise<void> {
  const args = readArgs(process.argv.slice(2));
  const raw = JSON.parse(await readFile(args.file, 'utf8')) as unknown;
  const manifest = parseTemplateManifest(raw);

  let pool: {end: () => Promise<void>} | null = null;
  try {
    const [dbModule, poolModule] = await Promise.all([
      import('../packages/server/src/templates/db.js'),
      import('../packages/server/src/db-pool.js'),
    ]);
    pool = poolModule.pool;

    const record = await dbModule.publishTemplate({
      manifest,
      scope: args.scope,
      bucket: args.bucket,
      createdBy: args.createdBy,
    });

    const output =
      record.scope === 'bucket'
        ? `${record.templateId} ${record.version} ${record.scope} ${record.bucket}`
        : `${record.templateId} ${record.version} ${record.scope}`;
    console.log(output);
  } catch (error) {
    if (pool === null) {
      throw new Error(
        `Could not initialise the database connection; check DATABASE_URL and the server auth/storage environment. ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    throw error;
  } finally {
    if (pool !== null) {
      await pool.end();
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
