import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto';

import type {KeyProvider, WrappedKey} from './crypto-types.js';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const WRAPPED_PREFIX = 'local:v1';

export type LocalKeyProviderOptions = {
  /** 32-byte AES-256 master key from ENCRYPTION_DEV_KEY. */
  masterKey: Buffer;
  /** Defaults to NODE_ENV. Local keys are never allowed in production. */
  nodeEnv?: string;
};

/**
 * Development-only key provider. The master key lives in the environment and
 * wraps per-document DEKs with AES-256-GCM. Production must use OpenBao.
 */
export function createLocalKeyProvider(
  options: LocalKeyProviderOptions,
): KeyProvider {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error(
      'ENCRYPTION_PROVIDER=local is not allowed when NODE_ENV=production',
    );
  }
  if (!Buffer.isBuffer(options.masterKey) || options.masterKey.length !== KEY_BYTES) {
    throw new Error('ENCRYPTION_DEV_KEY must decode to exactly 32 bytes');
  }

  const masterKey = Buffer.from(options.masterKey);

  return {
    async wrapKey(dek: Buffer, context: string): Promise<WrappedKey> {
      if (!Buffer.isBuffer(dek) || dek.length !== KEY_BYTES) {
        throw new Error('DEK must be exactly 32 bytes');
      }
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        wrapped: [
          WRAPPED_PREFIX,
          nonce.toString('base64'),
          tag.toString('base64'),
          ciphertext.toString('base64'),
        ].join(':'),
        keyVersion: 1,
        provider: 'local',
      };
    },

    async unwrapKey(
      wrapped: string,
      keyVersion: number,
      context: string,
    ): Promise<Buffer> {
      if (keyVersion !== 1) {
        throw new Error(`Unsupported local key version: ${keyVersion}`);
      }
      const parts = wrapped.split(':');
      if (parts.length !== 5 || `${parts[0]}:${parts[1]}` !== WRAPPED_PREFIX) {
        throw new Error('Invalid local wrapped key');
      }
      const nonce = Buffer.from(parts[2] ?? '', 'base64');
      const tag = Buffer.from(parts[3] ?? '', 'base64');
      const ciphertext = Buffer.from(parts[4] ?? '', 'base64');
      if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
        throw new Error('Invalid local wrapped key');
      }

      const decipher = createDecipheriv('aes-256-gcm', masterKey, nonce);
      decipher.setAAD(Buffer.from(context, 'utf8'));
      decipher.setAuthTag(tag);
      const dek = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final(),
      ]);
      if (dek.length !== KEY_BYTES) {
        throw new Error('Invalid local wrapped key');
      }
      return dek;
    },
  };
}

/** Decode and validate the base64 development master key. */
export function decodeDevKey(value: string): Buffer {
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) ||
    trimmed.length % 4 !== 0
  ) {
    throw new Error(
      'ENCRYPTION_DEV_KEY must be a base64-encoded 32-byte key',
    );
  }
  const key = Buffer.from(trimmed, 'base64');
  if (key.length !== KEY_BYTES) {
    throw new Error(
      'ENCRYPTION_DEV_KEY must be a base64-encoded 32-byte key',
    );
  }
  return key;
}
