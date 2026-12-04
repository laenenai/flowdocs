/**
 * Copy the OpenAPI document next to the compiled server so the production
 * image can serve /openapi.json without shipping the docs directory.
 */
import {copyFile, mkdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const source = path.join(root, 'docs', 'openapi.json');
const targetDir = path.join(root, 'packages', 'server', 'dist');
const target = path.join(targetDir, 'openapi.json');

await mkdir(targetDir, {recursive: true});
await copyFile(source, target);
console.log(`copied ${path.relative(root, source)} -> ${path.relative(root, target)}`);
