import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import type {StorageProvider} from './storage-types.js';

/** Minimal client seam so tests can inject a fake without network access. */
export type S3ClientLike = {
  send(command: unknown): Promise<unknown>;
};

export type S3StorageOptions = {
  bucket: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean;
  autoCreateBucket?: boolean;
  /** Test seam. Defaults to a real S3Client built from the options above. */
  client?: S3ClientLike;
};

type S3Error = {
  name?: string;
  Code?: string;
  $metadata?: {httpStatusCode?: number};
};

function isNotFound(error: unknown): boolean {
  const candidate = (error ?? {}) as S3Error;
  return (
    candidate.name === 'NoSuchKey' ||
    candidate.name === 'NotFound' ||
    candidate.Code === 'NoSuchKey' ||
    candidate.Code === 'NotFound' ||
    candidate.$metadata?.httpStatusCode === 404
  );
}

function createClient(options: S3StorageOptions): S3ClientLike {
  const clientOptions = {
    credentials: {
      accessKeyId: options.accessKeyId ?? '',
      secretAccessKey: options.secretAccessKey ?? '',
    },
    forcePathStyle: options.forcePathStyle ?? true,
    region: options.region ?? 'us-east-1',
    // SeaweedFS and some other S3-compatible servers reject the newer default
    // checksum parameters. Only calculate/validate checksums when required.
    requestChecksumCalculation: 'WHEN_REQUIRED' as const,
    responseChecksumValidation: 'WHEN_REQUIRED' as const,
  };
  if (options.endpoint !== undefined && options.endpoint !== '') {
    return new S3Client({...clientOptions, endpoint: options.endpoint});
  }
  return new S3Client(clientOptions);
}

function isByteSource(value: unknown): value is {
  transformToByteArray(): Promise<Uint8Array>;
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as {transformToByteArray?: unknown}).transformToByteArray ===
      'function'
  );
}

async function readBody(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (isByteSource(body)) {
    return Buffer.from(await body.transformToByteArray());
  }
  if (body !== null && typeof body === 'object') {
    const asyncBody = body as AsyncIterable<Uint8Array>;
    if (typeof asyncBody[Symbol.asyncIterator] === 'function') {
      const chunks: Buffer[] = [];
      for await (const chunk of asyncBody) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    }
  }
  throw new Error('S3 GetObject returned an unreadable body');
}

/**
 * Private S3-compatible object storage. Objects are never made public and no
 * presigned URLs are created.
 */
export function createS3StorageProvider(
  options: S3StorageOptions,
): StorageProvider {
  const bucket = options.bucket.trim();
  if (bucket === '') {
    throw new Error('S3_BUCKET is required when STORAGE_PROVIDER=s3');
  }
  const client = options.client ?? createClient(options);
  const autoCreateBucket = options.autoCreateBucket === true;

  return {
    async ensureBucket(): Promise<void> {
      if (!autoCreateBucket) {
        return;
      }
      try {
        await client.send(new HeadBucketCommand({Bucket: bucket}));
      } catch (error) {
        if (!isNotFound(error)) {
          throw error;
        }
        await client.send(new CreateBucketCommand({Bucket: bucket}));
      }
    },

    async put(key: string, body: Buffer, contentType: string): Promise<void> {
      await client.send(
        new PutObjectCommand({
          Body: body,
          Bucket: bucket,
          ContentType: contentType,
          Key: key,
        }),
      );
    },

    async get(key: string): Promise<Buffer> {
      const response = (await client.send(
        new GetObjectCommand({Bucket: bucket, Key: key}),
      )) as {Body?: unknown};
      return readBody(response.Body);
    },

    async delete(key: string): Promise<void> {
      try {
        await client.send(new DeleteObjectCommand({Bucket: bucket, Key: key}));
      } catch (error) {
        // Deleting an already-missing object is idempotent for our callers.
        if (isNotFound(error)) {
          return;
        }
        throw error;
      }
    },
  };
}
