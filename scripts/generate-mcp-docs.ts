import { readFile, writeFile } from 'node:fs/promises';

import {
  collectToolManifest,
  renderToolManifest,
} from '../packages/mcp/src/tool-manifest.js';

const TARGET = new URL('../docs/mcp-tools.json', import.meta.url);
const check = process.argv.includes('--check');

function printDiff(current: string, next: string): void {
  const before = current.split('\n');
  const after = next.split('\n');
  const max = Math.max(before.length, after.length);
  let shown = 0;

  for (let index = 0; index < max && shown < 24; index += 1) {
    if (before[index] === after[index]) {
      continue;
    }
    if (before[index] !== undefined) {
      console.error(`  - ${before[index]}`);
    }
    if (after[index] !== undefined) {
      console.error(`  + ${after[index]}`);
    }
    shown += 1;
  }
}

const manifest = await collectToolManifest();
const next = renderToolManifest(manifest);

if (check) {
  let current = '';
  try {
    current = await readFile(TARGET, 'utf8');
  } catch {
    current = '';
  }

  if (current === next) {
    console.log(`MCP tool reference is up to date (${manifest.tools.length} tools).`);
    process.exit(0);
  }

  console.error(
    'docs/mcp-tools.json is out of date. Run `npm run docs:mcp` and commit the result.',
  );
  printDiff(current, next);
  process.exit(1);
}

await writeFile(TARGET, next);
console.log(
  `Wrote docs/mcp-tools.json (${manifest.tools.length} tools).`,
);
