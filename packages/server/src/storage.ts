import {env} from './env.js';
import {createLocalStorageProvider} from './storage-local.js';
import {createS3StorageProvider} from './storage-s3.js';
import type {StorageProvider} from './storage-types.js';

let provider: StorageProvider | null = null;

function buildStorageProvider(): StorageProvider {
  if (env.STORAGE_PROVIDER === 'local') {
    return createLocalStorageProvider({
      nodeEnv: env.NODE_ENV,
      rootDir: env.ASSET_LOCAL_DIR,
    });
  }
  return createS3StorageProvider({
    accessKeyId: env.S3_ACCESS_KEY_ID,
    autoCreateBucket: env.S3_AUTO_CREATE_BUCKET,
    bucket: env.S3_BUCKET,
    endpoint: env.S3_ENDPOINT,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
    region: env.S3_REGION,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  });
}

export function getStorageProvider(): StorageProvider {
  provider ??= buildStorageProvider();
  return provider;
}

/** Test seam: replace the cached provider between cases. */
export function setStorageProviderForTests(
  next: StorageProvider | null,
): void {
  provider = next;
}
