import {randomUUID} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';
import cors from 'cors';
import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {
  AssetNotFoundError,
  AssetTooLargeError,
  deleteAsset,
  readAsset,
  UnsupportedImageError,
  uploadAsset,
} from './assets.js';
import {getAsset} from './assets-db.js';
import type {AssetVariantName} from './assets-types.js';
import {
  addCommentReply,
  createCommentThread,
  deleteCommentThread,
  listCommentThreads,
  setCommentResolved,
} from './comments-db.js';
import {
  getAuthMode,
  isDocumentRole,
  requireCollectionAccess,
  requireDocumentAccess,
  type DocumentRole,
} from './auth.js';
import {signDevToken} from './auth-dev.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  getDocument,
  getDocumentLocation,
  listDocuments,
  pool,
  renameDocument,
} from './db.js';
import {validateBucketName, validateTokenPrefix} from './scope.js';
import {mountApiDocs} from './docs.js';
import {env} from './env.js';
import {getVersion, listVersions} from './history-db.js';
import type {HistoryRecorder} from './history.js';
import {
  deleteBlock,
  exportDocumentMarkdown,
  importDocumentMarkdown,
  insertBlocks,
  listBlocks,
  markdownFromYState,
  readBlockMarkdown,
  replaceBlockMarkdown,
  restoreDocumentFromJSON,
} from './markdown.js';
import {createInitialState, readStateAsJSON} from './seed.js';
import {deleteTranslation, getTranslation, listTranslations} from './translation-db.js';
import {translateDocument} from './translation.js';
import {HttpError} from './types.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LANGUAGE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

function isBodyTooLarge(error: unknown): boolean {
  const candidate = error as {status?: number; type?: string};
  return (
    candidate?.status === 413 || candidate?.type === 'entity.too.large'
  );
}

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string') {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return value;
}

function requireVersionId(value: string): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'Invalid version id');
  }
  return id;
}

function requireUuid(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new HttpError(400, 'Invalid document id');
  }
  return id;
}

function requireAssetId(id: string): string {
  if (!UUID_RE.test(id)) {
    throw new HttpError(400, 'Invalid asset id');
  }
  return id;
}

const ASSET_VARIANTS = new Set<AssetVariantName>(['thumb', 'medium', 'full']);

function readAssetVariant(value: unknown): AssetVariantName {
  if (value === undefined) {
    return 'full';
  }
  if (typeof value !== 'string' || !ASSET_VARIANTS.has(value as AssetVariantName)) {
    throw new HttpError(400, 'variant must be one of thumb, medium, full');
  }
  return value as AssetVariantName;
}

function requireLanguage(value: string): string {
  if (!LANGUAGE_RE.test(value)) {
    throw new HttpError(400, 'Invalid language');
  }
  return value;
}

function readSourceLanguage(value: unknown): string {
  if (value === undefined) {
    return 'en';
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'sourceLanguage must be a string');
  }
  return requireLanguage(value);
}

function readTitle(value: unknown, fallback = 'Untitled document'): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'title must be a string');
  }
  const title = value.trim();
  if (title.length < 1 || title.length > 200) {
    throw new HttpError(400, 'title must be 1-200 characters');
  }
  return title;
}

function readMarkdown(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, 'markdown must be a string');
  }
  return value;
}

function readOptionalBlockId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'afterBlockId must be a string');
  }
  return value;
}

function readCommentText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length === 0 || text.length > max) {
    throw new HttpError(400, `${field} must be 1-${max} characters`);
  }
  return text;
}

/** Image threads may omit or send an empty quote; text threads may not. */
function readOptionalCommentText(
  value: unknown,
  field: string,
  max: number,
): string {
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length > max) {
    throw new HttpError(400, `${field} must be at most ${max} characters`);
  }
  return text;
}

type ImageAnchorInput = {
  assetId: string;
  x: number;
  y: number;
};

function readCoordinate(value: unknown, field: 'x' | 'y'): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  ) {
    throw new HttpError(
      400,
      `${field} must be a finite number between 0 and 1`,
    );
  }
  return value;
}

/**
 * All three fields must appear together. Returns `undefined` for a legacy
 * text thread.
 */
function readImageAnchor(body: {
  assetId?: unknown;
  x?: unknown;
  y?: unknown;
} | undefined): ImageAnchorInput | undefined {
  const hasAssetId = body?.assetId !== undefined;
  const hasX = body?.x !== undefined;
  const hasY = body?.y !== undefined;
  if (!hasAssetId && !hasX && !hasY) {
    return undefined;
  }
  if (!hasAssetId || !hasX || !hasY) {
    throw new HttpError(400, 'assetId, x, and y must be supplied together');
  }
  if (typeof body?.assetId !== 'string') {
    throw new HttpError(400, 'Invalid asset id');
  }
  return {
    assetId: requireAssetId(body.assetId),
    x: readCoordinate(body.x, 'x'),
    y: readCoordinate(body.y, 'y'),
  };
}

function readCommentId(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return randomUUID();
  }
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(value)
  ) {
    throw new HttpError(400, 'Invalid comment id');
  }
  return value;
}

function requireCommentId(value: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, 'Invalid comment id');
  }
  return value;
}

function readDocumentRole(value: unknown): DocumentRole {
  if (!isDocumentRole(value)) {
    throw new HttpError(
      400,
      'role must be one of viewer, commenter, editor, owner',
    );
  }
  return value;
}

function readOptionalName(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(400, 'name must be a string');
  }
  const name = value.trim();
  if (name === '' || name.length > 80) {
    throw new HttpError(400, 'name must be 1-80 characters');
  }
  return name;
}

export function createApi(
  hocuspocus: Hocuspocus,
  history: HistoryRecorder,
): express.Express {
  const app = express();
  app.use(
    cors({
      origin: env.CORS_ORIGIN,
      credentials: false,
    }),
  );
  app.use(express.json({limit: '1mb'}));
  mountApiDocs(app);

  app.get(
    '/api/health',
    asyncRoute(async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ok: true});
    }),
  );

  app.get(
    '/api/auth/config',
    asyncRoute(async (_req, res) => {
      // Public, non-secret configuration used by the sandbox to decide
      // whether it should request a dev token.
      res.json({mode: getAuthMode()});
    }),
  );

  if (getAuthMode() === 'dev') {
    app.post(
      '/api/dev/token',
      asyncRoute(async (req, res) => {
        const role = readDocumentRole(req.body?.role);
        const name = readOptionalName(req.body?.name);
        const hasDocument = req.body?.documentId !== undefined;
        const hasScope =
          req.body?.bucket !== undefined || req.body?.prefix !== undefined;
        if (hasDocument && hasScope) {
          throw new HttpError(
            400,
            'Provide either documentId or bucket/prefix, not both',
          );
        }

        if (hasDocument) {
          const documentId = requireUuid(req.body.documentId);
          const location = await getDocumentLocation(documentId);
          if (location === null) {
            throw new HttpError(404, 'Document not found', 'NoSuchKey');
          }
          const slash = location.key.lastIndexOf('/');
          const prefix = slash === -1 ? '' : location.key.slice(0, slash + 1);
          const token = await signDevToken({
            bucket: location.bucket,
            documentId,
            name,
            prefix,
            role,
          });
          res.json({token});
          return;
        }

        if (req.body?.bucket === undefined) {
          throw new HttpError(
            400,
            'Provide documentId or bucket/prefix',
          );
        }
        const bucket = validateBucketName(req.body.bucket);
        const prefix = validateTokenPrefix(req.body?.prefix ?? '');
        const token = await signDevToken({bucket, name, prefix, role});
        res.json({token});
      }),
    );
  }

  if (!env.AUTH_DISABLE_COLLECTION_ROUTES) {
    app.get(
      '/api/documents',
      asyncRoute(async (req, res) => {
        await requireCollectionAccess(req);
        res.json({documents: await listDocuments()});
      }),
    );

    app.post(
      '/api/documents',
      asyncRoute(async (req, res) => {
        const title = readTitle(req.body?.title);
        const id = randomUUID();
        const actor = await requireCollectionAccess(req);
        const state = createInitialState();
        const document = await createDocumentRecord(
          id,
          'default',
          id,
          title,
          state,
        );
        await history.recordCreated(id, state, actor);
        res.status(201).json(document);
      }),
    );
  }

  app.get(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const document = await getDocument(id);
      if (!document) {
        throw new HttpError(404, 'Document not found');
      }
      res.json(document);
    }),
  );

  app.patch(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'owner');
      if (typeof req.body?.title !== 'string') {
        throw new HttpError(400, 'title is required');
      }
      const title = readTitle(req.body.title);
      const document = await renameDocument(id, title);
      if (!document) {
        throw new HttpError(404, 'Document not found');
      }
      res.json(document);
    }),
  );

  app.delete(
    '/api/documents/:id',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'owner');
      hocuspocus.closeConnections(id);
      const deleted = await deleteDocumentRecord(id);
      if (!deleted) {
        throw new HttpError(404, 'Document not found');
      }
      res.status(204).end();
    }),
  );

  app.post(
    '/api/documents/:id/assets',
    express.raw({type: '*/*', limit: env.ASSET_MAX_BYTES}),
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      if (!Buffer.isBuffer(req.body)) {
        throw new UnsupportedImageError('Image body is required');
      }
      const asset = await uploadAsset(id, req.body, claims.actor.id);
      res.status(201).json({asset});
    }),
  );

  app.get(
    '/api/documents/:id/assets/:assetId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      await requireDocumentAccess(req, id, 'read');
      const variant = readAssetVariant(req.query.variant);
      const asset = await readAsset(id, assetId, variant);
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Content-Length', String(asset.bytes.length));
      res.setHeader('ETag', `"${asset.sha256}"`);
      res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.status(200).end(asset.bytes);
    }),
  );

  app.delete(
    '/api/documents/:id/assets/:assetId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const assetId = requireAssetId(pathParam(req, 'assetId'));
      await requireDocumentAccess(req, id, 'write');
      await deleteAsset(id, assetId);
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/markdown',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({markdown: await exportDocumentMarkdown(hocuspocus, id)});
    }),
  );

  app.put(
    '/api/documents/:id/markdown',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      await importDocumentMarkdown(
        hocuspocus,
        id,
        readMarkdown(req.body?.markdown),
        claims.actor,
      );
      res.json({ok: true});
    }),
  );

  app.get(
    '/api/documents/:id/blocks',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({blocks: await listBlocks(hocuspocus, id)});
    }),
  );

  app.get(
    '/api/documents/:id/blocks/:blockId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const blocks = await listBlocks(hocuspocus, id);
      const block = blocks.find((candidate) => candidate.id === pathParam(req, 'blockId'));
      if (!block) {
        throw new HttpError(404, 'Block not found');
      }
      res.json({block});
    }),
  );

  app.get(
    '/api/documents/:id/blocks/:blockId/markdown',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({
        blockId: pathParam(req, 'blockId'),
        markdown: await readBlockMarkdown(hocuspocus, id, pathParam(req, 'blockId')),
      });
    }),
  );

  app.put(
    '/api/documents/:id/blocks/:blockId/markdown',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      const blockId = pathParam(req, 'blockId');
      await replaceBlockMarkdown(
        hocuspocus,
        id,
        blockId,
        readMarkdown(req.body?.markdown),
        claims.actor,
      );
      res.json({blockId});
    }),
  );

  app.post(
    '/api/documents/:id/blocks',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      const result = await insertBlocks(
        hocuspocus,
        id,
        readMarkdown(req.body?.markdown),
        readOptionalBlockId(req.body?.afterBlockId),
        claims.actor,
      );
      res.status(201).json(result);
    }),
  );

  app.delete(
    '/api/documents/:id/blocks/:blockId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      await deleteBlock(
        hocuspocus,
        id,
        pathParam(req, 'blockId'),
        claims.actor,
      );
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/translations',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({translations: await listTranslations(id)});
    }),
  );

  app.get(
    '/api/documents/:id/translations/:language',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      await requireDocumentAccess(req, id, 'read');
      const translation = await getTranslation(id, language);
      if (!translation) {
        throw new HttpError(404, 'Translation not found');
      }
      res.json({translation});
    }),
  );

  app.post(
    '/api/documents/:id/translations/:language',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      const sourceLanguage = readSourceLanguage(req.body?.sourceLanguage);
      await requireDocumentAccess(req, id, 'write');
      res.json({
        translation: await translateDocument(
          hocuspocus,
          id,
          language,
          sourceLanguage,
        ),
      });
    }),
  );

  app.delete(
    '/api/documents/:id/translations/:language',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const language = requireLanguage(pathParam(req, 'language'));
      await requireDocumentAccess(req, id, 'write');
      await deleteTranslation(id, language);
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/comments',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      res.json({threads: await listCommentThreads(id)});
    }),
  );

  app.post(
    '/api/documents/:id/comments',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'comment');
      const anchor = readImageAnchor(req.body);
      // Image threads may omit the quote; text threads still require one.
      const quote = anchor
        ? readOptionalCommentText(req.body?.quote, 'quote', 2000)
        : readCommentText(req.body?.quote, 'quote', 2000);
      if (anchor) {
        // Scoped to the document and excludes soft-deleted assets, so a
        // cross-document or missing asset is not observable.
        const asset = await getAsset(id, anchor.assetId);
        if (!asset) {
          throw new HttpError(404, 'Asset not found');
        }
      }
      const thread = await createCommentThread(id, {
        id: readCommentId(req.body?.id),
        quote,
        body: readCommentText(req.body?.body, 'body', 5000),
        author: claims.actor,
        ...(anchor ?? {}),
      });
      res.status(201).json({thread});
    }),
  );

  app.post(
    '/api/documents/:id/comments/:threadId/replies',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'comment');
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      const thread = await addCommentReply(id, threadId, {
        id: randomUUID(),
        body: readCommentText(req.body?.body, 'body', 5000),
        author: claims.actor,
      });
      if (!thread) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.status(201).json({thread});
    }),
  );

  app.patch(
    '/api/documents/:id/comments/:threadId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'comment');
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      if (typeof req.body?.resolved !== 'boolean') {
        throw new HttpError(400, 'resolved must be a boolean');
      }
      const thread = await setCommentResolved(
        id,
        threadId,
        req.body.resolved,
      );
      if (!thread) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.json({thread});
    }),
  );

  app.delete(
    '/api/documents/:id/comments/:threadId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'comment');
      const threadId = requireCommentId(pathParam(req, 'threadId'));
      const deleted = await deleteCommentThread(id, threadId);
      if (!deleted) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.status(204).end();
    }),
  );

  app.get(
    '/api/documents/:id/history',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const rawLimit = req.query.limit;
      const limit =
        typeof rawLimit === 'string' ? Number(rawLimit) : undefined;
      res.json({
        versions: await listVersions(
          id,
          Number.isInteger(limit) && limit && limit > 0 ? limit : 100,
        ),
      });
    }),
  );

  app.get(
    '/api/documents/:id/history/:versionId',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      await requireDocumentAccess(req, id, 'read');
      const version = await getVersion(
        id,
        requireVersionId(pathParam(req, 'versionId')),
      );
      if (!version) {
        throw new HttpError(404, 'Version not found');
      }
      res.json({
        version: {
          ...version,
          state: undefined,
          markdown: markdownFromYState(version.state),
        },
      });
    }),
  );

  app.post(
    '/api/documents/:id/history/:versionId/restore',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, id, 'write');
      const actor = claims.actor;
      const version = await getVersion(
        id,
        requireVersionId(pathParam(req, 'versionId')),
      );
      if (!version) {
        throw new HttpError(404, 'Version not found');
      }
      const restoredState = await restoreDocumentFromJSON(
        hocuspocus,
        id,
        readStateAsJSON(version.state),
        actor,
      );
      await history.recordSnapshot(
        id,
        restoredState,
        actor,
        `Restored version from ${new Date(version.createdAt).toLocaleString()}`,
      );
      res.json({ok: true});
    }),
  );

  app.use(
    (
      error: unknown,
      _req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          ...(error.code === undefined ? {} : {code: error.code}),
        });
        return;
      }
      if (isBodyTooLarge(error)) {
        res.status(413).json({error: 'Asset exceeds the size limit'});
        return;
      }
      if (error instanceof AssetTooLargeError) {
        res.status(413).json({error: error.message});
        return;
      }
      if (error instanceof UnsupportedImageError) {
        res.status(415).json({error: 'Unsupported or malformed image'});
        return;
      }
      if (error instanceof AssetNotFoundError) {
        res.status(404).json({error: 'Asset not found'});
        return;
      }
      console.error(error);
      res.status(500).json({error: 'Internal server error'});
    },
  );

  return app;
}
