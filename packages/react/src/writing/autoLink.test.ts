import {buildEditorFromExtensions, defineExtension} from '@lexical/extension';
import {AutoLinkNode} from '@lexical/link';
import {RichTextExtension} from '@lexical/rich-text';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $isElementNode,
  $isTextNode,
  $setSelection,
  type LexicalEditor,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {registerTypedAutoLink} from './autoLink';

function editor(): LexicalEditor {
  return buildEditorFromExtensions(
    defineExtension({
      dependencies: [RichTextExtension],
      name: 'flowdoc-autolink-test',
      nodes: () => [AutoLinkNode],
      register: registerTypedAutoLink,
    }),
  );
}

function childRows(instance: LexicalEditor) {
  return instance.getEditorState().read(() =>
    $getRoot()
      .getChildren()
      .map((block) => ({
        children: $isElementNode(block)
          ? block.getChildren().map((child) => ({
              text: child.getTextContent(),
              type: child.getType(),
            }))
          : [],
        type: block.getType(),
      })),
  );
}

function appendUrl(instance: LexicalEditor, url: string): void {
  instance.update(
    () => {
      $getRoot().clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode(url));
      $getRoot().append(paragraph);
    },
    {discrete: true},
  );
}

function typeAtEnd(instance: LexicalEditor, text: string): void {
  instance.update(
    () => {
      const block = $getRoot().getFirstChild();
      const node = $isElementNode(block) ? block.getFirstChild() : null;
      if (!$isTextNode(node)) {
        return;
      }
      const selection = $createRangeSelection();
      selection.anchor.set(node.getKey(), node.getTextContentSize(), 'text');
      selection.focus.set(node.getKey(), node.getTextContentSize(), 'text');
      $setSelection(selection);
      selection.insertText(text);
    },
    {discrete: true},
  );
}

describe('typed auto-link', () => {
  it('does not rewrite existing text when nothing is being typed', () => {
    const instance = editor();
    instance.update(
      () => {
        $getRoot().clear();
        const paragraph = $createParagraphNode();
        paragraph.append($createTextNode('See https://example.com now'));
        $getRoot().append(paragraph);
      },
      {discrete: true},
    );

    expect(childRows(instance)[0]?.children).toEqual([
      {text: 'See https://example.com now', type: 'text'},
    ]);
  });

  it('links a URL at the caret when the writer types after it', () => {
    const instance = editor();
    appendUrl(instance, 'https://example.com');
    typeAtEnd(instance, ' ');

    const children = childRows(instance)[0]?.children ?? [];
    expect(children.some((child) => child.type === 'autolink')).toBe(true);
    expect(children.map((child) => child.text).join('')).toBe(
      'https://example.com ',
    );
  });

  it('does not link text when the caret is somewhere else', () => {
    const instance = editor();
    instance.update(
      () => {
        $getRoot().clear();
        const first = $createParagraphNode().append(
          $createTextNode('https://example.com'),
        );
        const second = $createParagraphNode().append(
          $createTextNode('elsewhere'),
        );
        $getRoot().append(first, second);
        const text = second.getFirstChild();
        if ($isTextNode(text)) {
          const selection = $createRangeSelection();
          selection.anchor.set(text.getKey(), 3, 'text');
          selection.focus.set(text.getKey(), 3, 'text');
          $setSelection(selection);
        }
      },
      {discrete: true},
    );

    instance.update(
      () => {
        const block = $getRoot().getFirstChild();
        const text = $isElementNode(block) ? block.getFirstChild() : null;
        if ($isTextNode(text)) {
          text.setTextContent('https://example.com ');
        }
      },
      {discrete: true},
    );

    expect(childRows(instance)[0]?.children?.[0]?.type).toBe('text');
  });
});
