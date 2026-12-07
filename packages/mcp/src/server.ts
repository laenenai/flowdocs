import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdtemp,
  open,
  rename,
  rm,
  stat,
  type FileHandle,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import {
  CollabApiClient,
  type BlockSummary,
  type DocumentSummary,
  type FlowdocManifestSummary,
  type LocalizedText,
  type RequirementBlock,
  type RequirementsProjection,
  type Signoff,
  type StatusEvent,
  type TemplateDetail,
  type TemplateSummary,
  type TranslationSnapshot,
} from './api.js';

/**
 * One requirement row for the human-readable tool output. Kept as a pure,
 * exported function so the lock/acceptance wording is testable without an HTTP
 * stub.
 */
export function formatRequirementBlock(
  block: RequirementBlock,
  includeLock: boolean,
): string {
  const key = block.key === null ? '' : ` key=${block.key}`;
  const stale = block.stale ? ' stale' : '';
  const reason =
    block.latestSignoff?.reason === null ||
    block.latestSignoff?.reason === undefined
      ? ''
      : ` reason=${JSON.stringify(block.latestSignoff.reason)}`;
  const lastLock =
    block.lastLockEvent === null
      ? ''
      : ` lastLock=${block.lastLockEvent.action} by ${JSON.stringify(
          block.lastLockEvent.actorName,
        )}${
          block.lastLockEvent.reason === null
            ? ''
            : ` reason=${JSON.stringify(block.lastLockEvent.reason)}`
        }`;
  const lock = includeLock
    ? ` readonly=${block.readonly} locked=${block.locked}${
        block.canUnlock ? ' unlock available' : ''
      }${block.changedSinceAcceptance ? ' changedSinceAcceptance=true' : ''}${lastLock}`
    : '';
  return `- ${block.blockId}${key} [${block.blockType}] ${block.status}${stale} required=${block.required} present=${block.present} digest=${block.digest}${reason}${lock}`;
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

  function formatTemplateDetail(template: TemplateDetail): string {
    const required = template.manifest.blocks.filter(
      (block) => block.required,
    ).length;
    return [
      `${template.templateId}@${template.version} [${template.scope}] ${labelText(template.label)}`,
      `default locale: ${template.manifest.defaultLocale}`,
      `blocks: ${template.manifest.blocks.length} (required ${required}, optional ${template.manifest.blocks.length - required})`,
      `checks: ${template.manifest.checks.length}`,
    ].join('\n');
  }

  function formatSectionCapabilities(
    capabilities: RequirementsProjection['sections'][number]['capabilities'],
  ): string {
    const granted = (
      ['read', 'comment', 'write', 'review'] as const
    ).filter((capability) => capabilities[capability]);
    return granted.length === 0 ? 'none' : granted.join(',');
  }

  function formatRequirements(projection: RequirementsProjection): string {
    const summary = projection.summary;
    const lines = [
      `status: ${projection.status}`,
      `manifest digest: ${projection.manifestDigest}`,
      `digest version: ${projection.digestVersion}`,
      `workflow: ${
        projection.workflow === null
          ? '(none)'
          : `${projection.workflow.id}@${projection.workflow.version} (${projection.workflow.state})`
      }`,
      `template: ${
        projection.template === null
          ? 'none'
          : `${projection.template.id}@${projection.template.version}`
      }`,
      `required: ${summary.requiredMet}/${summary.requiredTotal} present, ${summary.requiredApproved} approved`,
      `blocking comments: ${summary.blockingComments}`,
      `submission requirements met: ${summary.submissionMet ? 'yes' : 'no'}`,
      `allowed actions: ${projection.allowedActions.length === 0 ? '(none)' : projection.allowedActions.join(', ')}`,
      `can manage blocking comments: ${projection.canManageBlockingComments ? 'yes' : 'no'}`,
      `latest signoff: ${
        projection.latestSignoff === null
          ? '(none)'
          : `${projection.latestSignoff.blockId} ${projection.latestSignoff.decision} by ${projection.latestSignoff.reviewerName} (${projection.latestSignoff.createdAt})${
              projection.latestSignoff.reason === null
                ? ''
                : `: ${projection.latestSignoff.reason}`
            }`
      }`,
      `latest status event: ${
        projection.latestStatusEvent === null
          ? '(none)'
          : `${projection.latestStatusEvent.event} by ${projection.latestStatusEvent.actorName} (${projection.latestStatusEvent.createdAt})${
              projection.latestStatusEvent.reason === null
                ? ''
                : `: ${projection.latestStatusEvent.reason}`
            }`
      }`,
    ];
    if (projection.reasons.length > 0) {
      lines.push('reasons:');
      for (const reason of projection.reasons) {
        const remediation =
          reason.remediation === undefined
            ? ''
            : ` remediation=${JSON.stringify(reason.remediation)}`;
        lines.push(
          `- ${reason.code} (${reason.target}): ${reason.message}${remediation}`,
        );
      }
    }
    if (projection.sections.length > 0) {
      lines.push('sections:');
      for (const section of projection.sections) {
        lines.push(
          `- ${labelText(section.label)} (section ${section.key}) ordinal=${section.ordinal} status=${section.status} progress=${section.requiredMet}/${section.requiredTotal} required capabilities=${formatSectionCapabilities(section.capabilities)} canUnlock=${section.canUnlock ? 'yes' : 'no'}`,
        );
        if (section.instructions !== null) {
          lines.push(`  instructions: ${labelText(section.instructions)}`);
        }
        const sectionBlocks = projection.blocks.filter(
          (block) => block.sectionKey === section.key,
        );
        if (sectionBlocks.length === 0) {
          lines.push('  (no blocks)');
        }
        for (const block of sectionBlocks) {
          lines.push(`  ${formatRequirementBlock(block, true)}`);
        }
      }
      const unsectioned = projection.blocks.filter(
        (block) => block.sectionKey === null,
      );
      if (unsectioned.length > 0) {
        lines.push('blocks outside sections:');
        for (const block of unsectioned) {
          lines.push(formatRequirementBlock(block, true));
        }
      }
    } else {
      lines.push('blocks:');
      for (const block of projection.blocks) {
        lines.push(formatRequirementBlock(block, true));
      }
    }
    if (projection.checks.length > 0) {
      lines.push('checks:');
      for (const check of projection.checks) {
        lines.push(
          `- ${check.id} ${check.status} (${check.severity}) block=${check.blockId}: ${check.message}`,
        );
      }
    }
    if (projection.comments.length > 0) {
      lines.push('comments:');
      for (const comment of projection.comments) {
        lines.push(
          `- ${comment.threadId} blocking=${comment.blocking} resolved=${comment.resolved} block=${comment.blockId ?? '(none)'} canManageBlocking=${comment.canManageBlocking}`,
        );
      }
    }
    return lines.join('\n');
  }

  function formatSignoff(signoff: Signoff): string {
    return [
      `decision: ${signoff.decision}`,
      `block: ${signoff.blockId}`,
      `reviewer: ${signoff.reviewerName} (${signoff.reviewerId})`,
      `content digest: ${signoff.contentDigest}`,
      `template version: ${signoff.templateVersion}`,
      `reason: ${signoff.reason ?? '(none)'}`,
      `recorded: ${signoff.createdAt}`,
    ].join('\n');
  }

  function formatStatusEvent(event: StatusEvent): string {
    return [
      `event: ${event.event}`,
      `document: ${event.documentId}`,
      `actor: ${event.actorName} (${event.actorId})`,
      `manifest digest: ${event.manifestDigest}`,
      `reason: ${event.reason ?? '(none)'}`,
      `recorded: ${event.createdAt}`,
    ].join('\n');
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

  const templateVersionSchema = z
    .string()
    .min(1)
    .max(64)
    .describe('Template version, as returned by list_templates.');

  const manifestDigestSchema = z
    .string()
    .min(1)
    .describe(
      'Current manifest digest from get_requirements. A stale digest is rejected with a conflict instead of overwriting newer content.',
    );

  const blockDigestSchema = z
    .string()
    .min(1)
    .describe(
      'Current digest for the block, from get_requirements. A stale digest is rejected with a conflict.',
    );

  const reviewReasonSchema = z
    .string()
    .min(1)
    .optional()
    .describe('Optional reviewer note recorded with the decision.');

  const requiredReviewReasonSchema = z
    .string()
    .min(1)
    .describe('Reviewer note explaining the decision; required.');

  const decisionSchema = z
    .enum(['approved', 'changes_requested'])
    .describe(
      'approved accepts the block at its current digest; changes_requested requires a reason.',
    );

  const threadIdSchema = z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .describe('Comment thread id, as returned by the comments API.');

  // FlowDoc import has no single-visible-bucket fallback: unlike the other
  // bucket-scoped tools it must not probe the API before uploading, so the
  // description states the real resolution order.
  const importBucketSchema = z
    .string()
    .min(3)
    .max(63)
    .optional()
    .describe(
      'Bucket to import into. Defaults to COLLAB_BUCKET; if neither is provided the import fails before any request.',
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

  server.registerTool(
    'list_templates',
    {
      description: `List the published templates visible to this token: the caller bucket plus deployment-wide templates. Templates supply required blocks, instructions, and checks for a controlled document. ${GUIDANCE}`,
      inputSchema: {},
    },
    async () => {
      const templates = await api.listTemplates();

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
    'get_template',
    {
      description: `Fetch one published template version, including its schema (1 flat or 2 sectioned), manifest blocks and checks, ordered sections with ACL roles, the pinned workflow, read-only block flags, and digest-relevant defaults. Use list_templates to discover ids and versions. ${GUIDANCE}`,
      inputSchema: {
        templateId: templateIdSchema,
        version: templateVersionSchema,
      },
    },
    async ({ templateId, version }) => {
      const template = await api.getTemplate(templateId, version);

      return text(
        `${formatTemplateDetail(template)}\n\nJSON:\n${JSON.stringify(template, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'create_document_from_template',
    {
      description: `Create a document from a published template version. The server seeds the template blocks, records the template on the document, and applies locale; omitting templateVersion uses the latest published version. ${GUIDANCE}`,
      inputSchema: {
        bucket: bucketSchema,
        title: z
          .string()
          .min(1)
          .optional()
          .describe('Optional title; the server falls back to "Untitled document".'),
        key: z
          .string()
          .optional()
          .describe('Optional document key inside the token prefix.'),
        templateId: templateIdSchema,
        templateVersion: templateVersionSchema
          .optional()
          .describe(
            'Template version to pin. Omit to use the latest published version.',
          ),
        locale: z
          .string()
          .regex(
            /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/,
            'Use a short BCP 47 language tag such as "en" or "ar".',
          )
          .optional()
          .describe('Locale for seeded labels and text; defaults to the template default.'),
        author: z
          .object({
            id: z.string().min(1),
            name: z.string().min(1),
          })
          .optional()
          .describe(
            'Service-token deployments only: attribute the new document to this author. Ignored for ordinary tokens.',
          ),
      },
    },
    async ({ bucket, title, key, templateId, templateVersion, locale, author }) => {
      const document = await api.createDocumentFromTemplate({
        ...(bucket === undefined ? {} : {bucket}),
        ...(title === undefined ? {} : {title}),
        ...(key === undefined ? {} : {key}),
        templateId,
        ...(templateVersion === undefined ? {} : {templateVersion}),
        ...(locale === undefined ? {} : {locale}),
        ...(author === undefined ? {} : {author}),
      });

      return text(
        `Created document "${document.title}" from template ${templateId}${templateVersion === undefined ? '' : `@${templateVersion}`} at ${document.address} (id: ${document.id}).\n\nJSON:\n${JSON.stringify(document, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'get_requirements',
    {
      description: `Read the checklist projection for a templated document: status, manifest digest and digest version (1 flat, 2 section-aware), ordered sections and their capabilities, per-block digests/statuses/readonly/locked/canUnlock with the latest lock event and changed-since-acceptance flag, the pinned workflow, checks, blocking comments, review reasons, and the actions this token may take. Use the block digests with approve_block and the manifest digest with submit_document, accept_document, and return_document. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
      },
    },
    async ({ documentId }) => {
      const projection = await api.getRequirements(documentId);

      return text(
        `${formatRequirements(projection)}\n\nJSON:\n${JSON.stringify(projection, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'approve_block',
    {
      description: `Record a reviewer decision for one template block at its current digest. Requires review authority and a submitted document; the author cannot approve their own document. Record changes_requested with a reason when the block needs work. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        blockId: blockIdSchema,
        decision: decisionSchema,
        expectedDigest: blockDigestSchema,
        reason: reviewReasonSchema,
      },
    },
    async ({ documentId, blockId, decision, expectedDigest, reason }) => {
      const signoff = await api.approveBlock(documentId, blockId, {
        decision,
        expectedDigest,
        ...(reason === undefined ? {} : {reason}),
      });

      return text(
        `Recorded ${signoff.decision} for block ${signoff.blockId}.\n\n${formatSignoff(signoff)}\n\nJSON:\n${JSON.stringify(signoff, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'submit_document',
    {
      description: `Submit a draft, returned, or reopened document for review. Requires write authority and a manifest digest from get_requirements; the server rejects the submit when required blocks, checks, or blocking comments are not satisfied. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        expectedManifestDigest: manifestDigestSchema,
      },
    },
    async ({ documentId, expectedManifestDigest }) => {
      const event = await api.submitDocument(
        documentId,
        expectedManifestDigest,
      );

      return text(
        `Submitted document ${documentId}.\n\n${formatStatusEvent(event)}\n\nJSON:\n${JSON.stringify(event, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'accept_document',
    {
      description: `Accept a submitted document. Requires review authority and the manifest digest from get_requirements; every required block must be approved at the current digest with no failing blocking checks or open blocking comments. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        expectedManifestDigest: manifestDigestSchema,
        reason: reviewReasonSchema,
      },
    },
    async ({ documentId, expectedManifestDigest, reason }) => {
      const event = await api.acceptDocument(
        documentId,
        expectedManifestDigest,
        reason,
      );

      return text(
        `Accepted document ${documentId}.\n\n${formatStatusEvent(event)}\n\nJSON:\n${JSON.stringify(event, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'return_document',
    {
      description: `Return a submitted document to its author for changes. Requires review authority, the manifest digest from get_requirements, and a reason. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        expectedManifestDigest: manifestDigestSchema,
        reason: requiredReviewReasonSchema,
      },
    },
    async ({ documentId, expectedManifestDigest, reason }) => {
      const event = await api.returnDocument(
        documentId,
        expectedManifestDigest,
        reason,
      );

      return text(
        `Returned document ${documentId}.\n\n${formatStatusEvent(event)}\n\nJSON:\n${JSON.stringify(event, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'reopen_document',
    {
      description: `Reopen an accepted document for another review round. Requires review authority and a reason; the reopen is audited. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        reason: requiredReviewReasonSchema,
      },
    },
    async ({ documentId, reason }) => {
      const event = await api.reopenDocument(documentId, reason);

      return text(
        `Reopened document ${documentId}.\n\n${formatStatusEvent(event)}\n\nJSON:\n${JSON.stringify(event, null, 2)}`,
      );
    },
  );

  server.registerTool(
    'set_comment_blocking',
    {
      description: `Mark or clear a comment thread as blocking. Requires review authority; marking a blocker after acceptance reopens the document, and resolving or clearing it does not restore acceptance. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        threadId: threadIdSchema,
        blocking: z
          .boolean()
          .describe('True to make the thread a blocker; false to clear it.'),
        reason: reviewReasonSchema,
      },
    },
    async ({ documentId, threadId, blocking, reason }) => {
      const thread = await api.setCommentBlocking(documentId, threadId, {
        blocking,
        ...(reason === undefined ? {} : {reason}),
      });

      return text(
        [
          `Thread ${thread.id} in document ${documentId}`,
          `blocking: ${thread.blocking ?? blocking}`,
          `resolved: ${thread.resolved}`,
          `block: ${thread.blockId ?? '(none)'}`,
          '',
          `JSON:\n${JSON.stringify(thread, null, 2)}`,
        ].join('\n'),
      );
    },
  );

  server.registerTool(
    'set_block_lock',
    {
      description: `Unlock a read-only template block or re-lock it. Requires document read plus effective edit on the block's live section; unlocking a block protected by a section override list also requires the base owner or a role named in lockOverrideRoles. Check readonly, locked, and canUnlock on get_requirements first. A request that matches the current state is a no-op with no audit event. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        blockId: blockIdSchema,
        locked: z
          .boolean()
          .describe('False unlocks the block; true re-locks it.'),
        reason: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Optional audit note recorded when the lock state actually changes.',
          ),
      },
    },
    async ({ documentId, blockId, locked, reason }) => {
      const result = await api.setBlockLock(
        documentId,
        blockId,
        locked,
        reason,
      );
      const lines = [
        `Block ${result.blockId} in document ${documentId} is now ${result.locked ? 'locked' : 'unlocked'}.`,
      ];
      if (result.event === undefined) {
        lines.push(
          'No audit event was written: the block was already in the requested state.',
        );
      } else {
        lines.push(
          `event: ${result.event.action} by ${result.event.actorName} (${result.event.actorId}) at ${result.event.createdAt}${
            result.event.reason === null ? '' : `: ${result.event.reason}`
          }`,
        );
      }
      lines.push(`JSON:\n${JSON.stringify(result, null, 2)}`);
      return text(lines.join('\n'));
    },
  );

  server.registerTool(
    'export_flowdoc',
    {
      description: `Export a document as a .flowdoc archive — a ZIP containing the document's Lexical state and its image assets — and write it to a local file. The content profile omits comments and history (templates and interchange); the archive profile includes comments and optional history (backups). Provide outputPath (its parent directory must exist) or the tool writes a private temp file and returns its path. Archives are plaintext: handle the exported file like any sensitive document. ${GUIDANCE}`,
      inputSchema: {
        documentId: documentIdSchema,
        profile: z
          .enum(['content', 'archive'])
          .default('archive')
          .describe(
            'Export profile. archive (default) includes comments and optional history; content omits them.',
          ),
        includeHistory: z
          .boolean()
          .default(false)
          .describe(
            'Include history versions in the archive (archive profile only).',
          ),
        outputPath: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Destination file path; its parent directory must exist. Omit to write a private temp file and return the path.',
          ),
        overwrite: z
          .boolean()
          .default(false)
          .describe(
            'Atomically replace an existing regular file at outputPath. Default false fails instead of overwriting.',
          ),
      },
    },
    async ({ documentId, profile, includeHistory, outputPath, overwrite }) => {
      const archive = await api.exportFlowdoc(documentId, {
        profile,
        includeHistory,
      });

      const summary = readFlowdocManifestSummary(archive.bytes);
      if (summary === null) {
        throw new Error(
          'The FlowDoc export did not contain a readable manifest.json; the download may be corrupt or truncated. Nothing was written.',
        );
      }

      const absolutePath = await writeFlowdocArchive(archive.bytes, {
        filename: archive.filename,
        outputPath:
          outputPath === undefined ? undefined : path.resolve(outputPath),
        overwrite,
      });
      const sha256 = createHash('sha256').update(archive.bytes).digest('hex');

      return text(
        [
          `Exported document ${documentId} to ${absolutePath} (profile: ${archive.profile}, revision: ${archive.revision === null ? 'none' : archive.revision}).`,
          `path: ${absolutePath}`,
          `filename: ${archive.filename}`,
          `size: ${archive.bytes.byteLength} bytes`,
          `sha256: ${sha256}`,
          `assets: ${summary.assets}`,
          `comment threads: ${summary.comments}`,
          `history versions: ${summary.historyVersions}`,
          `format version: ${summary.formatVersion}`,
        ].join('\n'),
      );
    },
  );

  server.registerTool(
    'import_flowdoc',
    {
      description: `Import a local .flowdoc archive — a ZIP containing a Lexical state and image assets — as a new document. Archives exported with the content profile carry no comments or history; archive exports include comments and optional history. Document, asset, and comment ids are remapped on import and block ids are preserved. ${GUIDANCE}`,
      inputSchema: {
        filePath: z
          .string()
          .min(1)
          .describe('Path to the local .flowdoc file to import.'),
        bucket: importBucketSchema,
        key: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Destination key inside the token prefix. Omit to let the server allocate one.',
          ),
        title: z
          .string()
          .min(1)
          .optional()
          .describe('Optional title override for the new document.'),
        idempotencyKey: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe(
            'Optional Idempotency-Key (1-128 characters). Reuse the same value when retrying the same archive to the same destination so a retry returns the same document instead of creating a duplicate; omit it for a non-idempotent import.',
          ),
        mode: z
          .enum(['new'])
          .default('new')
          .describe('Import mode; v1 supports "new" only.'),
      },
    },
    async ({ filePath, bucket, key, title, idempotencyKey, mode }) => {
      const absolutePath = path.resolve(filePath);
      const bytes = await readFlowdocInput(absolutePath);

      const result = await api.importFlowdoc({
        bytes,
        ...(bucket === undefined ? {} : { bucket }),
        ...(key === undefined ? {} : { key }),
        ...(title === undefined ? {} : { title }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        mode,
      });

      const lines = [
        `Imported ${path.basename(absolutePath)} as a new document (id: ${result.document.id}).`,
        `address: ${result.document.address}`,
        `title: ${result.document.title}`,
        `manifest: profile=${result.manifest.profile}, formatVersion=${result.manifest.formatVersion}, sourceRevision=${result.manifest.sourceRevision === null ? 'none' : result.manifest.sourceRevision}, assets=${result.manifest.assets}, comment threads=${result.manifest.comments}, history versions=${result.manifest.historyVersions}`,
      ];
      if (result.warnings.length === 0) {
        lines.push('warnings: none');
      } else {
        lines.push(`warnings (${result.warnings.length}):`);
        for (const warning of result.warnings) {
          lines.push(`- ${warning}`);
        }
      }

      return text(lines.join('\n'));
    },
  );

  return server;
}

/** The documented FlowDoc import cap: 100 MiB, enforced before reading. */
const FLOWDOC_IMPORT_MAX_BYTES = 100 * 1024 * 1024;
/** The documented manifest.json size cap; protects the summary reader. */
const MANIFEST_ENTRY_MAX_BYTES = 256 * 1024;

/**
 * Read a local `.flowdoc` file for import. The file is opened with
 * `O_NOFOLLOW`, verified as a regular file with `fstat` on the handle, and
 * capped before a single byte is read; data is then read from that same
 * descriptor so the checks cannot be bypassed by a concurrent swap (TOCTOU).
 */
async function readFlowdocInput(
  absolutePath: string,
): Promise<Uint8Array<ArrayBuffer>> {
  let handle: FileHandle;
  try {
    handle = await open(absolutePath, constants.O_NOFOLLOW);
  } catch (error) {
    throw new Error(describeOpenError(absolutePath, error));
  }

  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(
        `Cannot import ${absolutePath}: it is not a regular file.`,
      );
    }
    if (info.size > FLOWDOC_IMPORT_MAX_BYTES) {
      throw new Error(
        `Cannot import ${absolutePath}: ${info.size} bytes exceeds the 100 MiB FlowDoc import cap.`,
      );
    }

    const buffer = Buffer.alloc(info.size);
    if (info.size > 0) {
      const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
      if (bytesRead !== info.size) {
        throw new Error(
          `Cannot import ${absolutePath}: the file changed while it was being read.`,
        );
      }
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

function describeOpenError(absolutePath: string, error: unknown): string {
  const code = fsErrorCode(error);
  if (code === 'ENOENT') {
    return `Cannot import ${absolutePath}: the file does not exist.`;
  }
  if (code === 'ELOOP') {
    return `Cannot import ${absolutePath}: refusing to follow a symbolic link; pass the real file path.`;
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return `Cannot import ${absolutePath}: permission denied.`;
  }
  if (code === 'EISDIR') {
    return `Cannot import ${absolutePath}: it is a directory.`;
  }
  return `Cannot import ${absolutePath}: ${code}.`;
}

/**
 * Write an exported archive. With an explicit outputPath the parent directory
 * must exist, the target must not be a symlink or other non-regular file, and
 * `overwrite: true` replaces an existing regular file by writing a 0600
 * same-directory staging file and atomically renaming it over the target —
 * the destination is never truncated in place. Without an outputPath the
 * archive goes to a private 0700 temp directory (mkdtemp) as a 0600 file whose
 * path is returned; that user-facing file is intentionally not deleted.
 */
async function writeFlowdocArchive(
  bytes: Uint8Array,
  options: { filename: string; outputPath?: string; overwrite: boolean },
): Promise<string> {
  if (options.outputPath === undefined) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'flowdoc-'));
    const target = path.join(directory, options.filename);
    try {
      await writePrivateFile(target, bytes);
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      throw new Error(
        `Could not write the exported archive: ${fsErrorCode(error)}.`,
      );
    }
    return target;
  }

  const target = options.outputPath;
  const parent = path.dirname(target);
  const parentInfo = await stat(parent).catch(() => null);
  if (parentInfo === null || !parentInfo.isDirectory()) {
    throw new Error(
      `Cannot export to ${target}: the parent directory does not exist.`,
    );
  }

  const existing = await lstat(target).catch(() => null);
  if (options.overwrite) {
    if (existing !== null && !existing.isFile()) {
      throw new Error(
        `Cannot export to ${target}: refusing to replace a non-regular file (symlink, directory, or device).`,
      );
    }
    const staging = path.join(
      parent,
      `.${path.basename(target)}.flowdoc-tmp-${randomUUID()}`,
    );
    try {
      try {
        await writePrivateFile(staging, bytes);
        await rename(staging, target);
      } finally {
        await rm(staging, { force: true }).catch(() => undefined);
      }
    } catch (error) {
      throw new Error(
        `Could not replace ${target}: ${fsErrorCode(error)}.`,
      );
    }
    return target;
  }

  if (existing !== null) {
    throw new Error(
      `Cannot export to ${target}: the file already exists. Pass overwrite: true to replace it.`,
    );
  }

  try {
    await writePrivateFile(target, bytes);
  } catch (error) {
    throw new Error(`Could not write ${target}: ${fsErrorCode(error)}.`);
  }
  return target;
}

/** Create (never truncate) a private 0600 file and flush it to disk. */
async function writePrivateFile(
  target: string,
  bytes: Uint8Array,
): Promise<void> {
  const handle = await open(target, 'wx', 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Read the archive's manifest.json entry and reduce it to a summary of
 * counts. Only the central directory is walked and only manifest.json is
 * inflated, with the declared sizes cross-checked against reality: the
 * deflate output is hard-capped at the 256 KiB manifest limit
 * (`maxOutputLength`, so a bomb throws before any large allocation) and the
 * inflated length must equal the declared uncompressed size. The reader
 * returns null (never throws) on anything malformed.
 */
function readFlowdocManifestSummary(
  bytes: Uint8Array,
): FlowdocManifestSummary | null {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entry = locateManifestEntry(view);
  if (entry === null) {
    return null;
  }

  const compressed = view.subarray(entry.dataStart, entry.dataEnd);
  let raw: Buffer;
  try {
    raw =
      entry.compressionMethod === 8
        ? Buffer.from(
            inflateRawSync(compressed, {
              maxOutputLength: MANIFEST_ENTRY_MAX_BYTES,
            }),
          )
        : Buffer.from(compressed);
  } catch {
    // Includes ERR_BUFFER_TOO_LARGE when a bomb tries to expand past the cap.
    return null;
  }
  if (raw.length !== entry.uncompressedSize) {
    return null;
  }
  if (raw.length > MANIFEST_ENTRY_MAX_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  const manifest = parsed as Record<string, unknown>;
  if (typeof manifest.profile !== 'string' || typeof manifest.formatVersion !== 'number') {
    return null;
  }

  const source =
    manifest.source !== null && typeof manifest.source === 'object'
      ? (manifest.source as Record<string, unknown>)
      : {};
  const comments =
    manifest.comments !== null && typeof manifest.comments === 'object'
      ? (manifest.comments as Record<string, unknown>)
      : {};
  const history =
    manifest.history !== null && typeof manifest.history === 'object'
      ? (manifest.history as Record<string, unknown>)
      : {};

  return {
    formatVersion: manifest.formatVersion,
    profile: manifest.profile,
    sourceDocumentId: typeof source.documentId === 'string' ? source.documentId : '',
    sourceRevision: typeof source.revision === 'number' ? source.revision : null,
    assets: Array.isArray(manifest.assets) ? manifest.assets.length : 0,
    comments: typeof comments.count === 'number' ? comments.count : 0,
    historyVersions: typeof history.versions === 'number' ? history.versions : 0,
  };
}

type ManifestEntryLocation = {
  compressionMethod: number;
  uncompressedSize: number;
  dataStart: number;
  dataEnd: number;
};

/**
 * Locate the manifest.json entry by walking the ZIP central directory
 * (bounds-checked at every step) and resolving its local header. The
 * compressed slice is exactly the declared compressed size, inside the
 * buffer, and impossible size combinations are rejected up front: a stored
 * entry cannot change size, a raw-deflate stream of a manifest at the cap
 * can exceed its input only by stored-block overhead (so a larger declared
 * "compressed" size is padding), and zero-size entries carry no manifest.
 * ZIP64 archives are not needed below the 250 MiB export ceiling.
 */
function locateManifestEntry(view: Buffer): ManifestEntryLocation | null {
  if (view.length < 22) {
    return null;
  }

  const scanStart = Math.max(0, view.length - 22 - 65_535);
  let eocd = -1;
  for (let index = view.length - 22; index >= scanStart; index -= 1) {
    if (view.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) {
    return null;
  }

  const entryCount = view.readUInt16LE(eocd + 10);
  let position = view.readUInt32LE(eocd + 16);

  for (let entry = 0; entry < entryCount; entry += 1) {
    if (position + 46 > view.length) {
      return null;
    }
    if (view.readUInt32LE(position) !== 0x02014b50) {
      return null;
    }
    const compressionMethod = view.readUInt16LE(position + 10);
    const compressedSize = view.readUInt32LE(position + 20);
    const uncompressedSize = view.readUInt32LE(position + 24);
    const nameLength = view.readUInt16LE(position + 28);
    const extraLength = view.readUInt16LE(position + 30);
    const commentLength = view.readUInt16LE(position + 32);
    const localOffset = view.readUInt32LE(position + 42);

    if (position + 46 + nameLength > view.length) {
      return null;
    }
    const name = view.toString('utf8', position + 46, position + 46 + nameLength);

    if (name === 'manifest.json') {
      if (
        localOffset + 30 > view.length ||
        view.readUInt32LE(localOffset) !== 0x04034b50 ||
        uncompressedSize > MANIFEST_ENTRY_MAX_BYTES ||
        uncompressedSize === 0 ||
        (compressionMethod === 0 && compressedSize !== uncompressedSize) ||
        (compressionMethod === 8 &&
          (compressedSize === 0 ||
            compressedSize > MANIFEST_ENTRY_MAX_BYTES + 1024))
      ) {
        return null;
      }
      const localNameLength = view.readUInt16LE(localOffset + 26);
      const localExtraLength = view.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      if (dataStart + compressedSize > view.length) {
        return null;
      }
      if (compressionMethod !== 0 && compressionMethod !== 8) {
        return null;
      }
      return {
        compressionMethod,
        uncompressedSize,
        dataStart,
        dataEnd: dataStart + compressedSize,
      };
    }

    position += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

/**
 * A stable, path-free error token for fs failures: raw fs error messages can
 * embed sensitive temporary paths, so only the code (or error name) is
 * surfaced.
 */
function fsErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code !== '') {
    return code;
  }
  if (error instanceof Error) {
    return error.name;
  }
  return 'UnknownError';
}
