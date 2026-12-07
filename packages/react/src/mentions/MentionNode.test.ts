import {
  BlockIdExtension,
  buildEditorFromExtensions,
  configExtension,
  defineExtension,
} from '@lexical/extension';
import {$getRoot, type LexicalNode} from 'lexical';
import {describe, expect, it} from 'vitest';

import { $isIdentifiedBlock } from '../sections/SectionNode';
import {
  $createMentionNode,
  $isMentionNode,
  MAX_MENTION_LABEL_LENGTH,
  MentionNode,
} from './MentionNode';

function mentionEditor() {
  return buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        configExtension(BlockIdExtension, {$isIdentifiedBlock}),
      ],
      name: 'flowdoc-mention-test',
      nodes: () => [MentionNode],
    }),
  );
}

function importInUpdate(
  editor: ReturnType<typeof mentionEditor>,
  value: Record<string, unknown>,
): {type: string; text: string; length: number} {
  let imported: LexicalNode | null = null;
  let result: {type: string; text: string; length: number} | null = null;
  editor.update(
    () => {
      imported = MentionNode.importJSON(value as never);
      const text = imported.getTextContent();
      result = {type: imported.getType(), text, length: text.length};
    },
    {discrete: true},
  );
  if (result === null) {
    throw new Error('importJSON returned nothing');
  }
  return result;
}

describe('MentionNode', () => {
  it('round-trips the stored id and label', () => {
    const editor = mentionEditor();
    let json: Record<string, unknown> | null = null;
    editor.update(
      () => {
        const node = $createMentionNode({id: 'u-17', label: 'Finance Reviewer'});
        expect(node.getTextContent()).toBe('Finance Reviewer');
        expect(node.isInline()).toBe(true);
        expect($isMentionNode(node)).toBe(true);
        json = node.exportJSON() as unknown as Record<string, unknown>;
        $getRoot().append(node);
      },
      {discrete: true},
    );

    expect(json).toMatchObject({
      type: 'mention',
      version: 1,
      id: 'u-17',
      label: 'Finance Reviewer',
    });
  });

  it('degrades an invalid id to its label instead of a live mention', () => {
    const editor = mentionEditor();
    const node = importInUpdate(editor, {
      type: 'mention',
      version: 1,
      id: '',
      label: 'Ghost',
    });
    expect(node.type).toBe('text');
    expect(node.text).toBe('Ghost');
  });

  it('rejects control characters in the id', () => {
    const editor = mentionEditor();
    const node = importInUpdate(editor, {
      type: 'mention',
      version: 1,
      id: 'u\n17',
      label: 'Ghost',
    });
    expect(node.type).toBe('text');
  });

  it('truncates an over-long label', () => {
    const editor = mentionEditor();
    const node = importInUpdate(editor, {
      type: 'mention',
      version: 1,
      id: 'u-17',
      label: 'x'.repeat(MAX_MENTION_LABEL_LENGTH + 50),
    });
    expect(node.length).toBe(MAX_MENTION_LABEL_LENGTH);
  });

  it('treats a non-string label as empty text rather than throwing', () => {
    const editor = mentionEditor();
    const node = importInUpdate(editor, {
      type: 'mention',
      version: 1,
      id: 'u-17',
      label: 42,
    });
    expect(node.type).toBe('text');
  });
});
