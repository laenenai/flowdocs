import {randomUUID} from 'node:crypto';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';

import type {StorageProvider} from './storage-types.js';

export type LocalStorageOptions = {
  /** Directory that holds the objects. Defaults to ASSET_LOCAL_DIR. */
  rootDir: string;
  /** Defaults to NODE_ENV. Local storage is never allowed in production. */
  nodeEnv?: string;
};

function assertSafeKey(key: string): string {
  if (key === '' || key.includes('\u0000') || key.includes('\\')) {
    throw new Error('Invalid storage key');
  }
  if (path.posix.isAbsolute(key) || path.isAbsolute(key)) {
    throw new Error('Storage key must be relative');
  }
  const normalized = path.posix.normalize(key);
  if (
    normalized === '.' ||
    normalized === '' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error('Storage key path traversal rejected');
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new Error('Storage key must be relative');
  }
  return normalized;
}

/**
 * Development-only filesystem storage. Ciphertext is written atomically so a
 * crashed process never leaves a partially readable object behind.
 */
export function createLocalStorageProvider(
  options: LocalStorageOptions,
): StorageProvider {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error(
      'STORAGE_PROVIDER=local is not allowed when NODE_ENV=production; use STORAGE_PROVIDER=s3',
    );
  }
  const rootDir = path.resolve(options.rootDir);

  function resolveKey(key: string): string {
    const safeKey = assertSafeKey(key);
    const target = path.resolve(rootDir, ...safeKey.split('/'));
    const relative = path.relative(rootDir, target);
    if (
      relative === '' ||
      relative.startsWith('..') ||
      path.isAbsolute(relative)
    ) {
      throw new Error('Storage key path traversal rejected');
    }
    return target;
  }

  return {
    async ensureBucket(): Promise<void> {
      await mkdir(rootDir, {recursive: true});
    },

    async put(key: string, body: Buffer, _contentType: string): Promise<void> {
      const target = resolveKey(key);
      await mkdir(path.dirname(target), {recursive: true});
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, body, {mode: 0o600});
        await rename(temp, target);
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
      }
    },

    async get(key: string): Promise<Buffer> {
      return readFile(resolveKey(key));
    },

    async delete(key: string): Promise<void> {
      try {
        await unlink(resolveKey(key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return;
        }
        throw error;
      }
    },
  };
}
