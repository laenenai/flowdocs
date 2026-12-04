/**
 * Idempotent backfill of envelope encryption for pre-encryption rows.
 *
 * Usage:
 *   npm run migrate:encryption
 *
 * Take a database backup first. The script encrypts documents and
 * document_versions where encryption IS NULL, using the document's persisted
 * key (creating one if necessary). Rows that are already encrypted are
 * skipped, so running it again is safe. Any failure rolls back that document's
 * transaction and leaves its plaintext rows intact for a retry.
 */
import {
  clearDocumentKeyCache,
  ENCRYPTION_SCHEME,
  encryptWithKey,
  encryptionContext,
  getDocumentKey,
} from '../packages/server/src/crypto.js';
import {pool} from '../packages/server/src/db.js';

type DocumentRow = {
  id: string;
  state: Buffer | null;
  encryption: string | null;
};

type VersionRow = {
  id: string;
  state: Buffer;
};

async function migrateDocument(
  documentId: string,
): Promise<{documents: number; versions: number}> {
  // Resolve the key before taking the row lock. getDocumentKey may insert into
  // document_keys; doing that on another connection while documents is locked
  // FOR UPDATE could deadlock on the foreign-key check.
  const {dek} = await getDocumentKey(documentId);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const documentResult = await client.query<DocumentRow>(
      `SELECT id, state, encryption
         FROM documents
        WHERE id = $1
        FOR UPDATE`,
      [documentId],
    );
    const document = documentResult.rows[0];
    if (document === undefined) {
      await client.query('COMMIT');
      return {documents: 0, versions: 0};
    }

    let documents = 0;
    if (document.encryption === null && document.state !== null) {
      const blob = encryptWithKey(
        dek,
        document.state,
        encryptionContext(documentId, 'state'),
      );
      await client.query(
        `UPDATE documents
            SET state = $2,
                encryption = $3,
                state_nonce = $4,
                state_tag = $5
          WHERE id = $1`,
        [documentId, blob.ciphertext, ENCRYPTION_SCHEME, blob.nonce, blob.tag],
      );
      documents = 1;
    }

    const versions = await client.query<VersionRow>(
      `SELECT id, state
         FROM document_versions
        WHERE document_id = $1 AND encryption IS NULL
        ORDER BY id ASC`,
      [documentId],
    );
    for (const version of versions.rows) {
      const blob = encryptWithKey(
        dek,
        version.state,
        encryptionContext(documentId, 'history'),
      );
      await client.query(
        `UPDATE document_versions
            SET state = $2,
                encryption = $3,
                state_nonce = $4,
                state_tag = $5
          WHERE id = $1`,
        [version.id, blob.ciphertext, ENCRYPTION_SCHEME, blob.nonce, blob.tag],
      );
    }

    await client.query('COMMIT');
    return {documents, versions: versions.rows.length};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const candidates = await pool.query<{id: string}>(
    `SELECT d.id
       FROM documents d
      WHERE d.encryption IS NULL
         OR EXISTS (
              SELECT 1
                FROM document_versions v
               WHERE v.document_id = d.id AND v.encryption IS NULL
            )
      ORDER BY d.id ASC`,
  );

  let documents = 0;
  let versions = 0;
  for (const candidate of candidates.rows) {
    const result = await migrateDocument(candidate.id);
    documents += result.documents;
    versions += result.versions;
  }

  console.log(
    `encryption migration complete: ${documents} document row(s), ${versions} history row(s)`,
  );
}

main()
  .catch((error) => {
    console.error('encryption migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    clearDocumentKeyCache();
    await pool.end();
  });
