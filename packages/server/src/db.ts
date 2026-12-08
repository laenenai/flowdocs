import type {PoolClient} from 'pg';

import {
  clearDocumentKeyCache,
  createDocumentKey,
  ENCRYPTION_SCHEME,
  encryptWithKey,
  encryptionContext,
} from './crypto.js';
import {pool} from './db-pool.js';
import type {Actor} from './auth-types.js';
import {TREE_CONTENT_KEY_PREFIX} from './bucket-listing.js';
import {storeDocumentRevision} from './document-persistence.js';
import {readStoredState} from './document-store.js';
import {publishDocumentLifecycleEvent} from './document-events.js';
import {getInstanceState} from './instance.js';
import {lifecycleNotifyFailures} from './metrics.js';
import {FLOWDOC_STAGING_KEY_PREFIX} from './flowdoc/types.js';
import {assertDocumentTemplateManifest} from './templates/types.js';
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

function treeContentKeyFilter(column: string): string {
  return `left(${column}, ${TREE_CONTENT_KEY_PREFIX.length}) <> '${TREE_CONTENT_KEY_PREFIX}'`;
}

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

function isUniqueViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23505';
}

function isBucketKeyConflict(error: unknown): boolean {
  return (
    isUniqueViolation(error) &&
    (error as {constraint?: string}).constraint === 'documents_bucket_key_idx'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function listDocuments(): Promise<DocumentSummary[]> {
  const result = await pool.query<DocumentRow>(
    `SELECT id, bucket, key, title, created_at, updated_at
       FROM documents
      WHERE ${stagingKeyFilter('key')} AND ${treeContentKeyFilter('key')}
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
  options: {
    client?: PoolClient;
    createdBy?: string;
    createdByName?: string;
  } = {},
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

  const ownsClient = options.client === undefined;
  const client = options.client ?? (await pool.connect());
  try {
    if (ownsClient) await client.query('BEGIN');
    const params: unknown[] = [
      id, bucket, key, title, blob.ciphertext, ENCRYPTION_SCHEME,
      blob.nonce, blob.tag,
    ];
    const owned = options.createdBy !== undefined;
    if (owned) params.push(options.createdBy!, options.createdByName ?? null);
    const result = await client.query<DocumentRow>(
      owned
        ? `INSERT INTO documents
             (id, bucket, key, title, state, encryption, state_nonce, state_tag,
              created_by, created_by_name)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id, bucket, key, title, created_at, updated_at`
        : `INSERT INTO documents
             (id, bucket, key, title, state, encryption, state_nonce, state_tag)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id, bucket, key, title, created_at, updated_at`,
      params,
    );
    await client.query(
      `INSERT INTO document_keys
         (document_id, wrapped_dek, key_version, provider)
       VALUES ($1, $2, $3, $4)`,
      [id, wrapped.wrapped, wrapped.keyVersion, wrapped.provider],
    );
    if (ownsClient) await client.query('COMMIT');
    clearDocumentKeyCache(id);
    return toSummary(result.rows[0]);
  } catch (error) {
    if (ownsClient) await client.query('ROLLBACK');
    clearDocumentKeyCache(id);
    if (isBucketKeyConflict(error)) {
      throw new KeyAlreadyExistsError();
    }
    throw error;
  } finally {
    if (ownsClient) client.release();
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
  /** Joins the caller's transaction; the caller commits, rolls back, and releases it. */
  client?: PoolClient;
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
  const manifest = assertDocumentTemplateManifest(template.manifest);
  const schemaVersion = manifest.schema;
  if (schemaVersion === 2) {
    const workflow = manifest.workflow;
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
  client: suppliedClient,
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

  const ownsClient = suppliedClient === undefined;
  const client = suppliedClient ?? (await pool.connect());
  try {
    if (ownsClient) await client.query('BEGIN');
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
    if (ownsClient) await client.query('COMMIT');
    clearDocumentKeyCache(id);
    return toSummary(result.rows[0]!);
  } catch (error) {
    if (ownsClient) await client.query('ROLLBACK');
    clearDocumentKeyCache(id);
    if (isBucketKeyConflict(error)) {
      throw new KeyAlreadyExistsError();
    }
    throw error;
  } finally {
    if (ownsClient) client.release();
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

/**
 * Delete a document in one transaction under the same per-document
 * advisory lock the revision store takes, so an in-flight store either
 * commits before this delete or finds no row and no-ops. The wrapped DEK
 * (and the versions) go with the row via cascade. Only after COMMIT is the
 * `document_lifecycle` event published — a subscriber must never be told
 * about a delete that rolled back — and the local DEK cache is cleared
 * with it; other instances learn through their LISTEN connection.
 *
 * The optional client is the connection the transaction runs on (tests and
 * future callers); it is used, never released, and must not already be
 * inside a caller-owned transaction because this function issues its own
 * BEGIN/COMMIT. The one-argument form keeps its existing behaviour for the
 * API delete route and the FlowDoc import rollback, which own neither a
 * transaction nor a client when they call it.
 */
export async function deleteDocumentRecord(
  id: string,
  client?: PoolClient,
): Promise<boolean> {
  const ownsClient = client === undefined;
  const active = client ?? (await pool.connect());
  try {
    await active.query('BEGIN');
    await active.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`document:${id}`],
    );
    const result = await active.query(
      'DELETE FROM documents WHERE id = $1',
      [id],
    );
    const deleted = result.rowCount === 1;
    if (!deleted) {
      // Nothing changed: release the transaction (and its lock) quietly.
      await active.query('ROLLBACK');
      return false;
    }
    await active.query('COMMIT');
    // The delete is durable. Drop the local DEK first, then tell every
    // instance to do the same and evict the room. The publish is
    // best-effort — it must not fail a delete that committed — but a
    // failure is NOT silent: it counts against the notify-failure metric
    // (an alert signal) and logs at error level, because the rooms that
    // missed the notification serve a deleted document until the
    // reconciliation sweep evicts them.
    clearDocumentKeyCache(id);
    await publishDocumentLifecycleEvent(active, {
      documentId: id,
      kind: 'deleted',
    }).catch((error: unknown) => {
      lifecycleNotifyFailures.inc();
      console.error(
        `Could not publish the document lifecycle event for ${id} — ` +
          `other instances' live rooms will be evicted by the reconciliation sweep:`,
        errorMessage(error),
      );
    });
    return true;
  } catch (error) {
    await active.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    if (ownsClient) {
      active.release();
    }
  }
}

export async function getDocumentState(
  id: string,
  client?: PoolClient,
): Promise<Buffer | null> {
  const state = await readStoredState(id, client ?? pool);
  // readStoredState's declared type is the wider Uint8Array, but every
  // value it returns is a pg Buffer (bytea columns and decryptWithKey both
  // produce one), so the existing Buffer signature stays truthful.
  return state === null ? null : (state as Buffer);
}

export async function updateDocumentState(
  id: string,
  state: Uint8Array,
): Promise<void> {
  // One lock-protected transaction: compare against the stored state,
  // skip a stale debounced store, merge a concurrent remote edit, and bump
  // the state revision. The result is ignored — the debounce contract only
  // needs the write to happen, and a deleted row stays a no-op.
  await storeDocumentRevision({
    documentId: id,
    state,
    instanceId: getInstanceState().id,
  });
}
