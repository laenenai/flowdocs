import type {PoolClient} from 'pg';

import {
  assertStoredStatePolicy,
  clearDocumentKeyCache,
  decryptWithKey,
  ENCRYPTION_SCHEME,
  encryptWithKey,
  encryptionContext,
  getDocumentKey,
} from './crypto.js';
import type {WrappedKey} from './crypto.js';
import {stateVectorOf} from './document-state.js';
import {env} from './env.js';
import {FLOWDOC_STAGING_KEY_PREFIX} from './flowdoc/types.js';

/**
 * Low-level encrypted persistence for a document's stored Yjs state.
 *
 * Split out of db.ts so the transactional revision store
 * (document-persistence.ts) can read and write state on a caller-supplied
 * transaction client without importing db.ts — which would create a module
 * cycle, because db.ts delegates its public state functions here.
 */

/**
 * FlowDoc imports stage their document row under the reserved
 * `__flowdoc_staging__/` key namespace. Every read surface hides exactly
 * that prefix; the write and cleanup paths the import itself uses stay
 * unfiltered. The predicate is an exact prefix comparison — deliberately
 * not LIKE, whose `_` wildcard would also hide legitimate lookalike keys.
 * The prefix is a module constant (never caller input), so embedding it is
 * not an injection surface. db.ts keeps its own copy for the surfaces that
 * stayed there.
 */
function stagingKeyFilter(column: string): string {
  return `left(${column}, ${FLOWDOC_STAGING_KEY_PREFIX.length}) <> '${FLOWDOC_STAGING_KEY_PREFIX}'`;
}

type StoredStateRow = {
  state: Buffer | null;
  encryption: string | null;
  state_nonce: Buffer | null;
  state_tag: Buffer | null;
  wrapped_dek: string | null;
  key_version: number | null;
  provider: string | null;
};

function isForeignKeyViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23503';
}

function wrappedKeyOf(row: StoredStateRow): WrappedKey {
  if (
    row.wrapped_dek === null ||
    row.key_version === null ||
    row.provider === null
  ) {
    throw new Error('Encrypted document is missing its wrapped key');
  }
  return {
    wrapped: row.wrapped_dek,
    keyVersion: row.key_version,
    provider: row.provider,
  };
}

/**
 * Reads and decrypts the stored state on the caller's client. Returns null
 * when the document (or its state) is absent; the staging-key filter keeps
 * the hidden import namespace invisible on this surface, exactly like the
 * db.ts read surfaces.
 */
export async function readStoredState(
  documentId: string,
  client: Pick<PoolClient, 'query'>,
): Promise<Uint8Array | null> {
  const result = await client.query<StoredStateRow>(
    `SELECT d.state, d.encryption, d.state_nonce, d.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM documents d
       LEFT JOIN document_keys k ON k.document_id = d.id
      WHERE d.id = $1 AND ${stagingKeyFilter('d.key')}`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined || row.state === null) {
    return null;
  }
  // Strict mode rejects pre-encryption rows; explicit non-production legacy
  // mode keeps them readable only during the migration window.
  const mode = assertStoredStatePolicy(
    row.encryption,
    env.ENCRYPTION_ALLOW_LEGACY_PLAINTEXT,
    `Document ${documentId} state`,
  );
  if (mode === 'legacy') {
    return row.state;
  }
  if (row.state_nonce === null || row.state_tag === null) {
    throw new Error('Encrypted document is missing its nonce or tag');
  }

  try {
    const {dek} = await getDocumentKey(documentId, wrappedKeyOf(row));
    return decryptWithKey(
      dek,
      {
        ciphertext: row.state,
        nonce: row.state_nonce,
        tag: row.state_tag,
      },
      encryptionContext(documentId, 'state'),
    );
  } catch (error) {
    // Never reuse a DEK after an authentication failure.
    clearDocumentKeyCache(documentId);
    throw error;
  }
}

/**
 * Resolves the document's DEK on the caller's transaction client.
 *
 * Key lookups normally go through the shared pool (crypto.ts owns it), but
 * a store that already holds a lock-protected transaction client must not
 * need a second pooled connection: with every connection consumed by
 * waiting stores, the pool could never satisfy the lookup and every store
 * would deadlock on the document locks it already holds. Reading the key
 * row through the caller's client keeps the lock path pool-free; the lazy
 * create fallback preserves the old behavior for a document row that has
 * no key yet, and a document deleted mid-store resolves to null.
 */
export async function resolveDocumentKey(
  documentId: string,
  client: Pick<PoolClient, 'query'>,
): Promise<Buffer | null> {
  const result = await client.query<{
    wrapped_dek: string;
    key_version: number;
    provider: string;
  }>(
    `SELECT wrapped_dek, key_version, provider
       FROM document_keys
      WHERE document_id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (row !== undefined) {
    const {dek} = await getDocumentKey(documentId, {
      wrapped: row.wrapped_dek,
      keyVersion: row.key_version,
      provider: row.provider,
    });
    return dek;
  }
  try {
    return (await getDocumentKey(documentId)).dek;
  } catch (error) {
    // A document can be deleted while a store is in flight. That is a
    // no-op, never a plaintext fallback.
    if (isForeignKeyViolation(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * Encrypts the state and updates the stored snapshot on the caller's
 * client: ciphertext and nonce/tag, the encoded state vector for cheap
 * comparisons, a monotonically incremented revision, and updated_at.
 *
 * `instanceId` is carried for the revision-store interface; the documents
 * row has no per-instance column — the writer instance is recorded on the
 * document_versions row the history append inserts.
 */
export async function writeStoredState(input: {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
  client: Pick<PoolClient, 'query'>;
}): Promise<void> {
  const {documentId, state, client} = input;

  const dek = await resolveDocumentKey(documentId, client);
  if (dek === null) {
    // The document was deleted; a late debounced store stays a no-op.
    return;
  }

  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(documentId, 'state'),
  );

  // Deliberately UPDATE, never INSERT. A late debounced store must not
  // resurrect a document deleted through the API.
  await client.query(
    `UPDATE documents
        SET state = $2,
            encryption = $3,
            state_nonce = $4,
            state_tag = $5,
            state_vector = $6,
            state_revision = state_revision + 1,
            updated_at = now()
      WHERE id = $1`,
    [
      documentId,
      blob.ciphertext,
      ENCRYPTION_SCHEME,
      blob.nonce,
      blob.tag,
      stateVectorOf(state),
    ],
  );
}
