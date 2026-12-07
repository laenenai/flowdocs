import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';

import {pool} from './db-pool.js';
import {createDekCache} from './crypto-cache.js';
import {createLocalKeyProvider, decodeDevKey} from './crypto-local.js';
import {createOpenBaoKeyProvider} from './crypto-openbao.js';
import type {
  ContentKind,
  EncryptedBlob,
  EncryptedPayload,
  EncryptionProviderName,
  KeyProvider,
  WrappedKey,
} from './crypto-types.js';
import {env} from './env.js';

export type {
  ContentKind,
  EncryptedBlob,
  EncryptedPayload,
  EncryptionProviderName,
  KeyProvider,
  WrappedKey,
} from './crypto-types.js';

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Versioned scheme marker stored in documents.encryption / versions.encryption. */
export const ENCRYPTION_SCHEME = 'aes-256-gcm-v1';
export const STATE_SCHEMA_VERSION = 1;

const KEY_CACHE_TTL_MS = 60_000;
const KEY_CACHE_MAX_ENTRIES = 100;

const keyCache = createDekCache({
  maxEntries: KEY_CACHE_MAX_ENTRIES,
  ttlMs: KEY_CACHE_TTL_MS,
});
const providers = new Map<EncryptionProviderName, KeyProvider>();

function wrapContextOf(documentId: string): string {
  return `lexical-document-dek:v1:${documentId}`;
}

/**
 * AAD binds a ciphertext to one document, one content kind, and one schema
 * version. NUL separators keep the fields unambiguous.
 */
export function encryptionContext(
  documentId: string,
  kind: ContentKind,
  schemaVersion = STATE_SCHEMA_VERSION,
): Buffer {
  return Buffer.from(
    `${documentId}\u0000${kind}\u0000${schemaVersion}`,
    'utf8',
  );
}

export function isSupportedEncryptionScheme(value: string | null): boolean {
  return value === ENCRYPTION_SCHEME;
}

export type StoredStateMode = 'legacy' | 'encrypted';

/**
 * Central read policy for stored document/history state. In strict mode a
 * legacy plaintext row is an error with an operator action, never readable
 * plaintext. The migration script queries legacy rows directly and does not
 * use this policy.
 */
export function assertStoredStatePolicy(
  encryption: string | null,
  allowLegacy: boolean,
  label: string,
): StoredStateMode {
  if (encryption === null) {
    if (!allowLegacy) {
      throw new Error(
        `${label} is stored as plaintext (encryption IS NULL); run npm run migrate:encryption to backfill encryption`,
      );
    }
    return 'legacy';
  }
  if (!isSupportedEncryptionScheme(encryption)) {
    throw new Error(`Unsupported ${label} encryption scheme: ${encryption}`);
  }
  return 'encrypted';
}

function createProvider(name: EncryptionProviderName): KeyProvider {
  if (name === 'local') {
    return createLocalKeyProvider({
      masterKey: decodeDevKey(env.ENCRYPTION_DEV_KEY),
      nodeEnv: env.NODE_ENV,
    });
  }
  return createOpenBaoKeyProvider({
    address: env.OPENBAO_ADDR,
    allowInsecure: env.OPENBAO_ALLOW_HTTP,
    caFile: env.OPENBAO_CA_FILE,
    keyName: env.OPENBAO_DOCUMENT_KEY,
    nodeEnv: env.NODE_ENV,
    timeoutMs: env.OPENBAO_TIMEOUT_MS,
    token: env.OPENBAO_TOKEN,
    tokenFile: env.OPENBAO_TOKEN_FILE,
    transitMount: env.OPENBAO_TRANSIT_MOUNT,
  });
}

function getProviderForName(name: string): KeyProvider {
  if (name !== 'local' && name !== 'openbao') {
    throw new Error(`Unsupported encryption provider: ${name}`);
  }
  let provider = providers.get(name);
  if (provider === undefined) {
    provider = createProvider(name);
    providers.set(name, provider);
  }
  return provider;
}

/** The provider selected by ENCRYPTION_PROVIDER for new writes. */
export function getKeyProvider(): KeyProvider {
  return getProviderForName(env.ENCRYPTION_PROVIDER);
}

/**
 * Unwrap a DEK with the provider recorded alongside it. Asset DEKs use this
 * path so they never enter the document-key cache.
 */
export async function unwrapKeyWithProvider(
  wrapped: WrappedKey,
  context: string,
): Promise<Buffer> {
  const dek = await getProviderForName(wrapped.provider).unwrapKey(
    wrapped.wrapped,
    wrapped.keyVersion,
    context,
  );
  if (dek.length !== DEK_BYTES) {
    throw new Error('Unwrapped DEK has an invalid length');
  }
  return dek;
}

/**
 * Fail closed at startup if the configured provider cannot be constructed.
 * OpenBao token file contents are deliberately not read here.
 */
export function assertEncryptionConfigured(): void {
  getKeyProvider();
}

export function clearDocumentKeyCache(documentId?: string): void {
  keyCache.clear(documentId);
}

/**
 * The cached DEK's key version for a document, or null when no live cache
 * entry exists. The room-reconciliation sweep compares this against the
 * database's current `document_keys.key_version` to detect a rotation
 * whose lifecycle notification was lost.
 */
export function getCachedDocumentKeyVersion(
  documentId: string,
): number | null {
  return keyCache.cachedKeyVersion(documentId);
}

/** Generate a new DEK and wrap it with the configured provider. */
export async function createDocumentKey(
  documentId: string,
): Promise<{dek: Buffer; wrapped: WrappedKey}> {
  const dek = randomBytes(DEK_BYTES);
  const wrapped = await getKeyProvider().wrapKey(dek, wrapContextOf(documentId));
  return {dek, wrapped};
}

/**
 * Resolve the document's DEK. When `existing` metadata is supplied the key is
 * unwrapped from it; otherwise we load or atomically create the document_keys
 * row. Raw DEKs are cached only briefly and cleared on unwrap failures.
 */
export async function getDocumentKey(
  documentId: string,
  existing?: WrappedKey,
): Promise<{dek: Buffer; wrapped: WrappedKey}> {
  if (existing !== undefined) {
    // cache.get hands out a caller-owned copy; the cache retains its own
    // private buffer that may be zeroed later without affecting the caller.
    const cached = keyCache.get(documentId, existing);
    if (cached !== null) {
      return {dek: cached, wrapped: existing};
    }
    try {
      const dek = await getProviderForName(existing.provider).unwrapKey(
        existing.wrapped,
        existing.keyVersion,
        wrapContextOf(documentId),
      );
      if (dek.length !== DEK_BYTES) {
        throw new Error('Unwrapped DEK has an invalid length');
      }
      // The freshly unwrapped buffer belongs to the caller. The cache keeps a
      // separate private copy.
      keyCache.set(documentId, existing, dek);
      return {dek, wrapped: existing};
    } catch (error) {
      clearDocumentKeyCache(documentId);
      throw error;
    }
  }

  const stored = await pool.query<{
    wrapped_dek: string;
    key_version: number;
    provider: string;
  }>(
    `SELECT wrapped_dek, key_version, provider
       FROM document_keys
      WHERE document_id = $1`,
    [documentId],
  );
  if (stored.rows[0] !== undefined) {
    return getDocumentKey(documentId, {
      wrapped: stored.rows[0].wrapped_dek,
      keyVersion: stored.rows[0].key_version,
      provider: stored.rows[0].provider,
    });
  }

  const dek = randomBytes(DEK_BYTES);
  const wrapped = await getKeyProvider().wrapKey(dek, wrapContextOf(documentId));
  const inserted = await pool.query<{
    wrapped_dek: string;
    key_version: number;
    provider: string;
  }>(
    `INSERT INTO document_keys
       (document_id, wrapped_dek, key_version, provider)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (document_id) DO NOTHING
     RETURNING wrapped_dek, key_version, provider`,
    [documentId, wrapped.wrapped, wrapped.keyVersion, wrapped.provider],
  );

  if (inserted.rows[0] !== undefined) {
    // Return the caller-owned generated buffer; the cache owns a separate copy.
    keyCache.set(documentId, wrapped, dek);
    return {dek, wrapped};
  }

  // A concurrent writer created the key first. Always use the persisted key.
  const winner = await pool.query<{
    wrapped_dek: string;
    key_version: number;
    provider: string;
  }>(
    `SELECT wrapped_dek, key_version, provider
       FROM document_keys
      WHERE document_id = $1`,
    [documentId],
  );
  if (winner.rows[0] === undefined) {
    throw new Error(`Could not load encryption key for ${documentId}`);
  }
  return getDocumentKey(documentId, {
    wrapped: winner.rows[0].wrapped_dek,
    keyVersion: winner.rows[0].key_version,
    provider: winner.rows[0].provider,
  });
}

/** AES-256-GCM single-shot encryption with an already-resolved DEK. */
export function encryptWithKey(
  dek: Buffer,
  plaintext: Buffer,
  context: Buffer,
): EncryptedBlob {
  if (dek.length !== DEK_BYTES) {
    throw new Error('DEK must be exactly 32 bytes');
  }
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dek, nonce);
  cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext,
    nonce,
    tag: cipher.getAuthTag(),
  };
}

/** AES-256-GCM decryption that fails closed on any authentication error. */
export function decryptWithKey(
  dek: Buffer,
  blob: EncryptedBlob,
  context: Buffer,
): Buffer {
  if (dek.length !== DEK_BYTES) {
    throw new Error('DEK must be exactly 32 bytes');
  }
  if (blob.nonce.length !== NONCE_BYTES || blob.tag.length !== TAG_BYTES) {
    throw new Error('Invalid encrypted payload');
  }
  const decipher = createDecipheriv('aes-256-gcm', dek, blob.nonce);
  decipher.setAAD(context);
  decipher.setAuthTag(blob.tag);
  return Buffer.concat([decipher.update(blob.ciphertext), decipher.final()]);
}

/**
 * Encrypt arbitrary content with a fresh DEK. The provider wraps only the DEK;
 * the payload carries everything needed to unwrap and verify it.
 */
export async function encryptBuffer(
  plaintext: Buffer,
  context: Buffer,
  provider: KeyProvider = getKeyProvider(),
): Promise<EncryptedPayload> {
  const dek = randomBytes(DEK_BYTES);
  const wrapped = await provider.wrapKey(dek, context.toString('utf8'));
  const blob = encryptWithKey(dek, plaintext, context);
  return {
    ...blob,
    wrappedDek: wrapped.wrapped,
    keyVersion: wrapped.keyVersion,
    provider: wrapped.provider,
    algorithm: 'aes-256-gcm',
  };
}

/** Decrypt an envelope produced by encryptBuffer. */
export async function decryptBuffer(
  payload: EncryptedPayload,
  context: Buffer,
  provider?: KeyProvider,
): Promise<Buffer> {
  if (payload.algorithm !== 'aes-256-gcm') {
    throw new Error(`Unsupported encryption algorithm: ${payload.algorithm}`);
  }
  const keyProvider = provider ?? getProviderForName(payload.provider);
  const dek = await keyProvider.unwrapKey(
    payload.wrappedDek,
    payload.keyVersion,
    context.toString('utf8'),
  );
  return decryptWithKey(
    dek,
    {
      ciphertext: payload.ciphertext,
      nonce: payload.nonce,
      tag: payload.tag,
    },
    context,
  );
}
