/**
 * Copy the generated API documents next to the compiled server so the
 * production image can serve /openapi.json and /api/mcp-tools.json without
 * shipping the docs directory.
 */
import {copyFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const targetDir = path.join(root, 'packages', 'server', 'dist');

const files = [
  ['docs/openapi.json', 'openapi.json'],
  ['docs/mcp-tools.json', 'mcp-tools.json'],
];

await mkdir(targetDir, {recursive: true});
for (const [source, name] of files) {
  const from = path.join(root, source);
  const to = path.join(targetDir, name);
  await copyFile(from, to);
  console.log(`copied ${source} -> ${path.relative(root, to)}`);
}
