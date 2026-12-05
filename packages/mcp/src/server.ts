import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  CollabApiClient,
  type BlockSummary,
  type DocumentSummary,
  type TranslationSnapshot,
} from './api.js';

/**
 * Build the MCP server without binding a transport. The stdio entry point
 * connects it; tests and the docs generator introspect it over an in-memory
 * transport so the published tool reference always matches what hosts see.
 */
export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'lexical-collab-mcp',
    version: '0.1.0',
  });

  const api = new CollabApiClient();

  const GUIDANCE =
    'Block ids are stable across edits, so prefer block-level edits over whole-document replacement. Markdown is CommonMark + GFM (tables, task lists, and strikethrough are supported).';

  const documentIdSchema = z
    .string()
    .min(1)
    .describe('Document id, as returned by list_documents or create_document.');

  const blockIdSchema = z
    .string()
    .min(1)
    .describe('Stable block id, as returned by list_blocks or insert_blocks.');

  const languageSchema = z
    .string()
    .regex(
      /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/,
      'Use a short BCP 47 language tag such as "ar", "fr", or "pt-BR".',
    )
    .describe('Target language tag such as "ar", "fr", or "pt-BR".');

  const sourceLanguageSchema = z
    .string()
    .regex(
      /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/,
      'Use a short BCP 47 language tag such as "en", "fr", or "pt-BR".',
    )
    .optional()
    .describe(
      'Language of the source document. Defaults to "en" on the server.',
    );

  function text(message: string) {
    return { content: [{ type: 'text' as const, text: message }] };
  }

  function formatDocument(document: DocumentSummary): string {
    return [
      `${document.title} (id: ${document.id})`,
      `address: ${document.address}`,
      `created: ${document.createdAt}`,
      `updated: ${document.updatedAt}`,
    ].join('\n');
  }

  function formatBlocks(blocks: BlockSummary[]): string {
    return blocks
      .map(
        (block) =>
          `index ${block.index}: type=${block.type} id=${block.id} text=${JSON.stringify(block.text)}`,
      )
      .join('\n');
  }

  function formatTranslation(snapshot: TranslationSnapshot): string {
    return [
      `document: ${snapshot.documentId}`,
      `language: ${snapshot.language}`,
      `provider: ${snapshot.provider}`,
      `updated: ${snapshot.updatedAt}`,
      `source hash: ${snapshot.sourceHash}`,
      `segments: ${snapshot.segments.length}`,
    ].join('\n');
  }

  function formatTranslationSegments(
    segments: TranslationSnapshot['segments'],
  ): string {
    return segments
      .map(
        (segment) =>
          `block ${segment.blockId}: ${JSON.stringify(segment.markdown)}`,
      )
      .join('\n');
  }

  const bucketSchema = z
    .string()
    .min(3)
    .max(63)
    .optional()
    .describe(
      'Bucket name. Defaults to COLLAB_BUCKET, or the only visible bucket.',
    );

  server.registerTool(
    'list_buckets',
    {
      description: `List the buckets this token can see. Use this to discover a bucket before calling bucket-scoped tools when COLLAB_BUCKET is unset. ${GUIDANCE}`,
      inputSchema: {},
    },
    async () => {
      const buckets = await api.listBuckets();
      return text(
        `${buckets.length} bucket(s):\n\n${buckets
          .map((bucket) => `- ${bucket.name}${bucket.displayName ? ` (${bucket.displayName})` : ''}`)
          .join('\n')}\n\nJSON:\n${JSON.stringify(buckets, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'list_documents',
    {
      description: `List documents in a bucket with S3-style prefix, delimiter, and continuation paging. Returns a human-readable summary plus the raw JSON. ${GUIDANCE}`,
      inputSchema: {
        bucket: bucketSchema,
        prefix: z
          .string()
          .optional()
          .describe('Key prefix filter inside the token scope.'),
        delimiter: z
          .enum(['/'])
          .optional()
          .describe('Group deeper keys into commonPrefixes.'),
        maxKeys: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Maximum documents plus common prefixes to return.'),
        continuationToken: z
          .string()
          .optional()
          .describe('Opaque token from a previous truncated page.'),
      },
    },
    async ({ bucket, prefix, delimiter, maxKeys, continuationToken }) => {
      const page = await api.listDocuments({
        ...(bucket === undefined ? {} : {bucket}),
        ...(prefix === undefined ? {} : {prefix}),
        ...(delimiter === undefined ? {} : {delimiter}),
        ...(maxKeys === undefined ? {} : {maxKeys}),
        ...(continuationToken === undefined ? {} : {continuationToken}),
      });
      const documents = page.documents;

      if (documents.length === 0 && page.commonPrefixes.length === 0) {
        return text(
          `No documents found in bucket ${page.bucket} under prefix "${page.prefix}". Use create_document to create one.\n\nJSON:\n${JSON.stringify(page, null, 2)}`,
        );
      }

      const lines = documents.map(
        (document, index) =>
          `${index + 1}. ${document.title}\n   address: ${document.address}\n   id: ${document.id}\n   updated: ${document.updatedAt}`,
      );
      const prefixes =
        page.commonPrefixes.length === 0
          ? ''
          : `\n\nCommon prefixes:\n${page.commonPrefixes.map((value) => `- ${value}`).join('\n')}`;
      const next =
        page.nextContinuationToken === undefined
          ? ''
          : `\n\nMore results: continuationToken=${page.nextContinuationToken}`;

      return text(
        `${documents.length} document(s) in ${page.bucket} under "${page.prefix}":\n\n${lines.join('\n')}${prefixes}${next}\n\nJSON:\n${JSON.stringify(page, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'create_document',
    {
      description: `Create a new empty document at a key. If key is omitted, the server generates prefix + slug(title); creating at an existing key returns a conflict. ${GUIDANCE}`,
      inputSchema: {
        bucket: bucketSchema,
        title: z
          .string()
          .min(1)
          .optional()
          .describe('Optional title for the new document.'),
        key: z
          .string()
          .optional()
          .describe('Optional document key inside the token prefix.'),
      },
    },
    async ({ bucket, title, key }) => {
      const document = await api.createDocument({
        ...(bucket === undefined ? {} : {bucket}),
        ...(title === undefined ? {} : {title}),
        ...(key === undefined ? {} : {key}),
      });

      return text(
        `Created document "${document.title}" at ${document.address} (id: ${document.id}).\n\nJSON:\n${JSON.stringify(document, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'get_document',
    {
      description: `Fetch a document's metadata (title and timestamps) by id. Returns a human-readable summary plus the raw JSON. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
      },
    },
    async ({ documentId }) => {
      const document = await api.getDocument(documentId);

      return text(
        `${formatDocument(document)}\n\nJSON:\n${JSON.stringify(document, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'rename_document',
    {
      description: `Rename a document. Only the title changes; its content and block ids are unaffected. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        title: z.string().min(1).describe('New document title.'),
      },
    },
    async ({ documentId, title }) => {
      const document = await api.renameDocument(documentId, title);

      return text(`Renamed document ${document.id} to "${document.title}".`);
    },
  );

  server.registerTool(
    'read_document',
    {
      description: `Read an entire document as Markdown. Prefer read_block for targeted inspection when you already know the block ids. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
      },
    },
    async ({ documentId }) => {
      const markdown = await api.readDocument(documentId);
      return text(markdown);
    },
  );

  server.registerTool(
    'replace_document',
    {
      description: `Replace the ENTIRE contents of a document with Markdown. This is destructive to all existing blocks; prefer block-level edits whenever possible. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        markdown: z
          .string()
          .describe('New Markdown content that replaces the whole document.'),
      },
    },
    async ({ documentId, markdown }) => {
      await api.replaceDocument(documentId, markdown);

      return text(
        `Replaced the entire contents of document ${documentId} with ${markdown.length} character(s) of Markdown.`,
      );
    },
  );

  server.registerTool(
    'list_blocks',
    {
      description: `List a document's top-level blocks with their stable ids, indexes, types, and plain-text previews. Use this before editing blocks to discover ids. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
      },
    },
    async ({ documentId }) => {
      const blocks = await api.listBlocks(documentId);

      if (blocks.length === 0) {
        return text(
          `Document ${documentId} has no blocks.\n\nJSON:\n[]`,
        );
      }

      return text(
        `Document ${documentId} has ${blocks.length} top-level block(s):\n\n${formatBlocks(blocks)}\n\nJSON:\n${JSON.stringify(blocks, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'read_block',
    {
      description: `Read a single block as Markdown. Block ids are stable, so this is the preferred way to inspect one part of a document. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        blockId: blockIdSchema,
      },
    },
    async ({ documentId, blockId }) => {
      const block = await api.readBlock(documentId, blockId);
      return text(block.markdown);
    },
  );

  server.registerTool(
    'insert_blocks',
    {
      description: `Insert Markdown as one or more new top-level blocks. Omit afterBlockId to append the new blocks to the end of the document. Returns the new block ids. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        markdown: z.string().describe('Markdown to insert.'),
        afterBlockId: blockIdSchema
          .optional()
          .describe(
            'Insert after this block id. Omit to append to the end of the document.',
          ),
      },
    },
    async ({ documentId, markdown, afterBlockId }) => {
      const result = await api.insertBlocks(
        documentId,
        markdown,
        afterBlockId,
      );
      const location = afterBlockId
        ? `after block ${afterBlockId}`
        : 'at the end of the document';
      const ids =
        result.blockIds.length > 0 ? result.blockIds.join(', ') : '(none)';

      return text(
        `Inserted ${result.inserted} block(s) into document ${documentId} ${location}. New block ids: ${ids}.`,
      );
    },
  );

  server.registerTool(
    'replace_block',
    {
      description: `Replace one block's Markdown content in place. The block keeps its position; if the Markdown produces multiple blocks, the old block is replaced by all of them. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        blockId: blockIdSchema,
        markdown: z.string().describe('New Markdown content for the block.'),
      },
    },
    async ({ documentId, blockId, markdown }) => {
      const result = await api.replaceBlock(documentId, blockId, markdown);
      const affectedId = result.blockId ?? blockId;

      return text(
        `Replaced block ${blockId} in document ${documentId}. Affected block id: ${affectedId}.`,
      );
    },
  );

  server.registerTool(
    'delete_block',
    {
      description: `Delete a single block from a document. Deleting the last remaining block leaves an empty paragraph. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        blockId: blockIdSchema,
      },
    },
    async ({ documentId, blockId }) => {
      await api.deleteBlock(documentId, blockId);

      return text(`Deleted block ${blockId} from document ${documentId}.`);
    },
  );

  server.registerTool(
    'list_translations',
    {
      description: `List the cached translation snapshots for a document, one per target language. Translations are read-only projections of the current blocks; use translate_document to create or refresh one. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
      },
    },
    async ({ documentId }) => {
      const translations = await api.listTranslations(documentId);

      if (translations.length === 0) {
        return text(
          `No cached translations for document ${documentId}. Use translate_document to create one.\n\nJSON:\n[]`,
        );
      }

      const lines = translations.map(
        (translation, index) =>
          `${index + 1}. ${translation.language} (provider: ${translation.provider}, segments: ${translation.segments.length}, updated: ${translation.updatedAt})`,
      );

      return text(
        `${translations.length} cached translation(s) for document ${documentId}:\n\n${lines.join('\n')}\n\nJSON:\n${JSON.stringify(translations, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'get_translation',
    {
      description: `Fetch a cached translation snapshot for one language. Returns a clear "no translation" result instead of an error when none is cached; use translate_document to create one. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        language: languageSchema,
      },
    },
    async ({ documentId, language }) => {
      const translation = await api.getTranslation(documentId, language);

      if (!translation) {
        return text(
          `No translation found for document ${documentId} in language "${language}". Use translate_document to create one.\n\nJSON:\nnull`,
        );
      }

      return text(
        `${formatTranslation(translation)}\n\n${formatTranslationSegments(translation.segments)}\n\nJSON:\n${JSON.stringify(translation, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'translate_document',
    {
      description: `Translate a document into a target language and return the refreshed snapshot. Unchanged blocks are reused from the cache and only changed blocks are sent to the configured provider, so calling this again is cheap when the source has not changed. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        language: languageSchema,
        sourceLanguage: sourceLanguageSchema,
      },
    },
    async ({ documentId, language, sourceLanguage }) => {
      const translation = await api.translateDocument(
        documentId,
        language,
        sourceLanguage,
      );

      return text(
        `Translated document ${documentId} to "${language}" with provider "${translation.provider}". ${translation.segments.length} segment(s).\n\n${formatTranslation(translation)}\n\n${formatTranslationSegments(translation.segments)}\n\nJSON:\n${JSON.stringify(translation, null, 2)}`,
      );
    },
  );

  return server;
}
