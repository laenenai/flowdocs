import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  CollabApiClient,
  type BlockSummary,
  type DocumentSummary,
  type LocalizedText,
  type TemplateSummary,
  type TranslationSnapshot,
  type TreeRequirementBlock,
  type TreeRequirements,
  type TreeSectionRequirement,
} from './api.js';

export function formatTreeRequirementBlock(block: TreeRequirementBlock): string {
  const lock = block.readonly
    ? ` readonly=${block.readonly} locked=${block.locked}${block.canUnlock ? ' unlock available' : ''}`
    : '';
  const checks =
    block.checks.length === 0
      ? ''
      : ` checks=${block.checks
          .map((check) => `${check.id}:${check.status}`)
          .join(',')}`;
  return `- ${block.blockId} key=${block.blockKey} [${block.blockType}] required=${block.required} present=${block.present} digest=${block.digest}${lock}${checks}`;
}

export function formatTreeSection(section: TreeSectionRequirement): string {
  const lines = [
    `- ${section.nodeId} (${section.sectionTypeKey}) state=${section.state} review=${section.review} blocks=${section.blocks.length} requiredMet=${section.requiredMet} blockingChecksPass=${section.blockingChecksPass}`,
  ];
  for (const block of section.blocks) lines.push(`  ${formatTreeRequirementBlock(block)}`);
  for (const check of section.checks) {
    lines.push(
      `  check ${check.id} ${check.status} (${check.severity}) block=${check.blockId}: ${check.message}`,
    );
  }
  return lines.join('\n');
}

export function formatTreeRequirements(requirements: TreeRequirements): string {
  const lines = [
    `document: ${requirements.documentId}`,
    `tree version: ${requirements.treeVersion}`,
    `state: ${requirements.state}`,
    `template: ${requirements.template === null ? '(none)' : `${requirements.template.id}@${requirements.template.version}`}`,
    `required: ${requirements.summary.requiredAccepted}/${requirements.summary.requiredTotal} accepted, blocking failures=${requirements.summary.blockingFailures}`,
    `allowed actions: ${requirements.allowedActions.length === 0 ? '(none)' : requirements.allowedActions.join(', ')}`,
  ];
  if (requirements.sections.length === 0) {
    lines.push('sections: (none)');
  } else {
    lines.push('sections:');
    for (const section of requirements.sections) {
      lines.push(formatTreeSection(section));
    }
  }
  const failing = requirements.sections.flatMap((section) =>
    section.checks.filter(
      (check) => check.severity === 'blocking' && check.status !== 'pass',
    ),
  );
  if (failing.length > 0) {
    lines.push('failing blocking checks:');
    for (const check of failing) {
      lines.push(`- ${check.id} ${check.status} block=${check.blockId}: ${check.message}`);
    }
  }
  if (requirements.latestEvent !== null) {
    lines.push(
      `latest event: ${requirements.latestEvent.transition} by ${requirements.latestEvent.actorName}${requirements.latestEvent.reason === null ? '' : `: ${requirements.latestEvent.reason}`}`,
    );
  }
  return lines.join('\n');
}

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

  function labelText(value: LocalizedText): string {
    if (typeof value === 'string') {
      return value;
    }
    return value.en ?? value.ar ?? JSON.stringify(value);
  }

  function formatTemplate(template: TemplateSummary): string {
    return `- ${template.id}@${template.version} [${template.scope}] ${labelText(template.label)} (required ${template.requiredCount}, optional ${template.optionalCount})`;
  }

  const bucketSchema = z
    .string()
    .min(3)
    .max(63)
    .optional()
    .describe(
      'Bucket name. Defaults to COLLAB_BUCKET, or the only visible bucket.',
    );

  const templateIdSchema = z
    .string()
    .min(1)
    .max(128)
    .describe(
      'Template id, as returned by list_templates. Templates are visible to the caller bucket plus deployment scope.',
    );

  const nodeIdSchema = z
    .string()
    .min(1)
    .describe('Tree section node id from get_tree_requirements.');

  const expectedDigestSchema = z
    .string()
    .min(1)
    .describe('The current submission/acceptance digest from get_tree_requirements.');

  const optionalReasonSchema = z
    .string()
    .min(1)
    .optional()
    .describe('Optional audit note recorded with the decision.');

  const requiredReasonSchema = z
    .string()
    .min(1)
    .describe('Reason recorded with the decision; required.');

  const templateVersionSchema = z
    .string()
    .min(1)
    .max(64)
    .describe('Template version, as returned by list_templates.');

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
      description: `Create a document from the default blank tree (flowdoc/blank-tree). Untemplated document creation is no longer supported. If key is omitted, the server generates prefix + slug(title); creating at an existing key returns a conflict. ${GUIDANCE}`,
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

  server.registerTool(
    'list_templates',
    {
      description: `List the published tree templates visible to this token: the caller bucket plus deployment-wide templates. Templates supply the section tree, required blocks, checks, and review policy. ${GUIDANCE}`,
      inputSchema: {},
    },
    async () => {
      const templates = await api.listTreeTemplates();

      if (templates.length === 0) {
        return text(
          `No published templates are visible to this token.\n\nJSON:\n[]`,
        );
      }

      return text(
        `${templates.length} published template(s):\n\n${templates
          .map(formatTemplate)
          .join('\n')}\n\nJSON:\n${JSON.stringify(templates, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'create_tree',
    {
      description: `Create a tree document from a published tree template. Omit templateId/templateVersion to use the blank tree (flowdoc/blank-tree@1.0.0). The server seeds the section structure, content documents, block rows, ACL, and review policy. ${GUIDANCE}`,
      inputSchema: {
        bucket: bucketSchema,
        title: z.string().min(1).max(200).describe('Tree title.'),
        templateId: templateIdSchema
          .default('flowdoc/blank-tree')
          .describe('Published tree template id; defaults to flowdoc/blank-tree.'),
        templateVersion: templateVersionSchema
          .default('1.0.0')
          .describe('Exact tree template version; defaults to 1.0.0.'),
      },
    },
    async ({ bucket, title, templateId, templateVersion }) => {
      const document = await api.createTree({
        ...(bucket === undefined ? {} : {bucket}),
        title,
        templateId,
        templateVersion,
      });
      return text(`${formatDocument(document)}\n\nJSON:\n${JSON.stringify(document, null, 2)}`);
    },
  );

  server.registerTool(
    'get_tree_requirements',
    {
      description: `Read the tree requirements projection: tree state, visible sections with per-block digests/readonly/locked/canUnlock, checks, sign-offs, allowed actions, and the latest scoped event. Use block and section digests with the section review tools. Authorized trees with no reviewable sections return an empty draft projection. ${GUIDANCE}`,
      inputSchema: {documentId: documentIdSchema},
    },
    async ({ documentId }) => {
      const requirements = await api.getTreeRequirements(documentId);
      return text(`${formatTreeRequirements(requirements)}\n\nJSON:\n${JSON.stringify(requirements, null, 2)}`);
    },
  );

  server.registerTool(
    'submit_tree_section',
    {
      description: `Submit one tree section for review. Requires effective write on the section and the current section digest from get_tree_requirements. Submitted or accepted sections cannot be submitted again. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        nodeId: nodeIdSchema,
        expectedDigest: expectedDigestSchema,
      },
    },
    async ({ documentId, nodeId, expectedDigest }) => {
      const section = await api.submitTreeSection(documentId, nodeId, expectedDigest);
      return text(`${formatTreeSection(section)}\n\nJSON:\n${JSON.stringify(section, null, 2)}`);
    },
  );

  server.registerTool(
    'accept_tree_section',
    {
      description: `Accept a submitted tree section at its immutable submission digest. Requires review capability; the submitter and last editor cannot self-approve. A stale submission returns SectionSubmissionStale or SectionSubmissionMissing. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        nodeId: nodeIdSchema,
        expectedDigest: expectedDigestSchema,
        reason: optionalReasonSchema,
      },
    },
    async ({ documentId, nodeId, expectedDigest, reason }) => {
      const section = await api.acceptTreeSection(documentId, nodeId, expectedDigest, reason);
      return text(`${formatTreeSection(section)}\n\nJSON:\n${JSON.stringify(section, null, 2)}`);
    },
  );

  server.registerTool(
    'return_tree_section',
    {
      description: `Return a submitted tree section to its author. Requires review capability, the current submission digest, and a reason. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        nodeId: nodeIdSchema,
        expectedDigest: expectedDigestSchema,
        reason: requiredReasonSchema,
      },
    },
    async ({ documentId, nodeId, expectedDigest, reason }) => {
      const section = await api.returnTreeSection(documentId, nodeId, expectedDigest, reason);
      return text(`${formatTreeSection(section)}\n\nJSON:\n${JSON.stringify(section, null, 2)}`);
    },
  );

  server.registerTool(
    'reopen_tree_section',
    {
      description: `Reopen an accepted tree section for another review round. Requires review capability and a reason; the reopen is audited and invalidates tree acceptance. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        nodeId: nodeIdSchema,
        reason: requiredReasonSchema,
      },
    },
    async ({ documentId, nodeId, reason }) => {
      const section = await api.reopenTreeSection(documentId, nodeId, reason);
      return text(`${formatTreeSection(section)}\n\nJSON:\n${JSON.stringify(section, null, 2)}`);
    },
  );

  server.registerTool(
    'set_tree_block_lock',
    {
      description: `Lock or unlock a protected tree section block. Locking requires edit authority; unlocking requires manage_tree or a role named in the section type lockOverrideRoles. The response includes canUnlock and refreshed section state; a state change invalidates acceptance and records an audit event. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        nodeId: nodeIdSchema,
        blockId: blockIdSchema,
        locked: z.boolean().describe('False unlocks the block; true re-locks it.'),
        reason: optionalReasonSchema,
      },
    },
    async ({ documentId, nodeId, blockId, locked, reason }) => {
      const section = await api.setTreeBlockLock(documentId, nodeId, blockId, locked, reason);
      return text(`${formatTreeSection(section)}\n\nJSON:\n${JSON.stringify(section, null, 2)}`);
    },
  );

  return server;
}
