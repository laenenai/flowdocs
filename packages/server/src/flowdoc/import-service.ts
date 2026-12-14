import {createHash, randomUUID} from 'node:crypto';

import {AssetNotFoundError, deleteAsset, storeProcessedAsset} from '../assets.js';
import {hardDeleteAsset, listAssets} from '../assets-db.js';
import {lookupDocument} from '../buckets-db.js';
import {insertImportedCommentThreads} from '../comments-db.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  getDocument,
  pool,
} from '../db.js';
import {insertVersionAt} from '../history-db.js';
import {insertImportedPdfAnnotations} from '../pdf-annotations-db.js';
import type {Actor} from '../auth-types.js';
import {createYStateFromJSON} from '../seed.js';
import {addressOf, HttpError, type DocumentSummary} from '../types.js';
import {
  recordFlowdocTransfer,
  type FlowdocTransferAuditInput,
} from './audit-db.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import {parseFlowdoc} from './parse.js';
import {planImport} from './plan.js';
import {assertBackupReturnAllowedBatch} from '../tree/activity-store.js';
import {operationalError} from '../observability.js';
import {
  FLOWDOC_FORMAT_VERSION,
  FLOWDOC_STAGING_KEY_PREFIX,
  type FlowdocManifest,
  type FlowdocProfile,
} from './types.js';

export {FLOWDOC_STAGING_KEY_PREFIX} from './types.js';

/**
 * A staging row older than this is abandoned: the janitor rolls it back.
 * The default (60 minutes) must exceed `maxRequestDurationMs` (hard cap
 * 10 minutes) so a live import is never mistaken for an abandoned one.
 */
export const FLOWDOC_IMPORT_STALE_MS = 60 * 60 * 1000;

/** How often the janitor looks for abandoned staging rows. */
export const FLOWDOC_IMPORT_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

export type ImportFlowdocOptions = {
  bucket: string;
  key?: string;
  title?: string;
  mode: 'new';
  includeHistory: boolean;
  limits: FlowdocLimits;
  generateId?: () => string;
  allocateKey?: (title: string) => Promise<string>;
  /** At most one import per actor identifies an idempotency key. */
  idempotencyKey?: string;
  /** Correlates the audit row with the caller's request. */
  requestId?: string;
  signal?: AbortSignal;
};

export type ImportFlowdocResult = {
  document: DocumentSummary;
  manifest: FlowdocManifest;
  warnings: string[];
};

type ImportAudit = FlowdocTransferAuditInput;

/** One `flowdoc_imports` row as Postgres returns it. */
type StagingImportRow = {
  id: string;
  actor_id: string;
  bucket: string;
  key: string;
  document_id: string | null;
  title: string;
  profile: FlowdocProfile;
  include_history: boolean;
  source_revision: string | number | null;
  archive_sha256: string;
  status: 'staging' | 'ready' | 'failed';
  error_code: string | null;
  warnings: string[] | null;
  /**
   * The exact Postgres text of `updated_at`: the generation stamp. A JS
   * Date would drop Postgres's microsecond precision and break equality
   * fences, so generations are captured and compared as text.
   */
  updated_at_text: string;
};

/** The subset a stale claim's RETURNING provides. */
type StaleClaimRow = Pick<
  StagingImportRow,
  | 'document_id'
  | 'actor_id'
  | 'bucket'
  | 'key'
  | 'profile'
  | 'include_history'
  | 'source_revision'
  | 'archive_sha256'
  | 'warnings'
> & {updated_at_text: string};

type ActivatedDocumentRow = {
  id: string;
  bucket: string;
  key: string;
  title: string;
  created_at: Date | string;
  updated_at: Date | string;
};

function isUniqueViolation(error: unknown): boolean {
  return (error as {code?: string}).code === '23505';
}

// Operational failures are projected through the central fixed-code sink.
/** The machine-readable audit/staging error code, or null for others. */
function errorCodeOf(error: unknown): string | null {
  return error instanceof HttpError ? (error.code ?? null) : null;
}

/** Access denials audit as `denied`; every other failure is `failure`. */
function isDenied(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.code === 'AccessDenied' || error.status === 403)
  );
}

function toDocumentSummary(row: ActivatedDocumentRow): DocumentSummary {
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

/**
 * Import one FlowDoc archive as a new document.
 *
 * Staging lifecycle (the CISO import resolutions): a `flowdoc_imports`
 * staging row is created (idempotently — a replay of a completed import
 * returns here, so this must precede the destination preflight, which a
 * replay's own document would otherwise fail), the destination key is
 * preflighted, and the document row is written under the reserved staging
 * key namespace — hidden from every read surface — so assets, comments,
 * and history can be written against it. Only when all of that succeeded
 * does one activation transaction publish the final bucket/key and flip
 * the staging row to `ready`. Any failure rolls back every created asset
 * and the document, marks the staging row `failed`, and audits the
 * outcome; a failed import never becomes visible.
 */
export async function importFlowdoc(
  bytes: Buffer,
  options: ImportFlowdocOptions,
  actor: Actor,
): Promise<ImportFlowdocResult> {
  const requestId = options.requestId ?? randomUUID();
  const archiveSha256 = createHash('sha256').update(bytes).digest('hex');
  const audit: ImportAudit = {
    requestId,
    direction: 'import',
    status: 'failure',
    errorCode: null,
    documentId: null,
    bucket: options.bucket,
    key: null,
    actorId: actor.id,
    // The manifest is unknown until parsing succeeds; audits for early
    // failures use the addendum's defaults for the unknown fields.
    profile: 'archive',
    includeHistory: options.includeHistory,
    formatVersion: FLOWDOC_FORMAT_VERSION,
    sourceRevision: null,
    archiveSha256,
    byteSize: bytes.length,
    warnings: [],
  };

  // Only set once THIS request created (or adopted) a staging row, so a
  // replay of someone else's ready row is never flipped to failed.
  let ownImportId: string | null = null;
  let documentCreated = false;
  // Set the moment the activation transaction commits. After that the
  // import is published: failures (a lost success-audit write) must not
  // roll back a live document or touch the ready staging row.
  let published = false;
  const createdAssetIds: string[] = [];

  try {
    // 1. Only 'new' exists; rejected before the archive is read.
    if (options.mode !== 'new') {
      throw new FlowdocError(
        400,
        'UnsupportedImportMode',
        "Import mode must be 'new'",
      );
    }

    // 2. Parse and validate the untrusted archive in memory.
    const parsed = await parseFlowdoc(bytes, options.limits);
    audit.profile = parsed.manifest.profile;
    audit.formatVersion = parsed.manifest.formatVersion;
    audit.sourceRevision = parsed.manifest.source.revision;

    // 3. Resolve and validate title and key.
    const title = options.title ?? parsed.manifest.source.title;
    const key = await resolveDestinationKey(options, title);
    audit.key = key;

    // 4. Plan every change with fresh ids (planImport validates the title).
    const plan = planImport(parsed, {
      title,
      documentId: options.generateId?.(),
      generateId: options.generateId,
    });
    audit.documentId = plan.documentId;

    // Backup return admission precedes every staging/content write. Fresh IDs
    // must never make an erased source key, registered archive, source media
    // object, or erased comment thread live again. One batch verifies the
    // entire ledger and checks every exact tombstone locator.
    try {
      const sourceDocumentId = parsed.manifest.source.documentId;
      const admissions = [
        {resourceKind: 'tree-content' as const,resourceLocator: sourceDocumentId},
        {resourceKind: 'export' as const,resourceLocator: `export-${archiveSha256}`},
        ...parsed.manifest.assets.map((asset) => ({
          resourceKind: 'asset' as const,resourceLocator: `${sourceDocumentId}/${asset.id}`,
        })),
        // Comments are erased by their original source thread id, before the
        // import remaps destination ids. Replies are not independently
        // erasable: the comment workflow tombstones the owning thread, so
        // admitting the thread keeps the whole erased conversation dead.
        ...(parsed.comments?.threads ?? []).map((thread) => ({
          resourceKind: 'comment' as const,resourceLocator: `${sourceDocumentId}/${thread.id}`,
        })),
      ];
      await assertBackupReturnAllowedBatch(admissions);
    } catch (error) {
      if (error instanceof Error && error.message === 'BackupReturnTombstonedResource') {
        throw new FlowdocError(409,'BackupReturnTombstonedResource','A tombstoned backup resource cannot be restored');
      }
      throw error;
    }

    // 5. Staging row (idempotent). A replay of a completed import returns
    //    here, so this must run before the destination preflight below:
    //    a replay's own document legitimately occupies the destination.
    const staging = await startStagingImport({
      actor,
      idempotencyKey: idempotencyKeyOf(options),
      bucket: options.bucket,
      key,
      explicitKey: options.key,
      documentId: plan.documentId,
      title: plan.title,
      profile: parsed.manifest.profile,
      includeHistory: options.includeHistory,
      sourceRevision: parsed.manifest.source.revision,
      archiveSha256,
    });
    if (staging.kind === 'replay') {
      const document = await getDocument(staging.documentId);
      if (document === null) {
        throw new FlowdocError(
          404,
          'NoSuchKey',
          'The previously imported document no longer exists',
        );
      }
      audit.documentId = staging.documentId;
      audit.status = 'success';
      audit.warnings = staging.warnings;
      await recordFlowdocTransfer(audit);
      return {document, manifest: parsed.manifest, warnings: staging.warnings};
    }
    const importId = staging.importId;
    ownImportId = importId;

    // 6. Preflight the destination key before any content is written; the
    //    activation transaction below still handles the concurrent-creation
    //    race. The fresh staging row is marked failed if this rejects.
    if ((await lookupDocument(options.bucket, key)) !== null) {
      throw new FlowdocError(
        409,
        'KeyAlreadyExists',
        `A document already exists at ${options.bucket}/${key}`,
      );
    }

    // 7. The hidden document row.
    const currentState = createYStateFromJSON(plan.document);
    try {
      await createDocumentRecord(
        plan.documentId,
        options.bucket,
        `${FLOWDOC_STAGING_KEY_PREFIX}${importId}`,
        plan.title,
        currentState,
      );
    } catch (error) {
      // A 23505 on (bucket,key) means the destination (or the staging
      // slot) is taken; nothing has been written yet.
      if (
        isUniqueViolation(error) ||
        (error as {code?: string}).code === 'KeyAlreadyExists'
      ) {
        throw new FlowdocError(
          409,
          'KeyAlreadyExists',
          `A document already exists at ${options.bucket}/${key}`,
        );
      }
      throw error;
    }
    documentCreated = true;

    // 8. Assets, tracked so a later failure can roll them back.
    for (const asset of plan.assets) {
      await storeProcessedAsset(plan.documentId, asset.processed, {
        assetId: asset.newId,
        createdBy: actor.id,
      });
      createdAssetIds.push(asset.newId);
    }

    // 9. Annotations precede comments: the remapped PDF anchors refer to
    //    these fresh ids. Content archives have neither section.
    if (plan.annotations !== null && plan.annotations.annotations.length > 0) {
      await insertImportedPdfAnnotations(
        plan.documentId,
        plan.annotations.annotations,
      );
    }

    // 10. Comments (absent for the content profile).
    if (plan.comments !== null) {
      await insertImportedCommentThreads(plan.documentId, plan.comments.threads);
    }

    // 11. History: archived versions keep their timestamps (a future one is
    //     clamped to now), and the final version always equals the current
    //     document. Skipping history inserts only that final version.
    const warnings = [...plan.warnings];
    if (options.includeHistory && plan.history !== null) {
      for (const version of plan.history.versions) {
        let createdAt = new Date(version.createdAt);
        if (createdAt.getTime() > Date.now()) {
          createdAt = new Date();
          warnings.push('future history timestamp clamped');
        }
        await insertVersionAt(
          plan.documentId,
          version.actor,
          version.actors,
          version.summary,
          createYStateFromJSON(version.document),
          createdAt,
        );
      }
    } else if (!options.includeHistory) {
      warnings.push('history skipped by request');
    }
    await insertVersionAt(
      plan.documentId,
      actor,
      [actor],
      'Imported from FlowDoc',
      currentState,
      new Date(),
    );

    // 11. Activate: publish the final location and flip the row to ready
    //     in one transaction, only after every write succeeded.
    const document = await activateImport({
      importId,
      documentId: plan.documentId,
      bucket: options.bucket,
      key,
      title: plan.title,
      warnings,
    });
    published = true;

    // 12. Success audit.
    audit.status = 'success';
    audit.warnings = warnings;
    await recordFlowdocTransfer(audit);
    return {document, manifest: parsed.manifest, warnings};
  } catch (error) {
    if (published) {
      // The activation transaction committed: the document is visible and
      // the staging row is ready, so an idempotent replay would return it.
      // Never roll a published import back; propagate the error (for
      // example the failed success-audit write) so the loss is not
      // silently swallowed and no second, contradictory audit row is
      // written for a request whose import actually succeeded.
      throw error;
    }
    await failImport(error, {
      ownImportId,
      documentId: audit.documentId,
      documentCreated,
      createdAssetIds,
      audit,
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Destination key
// ---------------------------------------------------------------------------

async function resolveDestinationKey(
  options: ImportFlowdocOptions,
  title: string,
): Promise<string> {
  const key = options.key ?? (await options.allocateKey?.(title));
  if (typeof key !== 'string' || key === '') {
    throw new FlowdocError(
      400,
      'InvalidKey',
      'An import requires a destination key or an allocateKey callback',
    );
  }
  if (key.startsWith(FLOWDOC_STAGING_KEY_PREFIX)) {
    throw new FlowdocError(
      400,
      'InvalidKey',
      'The destination key uses the reserved FlowDoc staging namespace',
    );
  }
  return key;
}

function idempotencyKeyOf(options: ImportFlowdocOptions): string | null {
  const key = options.idempotencyKey;
  return typeof key === 'string' && key !== '' ? key : null;
}

// ---------------------------------------------------------------------------
// Staging row lifecycle
// ---------------------------------------------------------------------------

type StartStagingResult =
  | {kind: 'created'; importId: string}
  | {kind: 'replay'; documentId: string; warnings: string[]};

/**
 * Create the staging row. With an idempotency key, a concurrent or previous
 * import under the same key is resolved instead: a ready row with the same
 * archive replays — but only for the same destination — while a staging row
 * or a different archive is a 409. A failed row is adopted because same-key
 * retries are allowed: its previous hidden document is cleaned first, and
 * only a fully successful cleanup lets the row be reset with this request's
 * metadata; otherwise the retry is refused so no second hidden document can
 * accumulate under one idempotency key.
 */
async function startStagingImport(input: {
  actor: Actor;
  idempotencyKey: string | null;
  bucket: string;
  key: string;
  /** The caller's explicit destination key, when one was provided. */
  explicitKey?: string;
  documentId: string;
  title: string;
  profile: FlowdocProfile;
  includeHistory: boolean;
  sourceRevision: number | null;
  archiveSha256: string;
}): Promise<StartStagingResult> {
  const inserted = await pool.query<{id: string}>(
    `INSERT INTO flowdoc_imports
       (id, actor_id, idempotency_key, bucket, key, document_id, title,
        profile, include_history, source_revision, archive_sha256, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'staging')
     ON CONFLICT (actor_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO NOTHING
     RETURNING id`,
    [
      randomUUID(),
      input.actor.id,
      input.idempotencyKey,
      input.bucket,
      input.key,
      input.documentId,
      input.title,
      input.profile,
      input.includeHistory,
      input.sourceRevision,
      input.archiveSha256,
    ],
  );
  const fresh = inserted.rows[0];
  if (fresh !== undefined) {
    return {kind: 'created', importId: fresh.id};
  }

  const existing = await pool.query<StagingImportRow>(
    `SELECT id, actor_id, bucket, key, document_id, title, profile,
            include_history, source_revision, archive_sha256, status,
            error_code, warnings, updated_at::text AS updated_at_text
       FROM flowdoc_imports
      WHERE actor_id = $1 AND idempotency_key = $2`,
    [input.actor.id, input.idempotencyKey],
  );
  const row = existing.rows[0];
  if (row === undefined) {
    // The conflicting row disappeared between the INSERT and this select
    // (manual intervention). Fail closed; a retry creates a fresh row.
    throw new FlowdocError(
      409,
      'KeyAlreadyExists',
      'The idempotency key is already in use',
    );
  }
  if (row.status === 'ready') {
    if (row.archive_sha256 !== input.archiveSha256) {
      throw new FlowdocError(
        409,
        'KeyAlreadyExists',
        'This idempotency key already imported a different archive',
      );
    }
    // A replay must describe the same import, not just the same bytes:
    // the destination the caller names now has to be the one that was
    // published (the bucket always; the key whenever it was explicit).
    if (
      row.bucket !== input.bucket ||
      (input.explicitKey !== undefined && row.key !== input.explicitKey)
    ) {
      throw new FlowdocError(
        409,
        'KeyAlreadyExists',
        'This idempotency key was used for another destination',
      );
    }
    if (row.document_id === null) {
      throw new FlowdocError(
        409,
        'KeyAlreadyExists',
        'The idempotency key is already in use',
      );
    }
    return {
      kind: 'replay',
      documentId: row.document_id,
      warnings: row.warnings ?? [],
    };
  }
  if (row.status === 'staging') {
    throw new FlowdocError(
      409,
      'KeyAlreadyExists',
      'An import with this idempotency key is already in progress',
    );
  }

  // failed: same-key retries are allowed, but the previous attempt may
  // have left its hidden document behind. Enumerate and clean it first;
  // if that is not possible, refuse the retry rather than accumulating a
  // second hidden document under one idempotency key.
  if (row.document_id !== null) {
    if (!(await cleanupDiscoveredArtifacts(row.document_id))) {
      throw retryLater();
    }
  }
  // Adopt the row with this request's full metadata. The reset is fenced
  // on the generation captured above (document_id + updated_at): a delayed
  // adopter must never overwrite a newer attempt's row. The status guard
  // keeps a concurrent retry from winning twice.
  const reset = await pool.query<{id: string}>(
    `UPDATE flowdoc_imports
        SET status = 'staging',
            bucket = $2,
            key = $3,
            document_id = $4,
            title = $5,
            profile = $6,
            include_history = $7,
            source_revision = $8,
            archive_sha256 = $9,
            warnings = '[]'::jsonb,
            error_code = NULL,
            updated_at = now()
      WHERE id = $1
        AND status = 'failed'
        AND document_id IS NOT DISTINCT FROM $10
        AND updated_at = $11::timestamptz
      RETURNING id`,
    [
      row.id,
      input.bucket,
      input.key,
      input.documentId,
      input.title,
      input.profile,
      input.includeHistory,
      input.sourceRevision,
      input.archiveSha256,
      row.document_id,
      row.updated_at_text,
    ],
  );
  if ((reset.rowCount ?? 0) !== 1) {
    throw new FlowdocError(
      409,
      'KeyAlreadyExists',
      'The failed import changed while it was being retried; try again later',
    );
  }
  return {kind: 'created', importId: row.id};
}

function retryLater(): FlowdocError {
  return new FlowdocError(
    409,
    'KeyAlreadyExists',
    'The previous failed import could not be cleaned up; retry later',
  );
}

/**
 * Publish the final location: one transaction moves the document out of
 * the staging namespace and flips the staging row to `ready`. Zero updated
 * rows on either statement is a failure (the staging state no longer
 * matches), and a unique (bucket,key) violation maps to 409 for the
 * caller's rollback path.
 */
async function activateImport(input: {
  importId: string;
  documentId: string;
  bucket: string;
  key: string;
  title: string;
  warnings: string[];
}): Promise<DocumentSummary> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const moved = await client.query<ActivatedDocumentRow>(
      `UPDATE documents
          SET bucket = $2, key = $3, title = $4, updated_at = now()
        WHERE id = $1 AND key LIKE '${FLOWDOC_STAGING_KEY_PREFIX}%'
        RETURNING id, bucket, key, title, created_at, updated_at`,
      [input.documentId, input.bucket, input.key, input.title],
    );
    const row = moved.rows[0];
    if (row === undefined) {
      throw new FlowdocError(
        500,
        'InternalStateUnavailable',
        'The staged document disappeared before activation',
      );
    }
    const ready = await client.query(
      `UPDATE flowdoc_imports
          SET status = 'ready', document_id = $1, warnings = $2::jsonb,
              updated_at = now()
        WHERE id = $3 AND status = 'staging'`,
      [input.documentId, JSON.stringify(input.warnings), input.importId],
    );
    if ((ready.rowCount ?? 0) !== 1) {
      throw new FlowdocError(
        500,
        'InternalStateUnavailable',
        'The import staging row changed before activation',
      );
    }
    await client.query('COMMIT');
    return toDocumentSummary(row);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (isUniqueViolation(error)) {
      throw new FlowdocError(
        409,
        'KeyAlreadyExists',
        `A document already exists at ${input.bucket}/${input.key}`,
      );
    }
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Rollback and failure accounting
// ---------------------------------------------------------------------------

/**
 * Roll back a partially written import: crypto-shred and delete every
 * tracked asset, then — only once each asset is verified gone (or was
 * already missing) — the hidden document row. Any failure returns false
 * WITHOUT deleting the document, so the staging row keeps its
 * `document_id` and the janitor retry phase can finish the job.
 */
async function cleanupImportArtifacts(
  documentId: string,
  assetIds: string[],
): Promise<boolean> {
  let fullyCleaned = true;
  for (const assetId of assetIds) {
    try {
      await deleteAsset(documentId, assetId);
    } catch (error) {
      if (!(error instanceof AssetNotFoundError)) {
        fullyCleaned = false;
        operationalError('FlowdocImportFailed');
      }
      // An already-missing asset is clean.
    }
    try {
      await hardDeleteAsset(assetId);
    } catch (error) {
      fullyCleaned = false;
      operationalError('FlowdocImportFailed');
    }
  }
  if (!fullyCleaned) {
    return false;
  }
  try {
    await deleteDocumentRecord(documentId);
  } catch (error) {
    operationalError('FlowdocImportFailed');
    return false;
  }
  return true;
}

/**
 * Clean up a previous attempt's hidden document: enumerate its live
 * assets first, then roll it back. The enumeration failure mode matters:
 * treating a failed `listAssets` as "no assets" would delete the document
 * underneath live asset rows and lose their storage objects, so it
 * returns false WITHOUT touching the document, leaving the reference for
 * the retry phase. The document is deleted only after enumeration
 * succeeded and every asset was verified gone.
 */
async function cleanupDiscoveredArtifacts(documentId: string): Promise<boolean> {
  let assets: Array<{id: string}>;
  try {
    assets = await listAssets(documentId);
  } catch (error) {
    operationalError('FlowdocImportFailed');
    return false;
  }
  return cleanupImportArtifacts(
    documentId,
    assets.map((asset) => asset.id),
  );
}

/**
 * Drop a failed row's document reference once its cleanup is verified
 * complete. The update is fenced on the captured generation (document_id
 * plus the exact updated_at text): a zero-row result means the row now
 * belongs to a newer attempt and its reference must survive, so a stale
 * cleanup can never clear a newer generation's `document_id`.
 */
async function clearFailedImportDocument(
  importId: string,
  expectedDocumentId: string,
  expectedUpdatedAtText: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE flowdoc_imports
        SET document_id = NULL, updated_at = now()
      WHERE id = $1
        AND status = 'failed'
        AND document_id IS NOT DISTINCT FROM $2
        AND updated_at = $3::timestamptz`,
    [importId, expectedDocumentId, expectedUpdatedAtText],
  );
  return (result.rowCount ?? 0) === 1;
}

/**
 * `staging → failed`; guarded so a ready row is never flipped. Returns the
 * new generation's `updated_at` text — the caller fences any follow-up
 * reference clear on it — or null when the guard matched nothing (someone
 * else already moved the row, and the row is theirs to finalize).
 */
async function markImportFailed(
  importId: string,
  errorCode: string | null,
): Promise<string | null> {
  const result = await pool.query<{updated_at_text: string}>(
    `UPDATE flowdoc_imports
        SET status = 'failed', error_code = $2, updated_at = now()
      WHERE id = $1 AND status = 'staging'
      RETURNING updated_at::text`,
    [importId, errorCode],
  );
  return result.rows[0]?.updated_at_text ?? null;
}

/** Clean up, mark the staging row failed, and audit — then rethrow. */
async function failImport(
  error: unknown,
  state: {
    ownImportId: string | null;
    documentId: string | null;
    documentCreated: boolean;
    createdAssetIds: string[];
    audit: ImportAudit;
  },
): Promise<void> {
  let fullyCleaned = false;
  if (state.documentCreated && state.documentId !== null) {
    fullyCleaned = await cleanupImportArtifacts(
      state.documentId,
      state.createdAssetIds,
    );
  }
  if (state.ownImportId !== null) {
    let generation: string | null = null;
    try {
      generation = await markImportFailed(state.ownImportId, errorCodeOf(error));
    } catch (cleanupError) {
      operationalError('FlowdocImportFailed');
    }
    if (generation !== null && fullyCleaned && state.documentId !== null) {
      try {
        // Only drop the document reference once every row and object was
        // verified gone, fenced on the generation markImportFailed
        // returned. Otherwise the janitor retry phase finishes the job.
        if (
          !(await clearFailedImportDocument(
            state.ownImportId,
            state.documentId,
            generation,
          ))
        ) {
          operationalError('FlowdocImportFailed');
        }
      } catch (cleanupError) {
        operationalError('FlowdocImportFailed');
      }
    }
  }
  state.audit.status = isDenied(error) ? 'denied' : 'failure';
  state.audit.errorCode = errorCodeOf(error);
  try {
    await recordFlowdocTransfer(state.audit);
  } catch (auditError) {
    // Never mask the original failure with the audit failure.
    operationalError('FlowdocImportFailed');
  }
}

// ---------------------------------------------------------------------------
// Janitor
// ---------------------------------------------------------------------------

/**
 * Sweep abandoned staging rows in two phases.
 *
 * Claim phase: for every `staging` row whose `updated_at` is older than
 * the staleness window (default 60 minutes, which exceeds any legal
 * request duration), first claim it atomically —
 * `staging → failed` under the same status and staleness guards — and
 * only then clean its assets and hidden document. The claim makes the
 * sweep race-free against activation: whichever wins, the other's status
 * guard fails, so a sweep can never delete a document that activated
 * concurrently. Each won claim is audited once.
 *
 * Retry phase: `failed` rows that still reference a document are the
 * remnants of a cleanup that could not finish (in-request or sweep).
 * Re-run the cleanup and clear the reference only on verified success.
 * Retries are never re-audited.
 *
 * Individual failures are logged and skipped; the return value counts the
 * rows claimed in this run. Both phases sweep the whole table unless
 * `options.importIds` narrows them to specific rows (used by the
 * integration tests for database isolation; production omits it).
 */
export type SweepStaleImportsOptions = {
  now?: Date;
  olderThanMs?: number;
  /**
   * Restrict both sweep phases to these `flowdoc_imports` ids. Production
   * callers omit it and sweep globally; the Postgres integration tests pass
   * their own fixture rows so a shared test database's unrelated rows are
   * never claimed, audited, or cleaned.
   */
  importIds?: readonly string[];
};

export async function sweepStaleImports(
  options: SweepStaleImportsOptions = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const olderThanMs = options.olderThanMs ?? FLOWDOC_IMPORT_STALE_MS;
  const cutoff = new Date(now.getTime() - olderThanMs);
  const scope = options.importIds ?? null;

  const candidates = await pool.query<{id: string}>(
    `SELECT id FROM flowdoc_imports
      WHERE status = 'staging' AND updated_at < $1
        AND ($2::text[] IS NULL OR id = ANY($2::text[]))
      ORDER BY updated_at ASC`,
    [cutoff, scope],
  );

  let swept = 0;
  for (const candidate of candidates.rows) {
    // One candidate's failure (claim query, audit write, cleanup) never
    // aborts the sweep: log it and continue with the next, so the retry
    // phase below always gets its turn.
    try {
      // Claim before cleaning: the guarded UPDATE is the atomic fence
      // against a concurrently activating import (and other sweepers).
      const claimed = await pool.query<StaleClaimRow>(
        `UPDATE flowdoc_imports
            SET status = 'failed', error_code = 'StaleImportSwept',
                updated_at = now()
          WHERE id = $1 AND status = 'staging' AND updated_at < $2
          RETURNING document_id, actor_id, bucket, key, profile,
                    include_history, source_revision, archive_sha256,
                    warnings, updated_at::text AS updated_at_text`,
        [candidate.id, cutoff],
      );
      const row = claimed.rows[0];
      if (row === undefined) {
        // Activation (or another sweeper) won the race; the row is live or
        // already terminal and none of this sweeper's business.
        continue;
      }
      swept += 1;

      try {
        await recordFlowdocTransfer({
          requestId: randomUUID(),
          direction: 'import',
          status: 'failure',
          errorCode: 'StaleImportSwept',
          documentId: row.document_id,
          bucket: row.bucket,
          key: row.key,
          actorId: row.actor_id,
          profile: row.profile,
          includeHistory: row.include_history,
          formatVersion: FLOWDOC_FORMAT_VERSION,
          sourceRevision:
            row.source_revision === null ? null : Number(row.source_revision),
          archiveSha256: row.archive_sha256,
          byteSize: null,
          warnings: row.warnings ?? [],
        });
      } catch (error) {
        operationalError('FlowdocSweepFailed');
      }

      if (row.document_id !== null) {
        if (await cleanupDiscoveredArtifacts(row.document_id)) {
          // The clear is fenced on the claim's captured generation: a
          // zero-row update means the row changed hands and the newer
          // attempt's reference must survive.
          const cleared = await clearFailedImportDocument(
            candidate.id,
            row.document_id,
            row.updated_at_text,
          ).catch((error) => {
            operationalError('FlowdocSweepFailed');
            return false;
          });
          if (!cleared) {
            operationalError('FlowdocSweepFailed');
          }
        }
        // A failed cleanup leaves document_id on the failed row; the retry
        // phase below (this run or a later one) picks it up.
      }
    } catch (error) {
      operationalError('FlowdocSweepFailed');
    }
  }

  // Retry phase: terminal rows that still reference a document are the
  // remnants of a cleanup that could not finish. Re-run the cleanup and
  // clear the reference only on verified success; never re-audited. The
  // clear is fenced on the generation captured below, so a row that a
  // newer attempt adopted (or re-failed) in the meantime keeps its new
  // reference, and the cleanup only ever touches the document captured
  // at select time.
  const pending = await pool.query<{
    id: string;
    document_id: string;
    updated_at_text: string;
  }>(
    `SELECT id, document_id, updated_at::text AS updated_at_text
       FROM flowdoc_imports
      WHERE status = 'failed' AND document_id IS NOT NULL
        AND ($1::text[] IS NULL OR id = ANY($1::text[]))`,
    [scope],
  );
  for (const row of pending.rows) {
    try {
      if (await cleanupDiscoveredArtifacts(row.document_id)) {
        const cleared = await clearFailedImportDocument(
          row.id,
          row.document_id,
          row.updated_at_text,
        );
        if (!cleared) {
          operationalError('FlowdocSweepFailed');
        }
      }
    } catch (error) {
      operationalError('FlowdocSweepFailed');
    }
  }

  return swept;
}

/**
 * Start the import janitor: one sweep immediately, then a sweep every
 * `intervalMs` (default 15 minutes) on an unref'd timer so it never keeps
 * the process alive. Sweep failures are logged, never thrown. Returns a
 * stop function.
 */
export function startFlowdocImportJanitor(
  intervalMs: number = FLOWDOC_IMPORT_SWEEP_INTERVAL_MS,
): () => void {
  const runSweep = (): void => {
    void sweepStaleImports().catch((error) => {
      operationalError('FlowdocSweepFailed');
    });
  };
  runSweep();
  const timer = setInterval(runSweep, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
