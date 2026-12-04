import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {afterEach, describe, expect, it} from 'vitest';

import {createLocalStorageProvider} from './storage-local.js';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lexical-assets-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, {force: true, recursive: true})),
  );
});

describe('local storage provider', () => {
  it('round-trips ciphertext through a nested key', async () => {
    const root = await tempDir();
    const storage = createLocalStorageProvider({
      nodeEnv: 'test',
      rootDir: root,
    });
    const body = Buffer.from('ciphertext');

    await storage.put('documents/doc/assets/one', body, 'application/octet-stream');
    await expect(storage.get('documents/doc/assets/one')).resolves.toEqual(
      body,
    );

    await storage.delete('documents/doc/assets/one');
    await expect(storage.get('documents/doc/assets/one')).rejects.toThrow();
  });

  it('is idempotent when deleting a missing object', async () => {
    const root = await tempDir();
    const storage = createLocalStorageProvider({
      nodeEnv: 'test',
      rootDir: root,
    });
    await expect(storage.delete('missing')).resolves.toBeUndefined();
  });

  it.each([
    '../escape',
    '../../etc/passwd',
    '/absolute/path',
    'nested/../../escape',
    'windows\\path',
  ])('rejects path traversal key %s', async (key) => {
    const storage = createLocalStorageProvider({
      nodeEnv: 'test',
      rootDir: await tempDir(),
    });
    await expect(
      storage.put(key, Buffer.from('x'), 'application/octet-stream'),
    ).rejects.toThrow(/storage key/i);
    await expect(storage.get(key)).rejects.toThrow(/storage key/i);
    await expect(storage.delete(key)).rejects.toThrow(/storage key/i);
  });

  it('refuses to construct in production', async () => {
    const root = await tempDir();
    expect(() =>
      createLocalStorageProvider({
        nodeEnv: 'production',
        rootDir: root,
      }),
    ).toThrow(/production/);
  });

  it('creates its root directory on ensureBucket', async () => {
    const root = path.join(await tempDir(), 'nested', 'assets');
    const storage = createLocalStorageProvider({
      nodeEnv: 'test',
      rootDir: root,
    });
    await storage.ensureBucket?.();
    await storage.put('one', Buffer.from('hello'), 'application/octet-stream');
    await expect(storage.get('one')).resolves.toEqual(Buffer.from('hello'));
  });
});
