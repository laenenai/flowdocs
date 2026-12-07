import {buildEditorFromExtensions} from '@lexical/extension';
import {LinkExtension} from '@lexical/link';
import {ListExtension} from '@lexical/list';
import {MarkStateExtension} from '@lexical/mark';
import {
  $convertToMarkdownString,
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
} from '@lexical/mdast';
import {RichTextExtension} from '@lexical/rich-text';
import {TableExtension} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  defineExtension,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {
  $createMentionNode,
  $isMentionNode,
  MENTION_NODE_VERSION,
  MENTION_TYPE,
  MentionNode,
  MentionNodeExtension,
  normalizeMentionPayload,
} from './mention-node.js';

function createTestEditor(): LexicalEditor {
  return buildEditorFromExtensions(
    defineExtension({
      name: '@lexical-collab/server-mention-test',
      dependencies: [
        RichTextExtension,
        ListExtension,
        LinkExtension,
        TableExtension,
        MarkStateExtension,
        MdastCommonMarkExtension,
        MdastGfmExtension,
        MdastExtension,
        MentionNodeExtension,
      ],
    }),
  );
}

function addMention(editor: LexicalEditor): void {
  editor.update(
    () => {
      $getRoot().clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode('Ping '));
      paragraph.append(
        $createMentionNode({id: 'u-17', label: 'Finance Reviewer'}),
      );
      paragraph.append($createTextNode(' please.'));
      $getRoot().append(paragraph);
    },
    {discrete: true},
  );
}

describe('normalizeMentionPayload', () => {
  it('accepts a bounded id and label', () => {
    expect(normalizeMentionPayload({id: 'u-17', label: 'Finance'})).toEqual({
      id: 'u-17',
      label: 'Finance',
    });
  });

  it('rejects empty ids, empty labels, control characters, and over-long ids', () => {
    expect(normalizeMentionPayload({id: '', label: 'Finance'})).toBeNull();
    expect(normalizeMentionPayload({id: 'u-17', label: ' '})).toBeNull();
    expect(normalizeMentionPayload({id: 'u\n17', label: 'Finance'})).toBeNull();
    expect(
      normalizeMentionPayload({id: 'x'.repeat(5000), label: 'Finance'}),
    ).toBeNull();
  });
});

describe('server mention headless twin', () => {
  it('serializes the stored id and label', () => {
    const editor = createTestEditor();
    addMention(editor);

    const state = editor.getEditorState().toJSON();
    const paragraph = state.root.children[0] as {
      children?: Array<Record<string, unknown>>;
    };

    expect(paragraph.children?.[1]).toMatchObject({
      type: MENTION_TYPE,
      version: MENTION_NODE_VERSION,
      id: 'u-17',
      label: 'Finance Reviewer',
    });
  });

  it('exports the visible label to Markdown', () => {
    const editor = createTestEditor();
    addMention(editor);
    const markdown = editor.read(() => $convertToMarkdownString());
    expect(markdown).toContain('Ping @Finance Reviewer please.');
  });

  it('imports an invalid payload as plain text', () => {
    const editor = createTestEditor();
    let imported: LexicalNode | null = null;
    let text = '';
    editor.update(
      () => {
        imported = MentionNode.importJSON({
          type: MENTION_TYPE,
          version: 1,
          id: '',
          label: 'Ghost',
        } as never);
        text = imported.getTextContent();
      },
      {discrete: true},
    );
    expect(imported).not.toBeNull();
    expect((imported as unknown as LexicalNode).getType()).toBe('text');
    expect(text).toBe('Ghost');
  });

  it('recognizes its own nodes', () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const node = $createMentionNode({id: 'u-1', label: 'Ada'});
        expect($isMentionNode(node)).toBe(true);
        expect(node.isInline()).toBe(true);
        expect(node.getTextContent()).toBe('Ada');
      },
      {discrete: true},
    );
  });
});
