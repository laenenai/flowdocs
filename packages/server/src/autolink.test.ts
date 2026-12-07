import {buildEditorFromExtensions} from '@lexical/extension';
import {AutoLinkNode} from '@lexical/link';
import {
  $convertToMarkdownString,
  MdastCommonMarkExtension,
  MdastExtension,
  MdastGfmExtension,
} from '@lexical/mdast';
import {RichTextExtension} from '@lexical/rich-text';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  defineExtension,
} from 'lexical';
import {describe, expect, it} from 'vitest';

function editor() {
  return buildEditorFromExtensions(
    defineExtension({
      name: '@lexical-collab/server-autolink-test',
      nodes: () => [AutoLinkNode],
      dependencies: [
        RichTextExtension,
        MdastCommonMarkExtension,
        MdastGfmExtension,
        MdastExtension,
      ],
    }),
  );
}

describe('server auto-link twin', () => {
  it('exports an auto-link as its URL in Markdown', () => {
    const instance = editor();
    instance.update(
      () => {
        $getRoot().clear();
        const paragraph = $createParagraphNode();
        const link = new AutoLinkNode('https://example.com');
        link.append($createTextNode('https://example.com'));
        paragraph.append($createTextNode('See '), link);
        $getRoot().append(paragraph);
      },
      {discrete: true},
    );
    const markdown = instance.read(() => $convertToMarkdownString());
    expect(markdown).toContain('example.com');
  });
});
