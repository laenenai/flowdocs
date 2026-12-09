import path from 'node:path';
import {fileURLToPath} from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Repository root (the directory holding package.json and .env.example). */
export const REPO_ROOT = path.resolve(MODULE_DIR, '../../..');

/**
 * Resolve a documented config file against the repository root.
 *
 * Local environment files use repo-relative secrets such as
 * `.data/openbao-token`. The server is launched both from the repo root (the
 * app stack) and from `packages/server` (npm workspace scripts), so resolving
 * against process.cwd() would select two different files. Absolute paths are
 * returned unchanged for deployment-managed token mounts.
 */
export function resolveRepoFile(value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(REPO_ROOT, value);
}
