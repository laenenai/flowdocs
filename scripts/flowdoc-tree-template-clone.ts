/**
 * Clone the built-in default tree template into a new standalone draft.
 *
 * Usage:
 *   ./node_modules/.bin/tsx scripts/flowdoc-tree-template-clone.ts \
 *     --id acme/project --version 1.0.0 --output templates/acme-project.json
 *
 * The clone is a one-time deep copy of the complete built-in default manifest
 * under the given new template id and initial SemVer, with no source pointer
 * or lineage. The author edits the draft and publishes it with
 * `npm run templates:publish`; publishing or editing the clone never changes
 * the built-in, and later built-in publications never change the clone.
 *
 * This script never imports the database: identity and manifest validation
 * happen through the same canonical validator the server uses.
 */
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {cloneTreeManifest} from '../packages/server/src/templates/clone.js';
import {DEFAULT_TREE_MANIFEST} from '../packages/server/src/templates/default-tree.js';
import {templateManifestHash} from '../packages/server/src/templates/validate.js';

const USAGE =
  'Usage: flowdoc-tree-template-clone -- --id <new template id> --version <exact SemVer> --output <file>';

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

type CloneArgs = {
  id: string;
  version: string;
  output: string;
};

function readArgs(argv: readonly string[]): CloneArgs {
  let id: string | null = null;
  let version: string | null = null;
  let output: string | null = null;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${arg}. ${USAGE}`);
    }
    index += 1;
    switch (arg) {
      case '--id':
        if (value.trim() === '') {
          throw new Error(`--id must be a non-empty template id. ${USAGE}`);
        }
        id = value;
        break;
      case '--version':
        if (!SEMVER_RE.test(value)) {
          throw new Error(
            `--version must be exact SemVer MAJOR.MINOR.PATCH — never latest, a range, or a wildcard. ${USAGE}`,
          );
        }
        version = value;
        break;
      case '--output':
        if (value.trim() === '') {
          throw new Error(`--output must be a file path. ${USAGE}`);
        }
        output = value;
        break;
      default:
        throw new Error(`Unknown option ${arg}. ${USAGE}`);
    }
  }

  if (id === null) {
    throw new Error(`Missing --id. ${USAGE}`);
  }
  if (version === null) {
    throw new Error(`Missing --version. ${USAGE}`);
  }
  if (output === null) {
    throw new Error(`Missing --output. ${USAGE}`);
  }
  return {id, version, output};
}

async function main(): Promise<void> {
  const args = readArgs(process.argv.slice(2));
  const manifest = cloneTreeManifest(DEFAULT_TREE_MANIFEST, {
    id: args.id,
    version: args.version,
  });

  await mkdir(path.dirname(args.output), {recursive: true});
  await writeFile(args.output, `${JSON.stringify(manifest, null, 2)}\n`);

  console.log(`template ${manifest.id}@${manifest.version} schema 3`);
  console.log(`manifest hash: ${templateManifestHash(manifest)}`);
  console.log(`standalone draft written to ${args.output}`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
