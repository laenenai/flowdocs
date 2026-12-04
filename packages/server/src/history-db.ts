import type {Actor} from './auth.js';
import {
  assertStoredStatePolicy,
  clearDocumentKeyCache,
  decryptWithKey,
  ENCRYPTION_SCHEME,
  encryptWithKey,
  encryptionContext,
  getDocumentKey,
  type WrappedKey,
} from './crypto.js';
import {pool} from './db.js';
import {env} from './env.js';
import type {HistoryVersionSummary} from './history-types.js';

export type VersionRow = {
  id: string;
  document_id: string;
  actor_id: string;
  actor_name: string;
  actor_color: string | null;
  actors: Actor[] | null;
  summary: string;
  created_at: Date;
};

type VersionStateRow = VersionRow & {
  state: Buffer;
  encryption: string | null;
  state_nonce: Buffer | null;
  state_tag: Buffer | null;
  wrapped_dek: string | null;
  key_version: number | null;
  provider: string | null;
};

function actorOf(
  id: string,
  name: string,
  color: string | null,
): Actor {
  return color === null ? {id, name} : {id, name, color};
}

function toSummary(row: VersionRow): HistoryVersionSummary {
  return {
    id: Number(row.id),
    documentId: row.document_id,
    actor: actorOf(row.actor_id, row.actor_name, row.actor_color),
    actors:
      row.actors && row.actors.length > 0
        ? row.actors
        : [actorOf(row.actor_id, row.actor_name, row.actor_color)],
    summary: row.summary,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function isForeignKeyViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23503';
}

function wrappedKeyOf(row: VersionStateRow): WrappedKey {
  if (
    row.wrapped_dek === null ||
    row.key_version === null ||
    row.provider === null
  ) {
    throw new Error('Encrypted history row is missing its document key');
  }
  return {
    wrapped: row.wrapped_dek,
    keyVersion: row.key_version,
    provider: row.provider,
  };
}

async function decryptState(
  documentId: string,
  row: VersionStateRow,
): Promise<Buffer> {
  const mode = assertStoredStatePolicy(
    row.encryption,
    env.ENCRYPTION_ALLOW_LEGACY_PLAINTEXT,
    `History row ${row.id} for document ${documentId}`,
  );
  if (mode === 'legacy') {
    return row.state;
  }
  if (row.state_nonce === null || row.state_tag === null) {
    throw new Error('Encrypted history row is missing its nonce or tag');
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
      encryptionContext(documentId, 'history'),
    );
  } catch (error) {
    clearDocumentKeyCache(documentId);
    throw error;
  }
}

export async function insertVersion(
  documentId: string,
  actor: Actor,
  actors: Actor[],
  summary: string,
  state: Uint8Array,
): Promise<void> {
  let dek: Buffer;
  try {
    ({dek} = await getDocumentKey(documentId));
  } catch (error) {
    // A pending history flush can race a document delete. The WHERE EXISTS
    // below also covers the final insert window.
    if (isForeignKeyViolation(error)) {
      return;
    }
    throw error;
  }

  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(documentId, 'history'),
  );

  // A pending history flush can race a document delete. The WHERE EXISTS
  // makes that write a no-op instead of a foreign-key error.
  await pool.query(
    `INSERT INTO document_versions
       (document_id, actor_id, actor_name, actor_color, actors, summary,
        state, encryption, state_nonce, state_tag)
     SELECT $1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10
      WHERE EXISTS (SELECT 1 FROM documents WHERE id = $1)`,
    [
      documentId,
      actor.id,
      actor.name,
      actor.color ?? null,
      JSON.stringify(actors),
      summary,
      blob.ciphertext,
      ENCRYPTION_SCHEME,
      blob.nonce,
      blob.tag,
    ],
  );
}

export async function listVersions(
  documentId: string,
  limit = 100,
): Promise<HistoryVersionSummary[]> {
  const result = await pool.query<VersionRow>(
    `SELECT id, document_id, actor_id, actor_name, actor_color,
            actors, summary, created_at
       FROM document_versions
      WHERE document_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [documentId, Math.min(Math.max(limit, 1), 200)],
  );
  return result.rows.map(toSummary);
}

export async function getVersion(
  documentId: string,
  versionId: number,
): Promise<(HistoryVersionSummary & {state: Buffer}) | null> {
  const result = await pool.query<VersionStateRow>(
    `SELECT v.id, v.document_id, v.actor_id, v.actor_name, v.actor_color,
            v.actors, v.summary, v.created_at, v.state, v.encryption,
            v.state_nonce, v.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM document_versions v
       LEFT JOIN document_keys k ON k.document_id = v.document_id
      WHERE v.document_id = $1 AND v.id = $2`,
    [documentId, versionId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return {...toSummary(row), state: await decryptState(documentId, row)};
}

export async function getLatestVersionState(
  documentId: string,
): Promise<Buffer | null> {
  const result = await pool.query<VersionStateRow>(
    `SELECT v.id, v.document_id, v.actor_id, v.actor_name, v.actor_color,
            v.actors, v.summary, v.created_at, v.state, v.encryption,
            v.state_nonce, v.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM document_versions v
       LEFT JOIN document_keys k ON k.document_id = v.document_id
      WHERE v.document_id = $1
      ORDER BY v.created_at DESC, v.id DESC
      LIMIT 1`,
    [documentId],
  );
  const row = result.rows[0];
  return row === undefined ? null : decryptState(documentId, row);
}
