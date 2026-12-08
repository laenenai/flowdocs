import {blockIdState, generateBlockId} from '@lexical/extension';
import {
  $createListItemNode,
  $createListNode,
  type ListType,
} from '@lexical/list';
import {$createHeadingNode, type HeadingTagType} from '@lexical/rich-text';
import {
  $createTableCellNode,
  $createTableNodeWithDimensions,
  $createTableRowNode,
  $isTableCellNode,
  $isTableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $setState,
  type ElementNode,
  type LexicalNode,
} from 'lexical';
import * as Y from 'yjs';

import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {$createSectionNode, type SectionNode} from '../section-node.js';
import {$walkDocumentBlocks} from '../section-walk.js';
import type {
  DocumentTemplateManifest,
  LocalizedText,
  TemplateBlock,
  TemplateBlockInstance,
  TemplateSectionInstance,
} from './types.js';

const FALLBACK_LOCALE = 'en';

type PendingBlock = {
  block: TemplateBlock;
  blockId: string;
  ordinal: number;
  /** The block's index in `manifest.blocks`, preserved across traversal. */
  manifestIndex: number;
};

function resolveLocale(manifest: DocumentTemplateManifest, locale?: string): string {
  if (locale !== undefined && locale !== '') {
    return locale;
  }
  return manifest.defaultLocale === ''
    ? FALLBACK_LOCALE
    : manifest.defaultLocale;
}

function resolveText(
  value: LocalizedText | undefined,
  locale: string,
  defaultLocale: string,
): string {
  if (value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  for (const candidate of [locale, defaultLocale, FALLBACK_LOCALE]) {
    const text = value[candidate as 'en' | 'ar'];
    if (text !== undefined) {
      return text;
    }
  }
  return '';
}

function newBlockId(used: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = generateBlockId();
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
  throw new Error('Could not generate a unique block id');
}

function headingTag(block: TemplateBlock): HeadingTagType {
  const level = Math.min(6, Math.max(1, block.level ?? 1));
  return `h${level}` as HeadingTagType;
}

function listType(block: TemplateBlock): ListType {
  return block.type === 'numbered-list' ? 'number' : 'bullet';
}

function textParagraph(text: string): LexicalNode {
  return $createParagraphNode().append($createTextNode(text));
}

function buildBlockNode(
  block: TemplateBlock,
  locale: string,
  defaultLocale: string,
): LexicalNode {
  switch (block.type) {
    case 'heading': {
      const text =
        block.initialText === undefined
          ? resolveText(block.label, locale, defaultLocale)
          : resolveText(block.initialText, locale, defaultLocale);
      return $createHeadingNode(headingTag(block)).append(
        $createTextNode(text),
      );
    }
    case 'paragraph':
      return textParagraph(
        resolveText(block.initialText, locale, defaultLocale),
      );
    case 'bulleted-list':
    case 'numbered-list': {
      const list = $createListNode(listType(block));
      for (const item of block.initialItems ?? []) {
        list.append($createListItemNode().append($createTextNode(item)));
      }
      return list;
    }
    case 'table': {
      const columns = block.table?.columns ?? [];
      const table = $createTableNodeWithDimensions(1, columns.length, true);
      const row = table.getFirstChild();
      if ($isTableRowNode(row)) {
        const cells = row.getChildren();
        cells.forEach((cell, index) => {
          if (!$isTableCellNode(cell)) {
            return;
          }
          const text = columns[index] ?? '';
          cell.clear();
          cell.append(textParagraph(text));
        });
      }
      // Schema-2 tables seed their body rows after the header so a locked
      // table can satisfy its own blocking checks at creation time.
      for (const values of block.table?.initialRows ?? []) {
        const row = $createTableRowNode();
        columns.forEach((_column, index) => {
          const cell = $createTableCellNode();
          cell.append(textParagraph(values[index] ?? ''));
          row.append(cell);
        });
        table.append(row);
      }
      return table;
    }
  }
}

/**
 * Build one manifest block node with its localized seeded content. Exported
 * for restore, which needs the same node shape as instantiation but a
 * caller-supplied stable block id.
 */
export function buildTemplateBlockNode(
  block: TemplateBlock,
  locale: string,
  defaultLocale: string,
): LexicalNode {
  return buildBlockNode(block, locale, defaultLocale);
}

/**
 * Build the initial Yjs state for a document created from a template.
 *
 * The headless editor is the same one the client runs, so node state,
 * transforms, and the block-id extension produce state the live editor can
 * load without translation. Every manifest block gets a fresh server-side
 * block id; the returned instances are the rows to insert into
 * `document_blocks`. Schema 2 also returns the ordered section instances and
 * seeds every block inside its `SectionNode`.
 */
export function buildTemplateState(
  manifest: DocumentTemplateManifest,
  locale?: string,
): {
  state: Uint8Array;
  sections: TemplateSectionInstance[];
  blocks: TemplateBlockInstance[];
} {
  if ((manifest as unknown as {schema?: unknown}).schema === 3) {
    throw new Error('Schema-3 trees are not document templates');
  }
  const resolvedLocale = resolveLocale(manifest, locale);
  const defaultLocale = manifest.defaultLocale || FALLBACK_LOCALE;

  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'template-seed');
  const usedIds = new Set<string>();
  const sections: TemplateSectionInstance[] = [];
  const blocks: TemplateBlockInstance[] = [];

  try {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const pending = new Map<string, PendingBlock>();

        const seedBlock = (
          block: TemplateBlock,
          parent: ElementNode,
          ordinal: number,
          manifestIndex: number,
        ) => {
          const blockId = newBlockId(usedIds);
          const node = buildBlockNode(block, resolvedLocale, defaultLocale);
          $setState(node, blockIdState, blockId);
          parent.append(node);
          pending.set(node.getKey(), {
            block,
            blockId,
            ordinal,
            manifestIndex,
          });
        };

        if (manifest.schema === 2) {
          const sectionNodes = new Map<string, SectionNode>();
          const sectionOrdinals = new Map<string, number>();

          (manifest.sections ?? []).forEach((section, ordinal) => {
            const node = $createSectionNode({
              sectionKey: section.key,
              label: resolveText(section.label, resolvedLocale, defaultLocale),
              instructions:
                section.instructions === undefined
                  ? null
                  : resolveText(
                      section.instructions,
                      resolvedLocale,
                      defaultLocale,
                    ),
            });
            root.append(node);
            sectionNodes.set(section.key, node);
            sections.push({
              key: section.key,
              ordinal,
              label: section.label,
              instructions: section.instructions ?? null,
              lockOverrideRoles: section.lockOverrideRoles ?? null,
            });
          });

          for (const [manifestIndex, block] of manifest.blocks.entries()) {
            const sectionKey = block.section;
            const parent =
              sectionKey === undefined
                ? undefined
                : sectionNodes.get(sectionKey);
            if (sectionKey === undefined || parent === undefined) {
              throw new Error(
                `Block "${block.key}" has no declared section to seed into`,
              );
            }
            const ordinal = sectionOrdinals.get(sectionKey) ?? 0;
            sectionOrdinals.set(sectionKey, ordinal + 1);
            seedBlock(block, parent, ordinal, manifestIndex);
          }
        } else {
          manifest.blocks.forEach((block, ordinal) => {
            seedBlock(block, root, ordinal, ordinal);
          });
        }

        // Read the seeded membership back from the live tree so the returned
        // instances and the document can never disagree about a section. The
        // rows are then restored to manifest order, which can interleave
        // sections even though the document groups blocks by section.
        const rows: Array<{
          manifestIndex: number;
          block: TemplateBlockInstance;
        }> = [];
        for (const {sectionKey, node} of $walkDocumentBlocks()) {
          const entry = pending.get(node.getKey());
          if (entry === undefined) {
            continue;
          }
          rows.push({
            manifestIndex: entry.manifestIndex,
            block: {
              blockId: entry.blockId,
              positionKey: entry.block.key,
              blockType: entry.block.type,
              ordinal: entry.ordinal,
              required: entry.block.required,
              label: entry.block.label,
              instructions: entry.block.instructions ?? null,
              sectionKey,
              readonly: entry.block.readonly ?? false,
            },
          });
        }
        rows.sort((a, b) => a.manifestIndex - b.manifestIndex);
        for (const {block} of rows) {
          blocks.push(block);
        }
      },
      {discrete: true},
    );
    return {state: Y.encodeStateAsUpdate(doc), sections, blocks};
  } finally {
    bound.dispose();
  }
}
