import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {describe, expect, it} from 'vitest';

import {createS3StorageProvider} from './storage-s3.js';

type FakeCommand = {input?: Record<string, unknown>};

function fakeClient(
  handler: (command: FakeCommand) => unknown = () => ({}),
): {
  calls: FakeCommand[];
  send: (command: FakeCommand) => Promise<unknown>;
} {
  const calls: FakeCommand[] = [];
  return {
    calls,
    async send(command: FakeCommand) {
      calls.push(command);
      return handler(command);
    },
  };
}

function notFoundError(code = 'NotFound'): Error {
  return Object.assign(new Error('missing'), {
    Code: code,
    $metadata: {httpStatusCode: 404},
  });
}

describe('S3 storage provider', () => {
  it('puts ciphertext with the configured bucket, key, body, and type', async () => {
    const client = fakeClient();
    const storage = createS3StorageProvider({
      bucket: 'lexical-assets',
      client,
    });
    const body = Buffer.from('ciphertext');

    await storage.put('documents/d/assets/a', body, 'application/octet-stream');

    expect(client.calls[0]).toBeInstanceOf(PutObjectCommand);
    expect(client.calls[0]?.input).toMatchObject({
      Body: body,
      Bucket: 'lexical-assets',
      ContentType: 'application/octet-stream',
      Key: 'documents/d/assets/a',
    });
  });

  it('gets a buffer body and returns it unchanged', async () => {
    const body = Buffer.from('plain ciphertext');
    const client = fakeClient((command) => {
      if (command instanceof GetObjectCommand) {
        return {Body: body};
      }
      return {};
    });
    const storage = createS3StorageProvider({
      bucket: 'lexical-assets',
      client,
    });

    await expect(storage.get('documents/d/assets/a')).resolves.toEqual(body);
    expect(client.calls[0]).toBeInstanceOf(GetObjectCommand);
    expect(client.calls[0]?.input).toMatchObject({
      Bucket: 'lexical-assets',
      Key: 'documents/d/assets/a',
    });
  });

  it('reads body transformToByteArray responses', async () => {
    const client = fakeClient((command) => {
      if (command instanceof GetObjectCommand) {
        return {
          Body: {
            transformToByteArray: async () =>
              new Uint8Array(Buffer.from('streamed')),
          },
        };
      }
      return {};
    });
    const storage = createS3StorageProvider({bucket: 'b', client});
    await expect(storage.get('k')).resolves.toEqual(Buffer.from('streamed'));
  });

  it('deletes the expected object', async () => {
    const client = fakeClient();
    const storage = createS3StorageProvider({bucket: 'bucket', client});

    await storage.delete('documents/d/assets/a');

    expect(client.calls[0]).toBeInstanceOf(DeleteObjectCommand);
    expect(client.calls[0]?.input).toMatchObject({
      Bucket: 'bucket',
      Key: 'documents/d/assets/a',
    });
  });

  it('tolerates NoSuchKey and missing objects on delete', async () => {
    const noSuchKey = createS3StorageProvider({
      bucket: 'bucket',
      client: fakeClient(() => {
        throw notFoundError('NoSuchKey');
      }),
    });
    await expect(noSuchKey.delete('k')).resolves.toBeUndefined();

    const notFound = createS3StorageProvider({
      bucket: 'bucket',
      client: fakeClient(() => {
        throw notFoundError('NotFound');
      }),
    });
    await expect(notFound.delete('k')).resolves.toBeUndefined();
  });

  it('does not touch the bucket unless auto-create is enabled', async () => {
    const client = fakeClient();
    const storage = createS3StorageProvider({
      autoCreateBucket: false,
      bucket: 'bucket',
      client,
    });

    await storage.ensureBucket?.();
    expect(client.calls).toHaveLength(0);
  });

  it('creates the bucket only when HeadBucket reports it missing', async () => {
    const client = fakeClient((command) => {
      if (command instanceof HeadBucketCommand) {
        throw notFoundError();
      }
      return {};
    });
    const storage = createS3StorageProvider({
      autoCreateBucket: true,
      bucket: 'lexical-assets',
      client,
    });

    await storage.ensureBucket?.();

    expect(client.calls[0]).toBeInstanceOf(HeadBucketCommand);
    expect(client.calls[1]).toBeInstanceOf(CreateBucketCommand);
    expect(client.calls[1]?.input).toMatchObject({Bucket: 'lexical-assets'});
  });

  it('does not create an existing bucket', async () => {
    const client = fakeClient();
    const storage = createS3StorageProvider({
      autoCreateBucket: true,
      bucket: 'lexical-assets',
      client,
    });

    await storage.ensureBucket?.();

    expect(client.calls.map((call) => call.constructor)).toEqual([
      HeadBucketCommand,
    ]);
  });

  it('rejects an empty bucket name', () => {
    expect(() =>
      createS3StorageProvider({bucket: '   ', client: fakeClient()}),
    ).toThrow(/S3_BUCKET/);
  });
});
