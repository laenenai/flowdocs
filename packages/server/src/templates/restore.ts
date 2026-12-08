import {$getBlockId, $getBlockById, blockIdState} from '@lexical/extension';
import type {Hocuspocus} from '@hocuspocus/server';
import {
  $getRoot,
  $isElementNode,
  $setState,
  type ElementNode,
} from 'lexical';

import type {Actor} from '../auth.js';
import {pool} from '../db-pool.js';
import {withLiveDocument} from '../live-document.js';
import {withDocumentLock} from '../locks.js';
import {$isSectionNode} from '../section-node.js';
import {HttpError} from '../types.js';
import {buildTemplateBlockNode} from './instantiate.js';
import {assertDocumentTemplateManifest, type DocumentTemplateManifest} from './types.js';
import {parsePinnedTemplateManifest} from './manifest.js';

type RestoreInput = {
  documentId: string;
  blockId: string;
  hocuspocus: Hocuspocus;
  actor: Actor;
};

type DocumentRow = {
  template_id: string | null;
  template_version: string | null;
};

type RegistryRow = {
  block_id: string;
  position_key: string;
  ordinal: number;
  section_key: string | null;
};

type TemplateRow = {
  manifest: unknown;
};

/**
 * Re-seed one deleted template block into the live document using the same
 * block id the registry already tracks. The route is write-gated; this service
 * assumes the caller has already checked the document and capability.
 *
 * Identical restored bytes may legitimately match an old approval: the digest
 * is over content, not over "was this exact row ever deleted". Different
 * content has a different digest and cannot silently inherit the approval.
 */
export async function restoreDocumentBlock({
  documentId,
  blockId,
  hocuspocus,
  actor,
}: RestoreInput): Promise<{blockId: string}> {
  const documentResult = await pool.query<DocumentRow>(
    `SELECT template_id, template_version FROM documents WHERE id = $1`,
    [documentId],
  );
  const document = documentResult.rows[0];
  if (document === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }
  const templateId = document.template_id;
  const templateVersion = document.template_version;
  if (templateId === null || templateVersion === null) {
    throw new HttpError(
      409,
      'Document is not template-controlled',
      'NotTemplateControlled',
    );
  }

  const registryResult = await pool.query<RegistryRow>(
    `SELECT block_id, position_key, ordinal, section_key
       FROM document_blocks
      WHERE document_id = $1
      ORDER BY ordinal ASC, block_id ASC`,
    [documentId],
  );
  const target = registryResult.rows.find((row) => row.block_id === blockId);
  if (target === undefined) {
    throw new HttpError(
      404,
      `Block is not tracked by this document: ${blockId}`,
      'BlockNotFound',
    );
  }

  const templateResult = await pool.query<TemplateRow>(
    `SELECT manifest
       FROM templates
      WHERE template_id = $1 AND version = $2`,
    [templateId, templateVersion],
  );
  const templateRow = templateResult.rows[0];
  if (templateRow === undefined) {
    throw new HttpError(
      409,
      `Pinned template ${templateId}@${templateVersion} is no longer available`,
      'TemplateUnavailable',
    );
  }
  const manifest: DocumentTemplateManifest = assertDocumentTemplateManifest(
    parsePinnedTemplateManifest(templateRow.manifest),
  );
  const templateBlock = manifest.blocks.find(
    (block) => block.key === target.position_key,
  );
  if (templateBlock === undefined) {
    throw new HttpError(
      409,
      `Template position "${target.position_key}" is no longer in the pinned manifest`,
      'TemplateBlockMissing',
    );
  }

  const ordinalByBlockId = new Map(
    registryResult.rows.map((row) => [row.block_id, Number(row.ordinal)]),
  );

  await withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor, transact}) =>
        transact(() => {
          editor.update(
            () => {
              if ($getBlockById(blockId) !== null) {
                throw new HttpError(
                  409,
                  `Block is already present: ${blockId}`,
                  'BlockAlreadyPresent',
                );
              }

              // Schema 1 restores at the root; a sectioned document restores
              // inside the section the registry pinned, at its per-section
              // ordinal. The live tree is authoritative for where that section
              // currently sits.
              let container: ElementNode = $getRoot();
              if (target.section_key !== null) {
                const section = $getRoot()
                  .getChildren()
                  .find(
                    (child) =>
                      $isSectionNode(child) &&
                      child.getSectionKey() === target.section_key,
                  );
                if (section === undefined || !$isSectionNode(section)) {
                  throw new HttpError(
                    409,
                    `Section "${target.section_key}" is missing from the live document`,
                    'SectionMissing',
                  );
                }
                container = section;
              }

              const children = container.getChildren();
              let index = children.length;
              for (let position = 0; position < children.length; position += 1) {
                const existingId = $getBlockId(children[position]!);
                if (existingId === null) {
                  continue;
                }
                const ordinal = ordinalByBlockId.get(existingId);
                if (ordinal !== undefined && ordinal > target.ordinal) {
                  index = position;
                  break;
                }
              }

              const defaultLocale =
                manifest.defaultLocale === ''
                  ? 'en'
                  : manifest.defaultLocale;
              const node = buildTemplateBlockNode(
                templateBlock,
                defaultLocale,
                defaultLocale,
              );
              $setState(node, blockIdState, blockId);
              if (index >= children.length) {
                container.append(node);
              } else {
                const anchor = children[index]!;
                if ($isElementNode(anchor)) {
                  anchor.insertBefore(node);
                } else {
                  container.append(node);
                }
              }
            },
            {discrete: true},
          );
        }),
      actor,
    ),
  );

  return {blockId};
}
