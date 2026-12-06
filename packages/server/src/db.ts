import type {PoolClient} from 'pg';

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
import {FLOWDOC_STAGING_KEY_PREFIX} from './flowdoc/types.js';
import type {
  TemplateBlockInstance,
  TemplateRecord,
  TemplateSectionInstance,
} from './templates/types.js';
import {
  addressOf,
  type DocumentLocation,
  type DocumentRow,
  type DocumentSummary,
  HttpError,
  KeyAlreadyExistsError,
} from './types.js';

export {pool};

/**
 * FlowDoc imports stage their document row under the reserved
 * `__flowdoc_staging__/` key namespace. Every read surface hides exactly
 * that prefix until the activation transaction publishes the final
 * location; the write and cleanup paths the import itself uses stay
 * unfiltered. The predicate is an exact prefix comparison — deliberately
 * not LIKE, whose `_` wildcard would also hide legitimate lookalike keys
 * such as `xxflowdocAstagingyy/doc`. The prefix is a module constant
 * (never caller input), so embedding it is not an injection surface.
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

export async function listDocuments(): Promise<DocumentSummary[]> {
  const result = await pool.query<DocumentRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE ${stagingKeyFilter('key')}
      ORDER BY updated_at DESC`,
  );
  return result.rows.map(toSummary);
}

export async function getDocument(
  id: string,
  client?: PoolClient,
): Promise<DocumentSummary | null> {
  const result = await (client ?? pool).query<DocumentRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE id = $1 AND ${stagingKeyFilter('key')}`,
    [id],
  );
  return result.rows[0] ? toSummary(result.rows[0]) : null;
}

export async function getDocumentLocation(
  id: string,
): Promise<DocumentLocation | null> {
  const result = await pool.query<DocumentLocation>(
    `SELECT id, bucket, key FROM documents
      WHERE id = $1 AND ${stagingKeyFilter('key')}`,
    [id],
  );
  return result.rows[0] ?? null;
}

export async function documentExists(id: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1 FROM documents WHERE id = $1 AND ${stagingKeyFilter('key')}`,
    [id],
  );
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

export type CreateDocumentFromTemplateInput = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  state: Uint8Array;
  template: TemplateRecord;
  sections: TemplateSectionInstance[];
  blocks: TemplateBlockInstance[];
  createdBy: string;
  createdByName: string;
};

/**
 * The schema, workflow, and digest versions a document pins at creation.
 * Schema 1 documents stay flat with digest version 1 and no workflow; schema 2
 * names the manifest's workflow. A schema-2 record without one is an invalid
 * template and fails closed before any row is written.
 */
function templateVersionStamp(template: TemplateRecord): {
  schemaVersion: 1 | 2;
  workflowId: string | null;
  workflowVersion: number | null;
  digestVersion: number;
} {
  const schemaVersion = template.manifest.schema;
  if (schemaVersion === 2) {
    const workflow = template.manifest.workflow;
    if (workflow === undefined) {
      throw new Error(
        `Schema-2 template ${template.templateId}@${template.version} has no workflow`,
      );
    }
    return {
      schemaVersion,
      workflowId: workflow.id,
      workflowVersion: workflow.version,
      digestVersion: 2,
    };
  }
  return {
    schemaVersion: 1,
    workflowId: null,
    workflowVersion: null,
    digestVersion: 1,
  };
}

/**
 * Insert a template-backed document, its section metadata, its block registry,
 * and its key in one transaction. The caller builds the state (and section and
 * block ids) with `buildTemplateState`, so the registry rows and the live Yjs
 * state agree. A failure at any point leaves neither a document, a section, nor
 * a block row.
 */
export async function createDocumentFromTemplate({
  id,
  bucket,
  key,
  title,
  state,
  template,
  sections,
  blocks,
  createdBy,
  createdByName,
}: CreateDocumentFromTemplateInput): Promise<DocumentSummary> {
  // Validate the pinned versions before touching the key cache or database.
  const stamp = templateVersionStamp(template);
  clearDocumentKeyCache(id);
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
         (id, bucket, key, title, state, encryption, state_nonce, state_tag,
          template_id, template_version, created_by, created_by_name,
          template_schema_version, workflow_id, workflow_version,
          digest_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               $13, $14, $15, $16)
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
        template.templateId,
        template.version,
        createdBy,
        createdByName,
        stamp.schemaVersion,
        stamp.workflowId,
        stamp.workflowVersion,
        stamp.digestVersion,
      ],
    );
    await client.query(
      `INSERT INTO document_keys
         (document_id, wrapped_dek, key_version, provider)
       VALUES ($1, $2, $3, $4)`,
      [id, wrapped.wrapped, wrapped.keyVersion, wrapped.provider],
    );
    for (const section of sections) {
      await client.query(
        `INSERT INTO document_sections
           (document_id, section_key, ordinal, label, instructions,
            lock_override_roles)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)`,
        [
          id,
          section.key,
          section.ordinal,
          JSON.stringify(section.label),
          section.instructions === null
            ? null
            : JSON.stringify(section.instructions),
          section.lockOverrideRoles === null
            ? null
            : JSON.stringify(section.lockOverrideRoles),
        ],
      );
    }
    for (const block of blocks) {
      await client.query(
        `INSERT INTO document_blocks
           (document_id, block_id, position_key, block_type, ordinal,
            required, label, instructions, section_key, readonly, locked)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11)`,
        [
          id,
          block.blockId,
          block.positionKey,
          block.blockType,
          block.ordinal,
          block.required,
          JSON.stringify(block.label),
          block.instructions === null
            ? null
            : JSON.stringify(block.instructions),
          block.sectionKey,
          block.readonly,
          // A readonly block starts locked; unlocked state is server-owned
          // and changes only through the audited lock route.
          block.readonly,
        ],
      );
    }
    await client.query('COMMIT');
    clearDocumentKeyCache(id);
    return toSummary(result.rows[0]!);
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

export async function getDocumentState(
  id: string,
  client?: PoolClient,
): Promise<Buffer | null> {
  const result = await (client ?? pool).query<StoredStateRow>(
    `SELECT d.state, d.encryption, d.state_nonce, d.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM documents d
       LEFT JOIN document_keys k ON k.document_id = d.id
      WHERE d.id = $1 AND ${stagingKeyFilter('d.key')}`,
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
