import {
  assertStoredStatePolicy,
  clearDocumentKeyCache,
  createDocumentKey,
  decryptWithKey,
  ENCRYPTION_SCHEME,
  encryptWithKey,
  encryptionContext,
  getDocumentKey,
} from './crypto.js';
import type {WrappedKey} from './crypto.js';
import {pool} from './db-pool.js';
import {env} from './env.js';
import type {Actor} from './auth-types.js';
import {
  addressOf,
  type DocumentLocation,
  type DocumentRow,
  type DocumentSummary,
  HttpError,
  KeyAlreadyExistsError,
} from './types.js';

export {pool};

type StoredStateRow = {
  state: Buffer | null;
  encryption: string | null;
  state_nonce: Buffer | null;
  state_tag: Buffer | null;
  wrapped_dek: string | null;
  key_version: number | null;
  provider: string | null;
};

export function toSummary(
  row: Pick<
    DocumentRow,
    'id' | 'bucket' | 'key' | 'title' | 'created_at' | 'updated_at'
  >,
): DocumentSummary {
  return {
    id: row.id,
    bucket: row.bucket,
    key: row.key,
    address: addressOf(row.bucket, row.key),
    title: row.title,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function isForeignKeyViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23503';
}

function isUniqueViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23505';
}

function isBucketKeyConflict(error: unknown): boolean {
  return (
    isUniqueViolation(error) &&
    (error as {constraint?: string}).constraint === 'documents_bucket_key_idx'
  );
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

export async function initSchema(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS buckets (
      name         text PRIMARY KEY,
      display_name text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      created_by   text
    )
  `);
  await pool.query(`
    INSERT INTO buckets (name) VALUES ('default')
    ON CONFLICT (name) DO NOTHING
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id          text PRIMARY KEY,
      title       text NOT NULL,
      state       bytea,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS documents_updated_at_idx
      ON documents (updated_at DESC)
  `);
  // S3-style address. Existing installations keep their UUID as the initial
  // key, so every old link continues to resolve under the default bucket.
  await pool.query(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS bucket text NOT NULL DEFAULT 'default',
      ADD COLUMN IF NOT EXISTS key    text
  `);
  await pool.query(`UPDATE documents SET key = id WHERE key IS NULL`);
  await pool.query(`ALTER TABLE documents ALTER COLUMN key SET NOT NULL`);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS documents_bucket_key_idx
      ON documents (bucket, key)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS documents_bucket_key_pattern_idx
      ON documents (bucket, key text_pattern_ops)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS documents_bucket_updated_idx
      ON documents (bucket, updated_at DESC)
  `);
  // ADD CONSTRAINT IF NOT EXISTS is not portable across supported Postgres
  // versions, so guard the foreign key with an idempotent DO block.
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'documents_bucket_fkey'
      ) THEN
        ALTER TABLE documents
          ADD CONSTRAINT documents_bucket_fkey
          FOREIGN KEY (bucket) REFERENCES buckets(name);
      END IF;
    END $$
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_moves (
      document_id  text NOT NULL,
      from_bucket  text NOT NULL,
      from_key     text NOT NULL,
      to_bucket    text NOT NULL,
      to_key       text NOT NULL,
      actor_id     text NOT NULL,
      actor_name   text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS document_moves_document_idx
      ON document_moves (document_id, created_at DESC)
  `);
  // Envelope-encryption metadata. Existing rows keep encryption = NULL and
  // remain readable until the migration script encrypts them.
  await pool.query(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS encryption  text,
      ADD COLUMN IF NOT EXISTS state_nonce bytea,
      ADD COLUMN IF NOT EXISTS state_tag   bytea
  `);
  // One wrapped DEK per document. History rows share the document key instead
  // of duplicating key material on every version.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_keys (
      document_id  text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      wrapped_dek  text NOT NULL,
      key_version  integer NOT NULL,
      provider     text NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    )
  `);
  // Encrypted image assets. The object store holds ciphertext only; the
  // wrapped DEK lives here and is nulled to crypto-shred on delete.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_assets (
      id           text PRIMARY KEY,
      document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      storage_key  text NOT NULL,
      mime_type    text NOT NULL,
      byte_size    bigint NOT NULL,
      sha256       text NOT NULL,
      width        integer NOT NULL,
      height       integer NOT NULL,
      encryption   text NOT NULL DEFAULT 'app-aes-gcm-v1',
      wrapped_dek  text,
      key_version  integer NOT NULL,
      provider     text NOT NULL,
      nonce        bytea NOT NULL,
      tag          bytea NOT NULL,
      created_by   text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      deleted_at   timestamptz
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS document_assets_document_idx
      ON document_assets (document_id, created_at ASC)
  `);
  // Encrypted responsive renditions. The full rendition stays on
  // document_assets; thumb/medium get their own DEK and ciphertext object.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_asset_variants (
      asset_id     text NOT NULL REFERENCES document_assets(id) ON DELETE CASCADE,
      variant      text NOT NULL,
      storage_key  text NOT NULL,
      mime_type    text NOT NULL,
      byte_size    bigint NOT NULL,
      sha256       text NOT NULL,
      width        integer NOT NULL,
      height       integer NOT NULL,
      encryption   text NOT NULL,
      wrapped_dek  text NOT NULL,
      key_version  integer NOT NULL,
      provider     text NOT NULL,
      nonce        bytea NOT NULL,
      tag          bytea NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (asset_id, variant)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS comment_threads (
      id           text PRIMARY KEY,
      document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      quote        text NOT NULL,
      body         text NOT NULL,
      author_id    text NOT NULL,
      author_name  text NOT NULL,
      author_color text,
      anchor_kind  text NOT NULL DEFAULT 'text',
      asset_id     text,
      asset_x      double precision,
      asset_y      double precision,
      resolved     boolean NOT NULL DEFAULT false,
      created_at   timestamptz NOT NULL DEFAULT now(),
      updated_at   timestamptz NOT NULL DEFAULT now()
    )
  `);
  // Existing installations predate image anchors; default them to text.
  await pool.query(`
    ALTER TABLE comment_threads
      ADD COLUMN IF NOT EXISTS anchor_kind text NOT NULL DEFAULT 'text',
      ADD COLUMN IF NOT EXISTS asset_id    text,
      ADD COLUMN IF NOT EXISTS asset_x     double precision,
      ADD COLUMN IF NOT EXISTS asset_y     double precision
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS comment_threads_document_idx
      ON comment_threads (document_id, created_at ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS comment_replies (
      id           text PRIMARY KEY,
      thread_id    text NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
      body         text NOT NULL,
      author_id    text NOT NULL,
      author_name  text NOT NULL,
      author_color text,
      created_at   timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS comment_replies_thread_idx
      ON comment_replies (thread_id, created_at ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_versions (
      id           bigserial PRIMARY KEY,
      document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      actor_id     text NOT NULL,
      actor_name   text NOT NULL,
      actor_color  text,
      actors       jsonb NOT NULL DEFAULT '[]'::jsonb,
      summary      text NOT NULL,
      state        bytea NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    ALTER TABLE document_versions
      ADD COLUMN IF NOT EXISTS encryption  text,
      ADD COLUMN IF NOT EXISTS state_nonce bytea,
      ADD COLUMN IF NOT EXISTS state_tag   bytea
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS document_versions_document_idx
      ON document_versions (document_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS document_translations (
      document_id      text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      language         text NOT NULL,
      source_hash      text NOT NULL,
      source_language  text NOT NULL DEFAULT 'en',
      segments         jsonb NOT NULL,
      provider         text NOT NULL,
      updated_at       timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (document_id, language)
    )
  `);
  // Existing installations predate source_language; keep the migration
  // idempotent because initSchema runs on every boot.
  await pool.query(`
    ALTER TABLE document_translations
      ADD COLUMN IF NOT EXISTS source_language text NOT NULL DEFAULT 'en'
  `);
}

export async function listDocuments(): Promise<DocumentSummary[]> {
  const result = await pool.query<DocumentRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      ORDER BY updated_at DESC`,
  );
  return result.rows.map(toSummary);
}

export async function getDocument(id: string): Promise<DocumentSummary | null> {
  const result = await pool.query<DocumentRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE id = $1`,
    [id],
  );
  return result.rows[0] ? toSummary(result.rows[0]) : null;
}

export async function getDocumentLocation(
  id: string,
): Promise<DocumentLocation | null> {
  const result = await pool.query<DocumentLocation>(
    `SELECT id, bucket, key FROM documents WHERE id = $1`,
    [id],
  );
  return result.rows[0] ?? null;
}

export async function documentExists(id: string): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM documents WHERE id = $1', [id]);
  return result.rowCount === 1;
}

export async function createDocumentRecord(
  id: string,
  bucket: string,
  key: string,
  title: string,
  state: Uint8Array,
): Promise<DocumentSummary> {
  // A recreated document must never reuse a DEK cached for the previous
  // document with the same id. Clear defensively before and after creation.
  clearDocumentKeyCache(id);
  // Encrypt before touching the database. If wrapping or encryption fails no
  // plaintext row is ever written.
  const {dek, wrapped} = await createDocumentKey(id);
  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(id, 'state'),
  );

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<DocumentRow>(
      `INSERT INTO documents
         (id, bucket, key, title, state, encryption, state_nonce, state_tag)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, bucket, key, title, created_at, updated_at`,
      [
        id,
        bucket,
        key,
        title,
        blob.ciphertext,
        ENCRYPTION_SCHEME,
        blob.nonce,
        blob.tag,
      ],
    );
    await client.query(
      `INSERT INTO document_keys
         (document_id, wrapped_dek, key_version, provider)
       VALUES ($1, $2, $3, $4)`,
      [id, wrapped.wrapped, wrapped.keyVersion, wrapped.provider],
    );
    await client.query('COMMIT');
    clearDocumentKeyCache(id);
    return toSummary(result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    clearDocumentKeyCache(id);
    if (isBucketKeyConflict(error)) {
      throw new KeyAlreadyExistsError();
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function renameDocument(
  id: string,
  title: string,
): Promise<DocumentSummary | null> {
  const result = await pool.query<DocumentRow>(
    `UPDATE documents
        SET title = $2, updated_at = now()
      WHERE id = $1
      RETURNING id, bucket, key, title, created_at, updated_at`,
    [id, title],
  );
  return result.rows[0] ? toSummary(result.rows[0]) : null;
}

export async function moveDocumentRecord(
  id: string,
  from: DocumentLocation,
  to: {bucket: string; key: string},
  actor: Actor,
): Promise<DocumentSummary> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<DocumentRow>(
      `UPDATE documents
          SET bucket = $4, key = $5, updated_at = now()
        WHERE id = $1 AND bucket = $2 AND key = $3
        RETURNING id, bucket, key, title, created_at, updated_at`,
      [id, from.bucket, from.key, to.bucket, to.key],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new HttpError(409, 'Document moved concurrently', 'MoveConflict');
    }
    await client.query(
      `INSERT INTO document_moves
         (document_id, from_bucket, from_key, to_bucket, to_key,
          actor_id, actor_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        from.bucket,
        from.key,
        to.bucket,
        to.key,
        actor.id,
        actor.name,
      ],
    );
    await client.query('COMMIT');
    return toSummary(row);
  } catch (error) {
    await client.query('ROLLBACK');
    if (isBucketKeyConflict(error)) {
      throw new KeyAlreadyExistsError();
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function deleteDocumentRecord(id: string): Promise<boolean> {
  const result = await pool.query('DELETE FROM documents WHERE id = $1', [id]);
  const deleted = result.rowCount === 1;
  if (deleted) {
    // A later recreated document with the same id must not reuse the old DEK.
    clearDocumentKeyCache(id);
  }
  return deleted;
}

export async function getDocumentState(id: string): Promise<Buffer | null> {
  const result = await pool.query<StoredStateRow>(
    `SELECT d.state, d.encryption, d.state_nonce, d.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM documents d
       LEFT JOIN document_keys k ON k.document_id = d.id
      WHERE d.id = $1`,
    [id],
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
    `Document ${id} state`,
  );
  if (mode === 'legacy') {
    return row.state;
  }
  if (row.state_nonce === null || row.state_tag === null) {
    throw new Error('Encrypted document is missing its nonce or tag');
  }

  try {
    const {dek} = await getDocumentKey(id, wrappedKeyOf(row));
    return decryptWithKey(
      dek,
      {
        ciphertext: row.state,
        nonce: row.state_nonce,
        tag: row.state_tag,
      },
      encryptionContext(id, 'state'),
    );
  } catch (error) {
    // Never reuse a DEK after an authentication failure.
    clearDocumentKeyCache(id);
    throw error;
  }
}

export async function updateDocumentState(
  id: string,
  state: Uint8Array,
): Promise<void> {
  let dek: Buffer;
  try {
    ({dek} = await getDocumentKey(id));
  } catch (error) {
    // A document can be deleted between the debounced store and this call.
    // That is still a no-op, not a plaintext fallback.
    if (isForeignKeyViolation(error)) {
      return;
    }
    throw error;
  }

  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(id, 'state'),
  );

  // Deliberately UPDATE, never INSERT. A late debounced store must not
  // resurrect a document deleted through the API.
  await pool.query(
    `UPDATE documents
        SET state = $2,
            encryption = $3,
            state_nonce = $4,
            state_tag = $5,
            updated_at = now()
      WHERE id = $1`,
    [id, blob.ciphertext, ENCRYPTION_SCHEME, blob.nonce, blob.tag],
  );
}
