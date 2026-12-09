/**
 * Publish an immutable FlowDoc template version, or validate one without
 * touching the database.
 *
 * Usage:
 *   npm run templates:publish -- templates/policy.yaml --scope bucket --bucket acme
 *   npm run templates:publish -- templates/policy.json --scope deployment
 *   npm run templates:validate -- templates/vendor-policy/1.0.0.yaml
 *   npm run templates:publish -- templates/policy.yaml --dry-run
 *
 * `--validate` and `--dry-run` load, validate, and print the canonical manifest
 * and hash, then exit 0. They never import the database modules. Published
 * connection details come from DATABASE_URL (and the package .env files);
 * secrets are never read from argv.
 */
import {readFile} from 'node:fs/promises';

import {validateBucketName} from '../packages/server/src/scope.js';
import {loadTemplateSource} from '../packages/server/src/templates/authoring.js';
import {parseTreeTemplateManifest} from '../packages/server/src/templates/tree-manifest.js';
import type {TreeTemplateManifest} from '../packages/server/src/templates/tree-manifest.js';
import type {TemplateScope} from '../packages/server/src/templates/types.js';
import {
  canonicalJson,
  templateManifestHash,
} from '../packages/server/src/templates/validate.js';

type PublishArgs = {
  file: string;
  scope: TemplateScope | null;
  bucket: string | null;
  createdBy: string | null;
  validate: boolean;
  dryRun: boolean;
};

const USAGE =
  'Usage: templates:publish -- <manifest.yaml|manifest.yml|manifest.json> --scope bucket --bucket <name> [--created-by <id>] | --scope deployment [--created-by <id>] | --validate | --dry-run';

function readArgs(argv: readonly string[]): PublishArgs {
  let file: string | null = null;
  let scope: TemplateScope | null = null;
  let bucket: string | null = null;
  let createdBy: string | null = null;
  let validate = false;
  let dryRun = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--validate') {
      validate = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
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

  const checkOnly = validate || dryRun;
  if (!checkOnly && scope === null) {
    throw new Error(`Missing --scope (or use --validate/--dry-run). ${USAGE}`);
  }
  if (scope === 'bucket' && bucket === null) {
    throw new Error(`--scope bucket requires --bucket. ${USAGE}`);
  }
  if (scope === 'deployment' && bucket !== null) {
    throw new Error(`--scope deployment must not set --bucket. ${USAGE}`);
  }

  return {file, scope, bucket, createdBy, validate, dryRun};
}

/**
 * Parse a template file with the current tree-only path: the same
 * `loadTemplateSource` YAML/JSON loader and `parseTreeTemplateManifest`
 * parser the publish route uses. A schema-2/3 document is rejected here,
 * never silently accepted.
 */
export function parsePublishManifest(
  source: string,
  filename: string,
): TreeTemplateManifest {
  return parseTreeTemplateManifest(loadTemplateSource(source, filename));
}

/** Stable, human-readable output for validate and dry-run. */
function printManifest(manifest: TreeTemplateManifest): void {
  console.log(
    `template ${manifest.id}@${manifest.version} schema ${manifest.schema}`,
  );
  console.log(`manifest hash: ${templateManifestHash(manifest)}`);
  console.log(canonicalJson(manifest));
}

async function main(): Promise<void> {
  const args = readArgs(process.argv.slice(2));
  const source = await readFile(args.file, 'utf8');
  const manifest = parsePublishManifest(source, args.file);

  if (args.validate || args.dryRun) {
    printManifest(manifest);
    return;
  }

  // `args.scope` is non-null whenever the CLI reaches the publish path;
  // readArgs enforces it. The database modules are imported lazily so the
  // validate and dry-run paths never open a connection or require
  // DATABASE_URL.
  const scope = args.scope as TemplateScope;

  let pool: {end: () => Promise<void>} | null = null;
  try {
    const [dbModule, poolModule] = await Promise.all([
      import('../packages/server/src/templates/db.js'),
      import('../packages/server/src/db-pool.js'),
    ]);
    pool = poolModule.pool;

    const record = await dbModule.publishTemplate({
      manifest,
      scope,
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
