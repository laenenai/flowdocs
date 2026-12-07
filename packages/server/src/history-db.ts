import type {PoolClient} from 'pg';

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
import {createDocumentLocks} from './document-locks.js';
import {hashState} from './document-state.js';
import {resolveDocumentKey} from './document-store.js';
import {pool} from './db-pool.js';
import {env} from './env.js';
import type {HistoryVersionSummary} from './history-types.js';

/**
 * Multi-instance identity of a version row: the per-document sequence
 * number, the content fingerprint used to dedupe coalesced remote edits,
 * and the writer instance.
 */
export type VersionMetadata = {
  versionSeq: number;
  stateSha256: string;
  instanceId: string;
};

/**
 * History writes serialize on the same per-document advisory lock as the
 * revision store, so a standalone version insert can never race the
 * store's dedupe. The pool comes from db-pool.ts — never db.ts — so the
 * revision store (document-persistence.ts) can import this shared history
 * API without creating the db.ts module cycle.
 */
const versionLocks = createDocumentLocks(pool);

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

/**
 * Appends at most one deduped version row on the caller's transaction
 * client — the one SQL path behind every history writer.
 *
 * Plan ruling R2: the revision store injects this as
 * `PersistenceDeps.appendHistory`, and `insertVersionAt` reaches it under
 * the document lock. A duplicate (document_id, state_sha256) resolves to
 * null instead of a second row: the pre-check keeps a duplicate from
 * burning a sequence number, and the ON CONFLICT clause backstops it
 * against any writer that does not take the lock.
 */
export async function insertVersionRow(args: {
  documentId: string;
  actor: Actor;
  actors: Actor[];
  summary: string;
  state: Uint8Array;
  createdAt: Date;
  versionSeq?: number;
  stateSha256?: string;
  instanceId?: string;
  client: PoolClient;
}): Promise<number | null> {
  const {documentId, actor, actors, summary, state, createdAt, client} = args;
  const stateSha256 = args.stateSha256 ?? hashState(state);

  const existing = await client.query(
    `SELECT 1 FROM document_versions
      WHERE document_id = $1 AND state_sha256 = $2
      LIMIT 1`,
    [documentId, stateSha256],
  );
  if (existing.rows[0] !== undefined) {
    return null;
  }

  // Claim the next per-document sequence number. A missing row means the
  // document is gone and history must not record it; the row lock this
  // UPDATE takes also pins the parent row for the insert below.
  let versionSeq = args.versionSeq;
  if (versionSeq === undefined) {
    const claimed = await client.query<{history_seq: string}>(
      `UPDATE documents
          SET history_seq = history_seq + 1
        WHERE id = $1
        RETURNING history_seq`,
      [documentId],
    );
    const claim = claimed.rows[0];
    if (claim === undefined) {
      return null;
    }
    versionSeq = Number(claim.history_seq);
  }

  const dek = await resolveDocumentKey(documentId, client);
  if (dek === null) {
    return null;
  }
  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(documentId, 'history'),
  );

  // A racing duplicate state becomes a no-op (null) instead of a
  // unique-index error aborting the caller's transaction. The partial
  // unique index needs its WHERE predicate for conflict inference.
  const inserted = await client.query<{id: string}>(
    `INSERT INTO document_versions
       (document_id, actor_id, actor_name, actor_color, actors, summary,
        state, encryption, state_nonce, state_tag, created_at,
        version_seq, state_sha256, instance_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (document_id, state_sha256) WHERE state_sha256 IS NOT NULL
     DO NOTHING
     RETURNING id`,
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
      createdAt,
      versionSeq,
      stateSha256,
      args.instanceId ?? null,
    ],
  );
  const row = inserted.rows[0];
  return row === undefined ? null : Number(row.id);
}

export async function insertVersionAt(
  documentId: string,
  actor: Actor,
  actors: Actor[],
  summary: string,
  state: Uint8Array,
  createdAt: Date,
  metadata?: Partial<VersionMetadata>,
  client?: PoolClient,
): Promise<number | null> {
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) {
    throw new Error('createdAt must be a valid Date');
  }

  const write = (writer: PoolClient) =>
    insertVersionRow({
      documentId,
      actor,
      actors,
      summary,
      state,
      createdAt,
      versionSeq: metadata?.versionSeq,
      stateSha256: metadata?.stateSha256,
      instanceId: metadata?.instanceId,
      client: writer,
    });

  // A caller-supplied client owns its transaction (and any locking), so
  // the insert must not open one of its own. Without a client the write
  // serializes on the document lock, exactly like the revision store.
  if (client !== undefined) {
    return write(client);
  }
  return versionLocks.withTransaction(documentId, write);
}

export async function insertVersion(
  documentId: string,
  actor: Actor,
  actors: Actor[],
  summary: string,
  state: Uint8Array,
): Promise<number | null> {
  return insertVersionAt(documentId, actor, actors, summary, state, new Date());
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
      ORDER BY version_seq DESC, id DESC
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

export type VersionStateEntry = {
  id: number;
  actor: Actor;
  actors: Actor[];
  summary: string;
  createdAt: string;
  state: Buffer;
};

export type VersionStateMeta = Omit<VersionStateEntry, 'state'> & {
  encryptedBytes: number;
};

type VersionStateMetaRow = VersionRow & {encrypted_bytes: number};

function toVersionStateMeta(row: VersionStateMetaRow): VersionStateMeta {
  const summary = toSummary(row);
  return {
    id: summary.id,
    actor: summary.actor,
    actors: summary.actors,
    summary: summary.summary,
    createdAt: summary.createdAt,
    encryptedBytes: Number(row.encrypted_bytes),
  };
}

/** Revision identity and ciphertext size without reading or decrypting state. */
export async function getLatestVersionMeta(
  documentId: string,
  client?: PoolClient,
): Promise<{id: number; encryptedBytes: number} | null> {
  const result = await (client ?? pool).query<{
    id: string;
    encrypted_bytes: number;
  }>(
    `SELECT v.id, octet_length(v.state) AS encrypted_bytes
       FROM document_versions v
      WHERE v.document_id = $1
      ORDER BY v.version_seq DESC, v.id DESC
      LIMIT 1`,
    [documentId],
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : {id: Number(row.id), encryptedBytes: Number(row.encrypted_bytes)};
}

/** Newest history metadata up to `limit`, returned in chronological order. */
export async function listVersionStateMetas(
  documentId: string,
  limit: number,
  client?: PoolClient,
): Promise<VersionStateMeta[]> {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('limit must be a positive integer');
  }
  const result = await (client ?? pool).query<VersionStateMetaRow>(
    `SELECT v.id, v.document_id, v.actor_id, v.actor_name, v.actor_color,
            v.actors, v.summary, v.created_at,
            octet_length(v.state) AS encrypted_bytes
       FROM (
         SELECT candidate.*
           FROM document_versions candidate
          WHERE candidate.document_id = $1
          ORDER BY candidate.version_seq DESC, candidate.id DESC
          LIMIT $2
       ) v
       ORDER BY v.version_seq ASC, v.id ASC`,
    [documentId, limit],
  );
  return result.rows.map(toVersionStateMeta);
}

/**
 * The latest `limit` versions, oldest first, with decrypted states. Selecting
 * the newest rows in the subquery lets export discard an over-cap oldest row
 * after reading metadata without decrypting that discarded state.
 */
export async function listVersionStates(
  documentId: string,
  limit: number,
  client?: PoolClient,
): Promise<VersionStateEntry[]> {
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('limit must be a positive integer');
  }
  const result = await (client ?? pool).query<VersionStateRow>(
    `SELECT v.id, v.document_id, v.actor_id, v.actor_name, v.actor_color,
            v.actors, v.summary, v.created_at, v.state, v.encryption,
            v.state_nonce, v.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM (
         SELECT candidate.*
           FROM document_versions candidate
          WHERE candidate.document_id = $1
          ORDER BY candidate.version_seq DESC, candidate.id DESC
          LIMIT $2
       ) v
       LEFT JOIN document_keys k ON k.document_id = v.document_id
       ORDER BY v.version_seq ASC, v.id ASC`,
    [documentId, limit],
  );
  const versions: VersionStateEntry[] = [];
  for (const row of result.rows) {
    const summary = toSummary(row);
    versions.push({
      id: summary.id,
      actor: summary.actor,
      actors: summary.actors,
      summary: summary.summary,
      createdAt: summary.createdAt,
      state: await decryptState(documentId, row),
    });
  }
  return versions;
}

export async function getLatestVersion(
  documentId: string,
  client?: PoolClient,
): Promise<{id: number; state: Buffer} | null> {
  const result = await (client ?? pool).query<VersionStateRow>(
    `SELECT v.id, v.document_id, v.actor_id, v.actor_name, v.actor_color,
            v.actors, v.summary, v.created_at, v.state, v.encryption,
            v.state_nonce, v.state_tag,
            k.wrapped_dek, k.key_version, k.provider
       FROM document_versions v
       LEFT JOIN document_keys k ON k.document_id = v.document_id
      WHERE v.document_id = $1
      ORDER BY v.version_seq DESC, v.id DESC
      LIMIT 1`,
    [documentId],
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : {id: Number(row.id), state: await decryptState(documentId, row)};
}

export async function getLatestVersionState(
  documentId: string,
  client?: PoolClient,
): Promise<Buffer | null> {
  const latest = await getLatestVersion(documentId, client);
  return latest?.state ?? null;
}
