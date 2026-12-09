import {$getBlockId, blockIdState} from '@lexical/extension';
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
  type LexicalNode,
} from 'lexical';
import type {PoolClient} from 'pg';
import * as Y from 'yjs';

import {readStoredState, writeStoredState} from '../document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {withDocumentLock} from '../locks.js';
import type {
  LocalizedText,
  TemplateBlock,
  TemplateBlockType,
} from '../templates/types.js';
import type {TreeSectionType} from '../templates/tree-manifest.js';

const FALLBACK_LOCALE = 'en';

/** One materialized manifest block row for `tree_section_blocks`. */
export type SectionSeedBlock = {
  blockId: string;
  blockKey: string;
  blockType: TemplateBlockType;
  ordinal: number;
  label: LocalizedText;
  instructions: LocalizedText | null;
  required: boolean;
  readonly: boolean;
  locked: boolean;
};

function resolveText(
  value: LocalizedText | undefined,
  locale: string,
  defaultLocale: string,
): string {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  for (const candidate of [locale, defaultLocale, FALLBACK_LOCALE]) {
    const text = value[candidate as 'en' | 'ar'];
    if (text !== undefined) return text;
  }
  return '';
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
      return $createHeadingNode(headingTag(block)).append($createTextNode(text));
    }
    case 'paragraph':
      return textParagraph(resolveText(block.initialText, locale, defaultLocale));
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
          if (!$isTableCellNode(cell)) return;
          const text = columns[index] ?? '';
          cell.clear();
          cell.append(textParagraph(text));
        });
      }
      for (const values of block.table?.initialRows ?? []) {
        const body = $createTableRowNode();
        columns.forEach((_column, index) => {
          const cell = $createTableCellNode();
          cell.append(textParagraph(values[index] ?? ''));
          body.append(cell);
        });
        table.append(body);
      }
      return table;
    }
  }
}

function uniqueBlockId(createBlockId: () => string, used: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const id = createBlockId();
    if (typeof id === 'string' && id !== '' && !used.has(id)) {
      used.add(id);
      return id;
    }
  }
  throw new Error('Could not allocate a unique block id');
}

/**
 * Seed one section type's blocks into a new content document. The headless
 * editor is the same one the client runs, so the serialized Yjs state loads
 * without translation. The returned rows are the manifest-order block rows to
 * insert into `tree_section_blocks`.
 */
export function buildSectionContent(input: {
  sectionType: TreeSectionType;
  locale?: string;
  createBlockId: () => string;
}): {state: Uint8Array; blocks: SectionSeedBlock[]} {
  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'section-seed');
  const blocks = input.sectionType.blocks ?? [];
  const used = new Set<string>();
  const rows: SectionSeedBlock[] = [];
  try {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        blocks.forEach((block, ordinal) => {
          const blockId = uniqueBlockId(input.createBlockId, used);
          const node = buildBlockNode(block, input.locale ?? FALLBACK_LOCALE, FALLBACK_LOCALE);
          $setState(node, blockIdState, blockId);
          root.append(node);
          rows.push({
            blockId,
            blockKey: block.key,
            blockType: block.type,
            ordinal,
            label: block.label,
            instructions: block.instructions ?? null,
            required: block.required,
            readonly: block.readonly ?? false,
            locked: block.readonly ?? false,
          });
        });
      },
      {discrete: true},
    );
    return {state: Y.encodeStateAsUpdate(doc), blocks: rows};
  } finally {
    bound.dispose();
  }
}

/**
 * Atomically rewrites live Lexical block ids in a stored section body. Restore
 * uses this when a `tree_section_blocks` row is gone but the content bytes
 * still carry the old id; the row and the body must agree or projection and
 * `requiredMet` disagree about which blocks exist.
 */
export async function rekeyStoredBlockIds(input: {
  documentId: string;
  replacements: ReadonlyMap<string, string>;
  client: Pick<PoolClient, 'query'>;
}): Promise<void> {
  if (input.replacements.size === 0) return;
  await withDocumentLock(input.documentId, async () => {
    const state = await readStoredState(input.documentId, input.client);
    if (state === null) return;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const editor = createHeadlessEditor();
    const bound = bindHeadlessDocument(editor, doc, input.documentId);
    let changed = false;
    try {
      editor.update(
        () => {
          for (const node of $getRoot().getChildren()) {
            const current = $getBlockId(node);
            if (current === null) continue;
            const replacement = input.replacements.get(current);
            if (replacement === undefined || replacement === current) continue;
            $setState(node, blockIdState, replacement);
            changed = true;
          }
        },
        {discrete: true},
      );
      if (!changed) return;
      await writeStoredState({
        documentId: input.documentId,
        state: Y.encodeStateAsUpdate(doc),
        instanceId: 'tree-restore-rekey',
        client: input.client,
      });
    } finally {
      bound.dispose();
      doc.destroy();
    }
  });
}
