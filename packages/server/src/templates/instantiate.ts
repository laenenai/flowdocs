import {blockIdState, generateBlockId} from '@lexical/extension';
import {
  $createListItemNode,
  $createListNode,
  type ListType,
} from '@lexical/list';
import {$createHeadingNode, type HeadingTagType} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  $isTableCellNode,
  $isTableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $setState,
  type LexicalNode,
} from 'lexical';
import * as Y from 'yjs';

import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import type {
  LocalizedText,
  TemplateBlock,
  TemplateBlockInstance,
  TemplateManifest,
} from './types.js';

const FALLBACK_LOCALE = 'en';

function resolveLocale(manifest: TemplateManifest, locale?: string): string {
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
 * `document_blocks`.
 */
export function buildTemplateState(
  manifest: TemplateManifest,
  locale?: string,
): {state: Uint8Array; blocks: TemplateBlockInstance[]} {
  const resolvedLocale = resolveLocale(manifest, locale);
  const defaultLocale = manifest.defaultLocale || FALLBACK_LOCALE;

  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'template-seed');
  const usedIds = new Set<string>();
  const blocks: TemplateBlockInstance[] = [];

  try {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        manifest.blocks.forEach((block, ordinal) => {
          const blockId = newBlockId(usedIds);
          const node = buildBlockNode(block, resolvedLocale, defaultLocale);
          $setState(node, blockIdState, blockId);
          root.append(node);
          blocks.push({
            blockId,
            positionKey: block.key,
            blockType: block.type,
            ordinal,
            required: block.required,
            label: block.label,
            instructions: block.instructions ?? null,
            sectionKey: block.section ?? null,
            readonly: block.readonly ?? false,
          });
        });
      },
      {discrete: true},
    );
    return {state: Y.encodeStateAsUpdate(doc), blocks};
  } finally {
    bound.dispose();
  }
}
