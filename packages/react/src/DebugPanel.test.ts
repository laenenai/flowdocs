import {buildEditorFromExtensions, defineExtension} from '@lexical/extension';
import {RichTextExtension} from '@lexical/rich-text';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $setSelection,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {describeSelection, formatBytes} from './DebugPanel';

describe('formatBytes', () => {
  it('scales bytes for the debug overview', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 kB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.00 MB');
  });
});

describe('describeSelection', () => {
  it('reports the range, block, and section of the caret', () => {
    const editor = buildEditorFromExtensions(
      defineExtension({
        dependencies: [RichTextExtension],
        name: 'flowdoc-debug-selection-test',
      }),
    );
    editor.update(
      () => {
        $getRoot().clear();
        const paragraph = $createParagraphNode();
        const text = $createTextNode('Debug me');
        paragraph.append(text);
        $getRoot().append(paragraph);
        const selection = $createRangeSelection();
        selection.anchor.set(text.getKey(), 3, 'text');
        selection.focus.set(text.getKey(), 3, 'text');
        $setSelection(selection);
      },
      {discrete: true},
    );

    const summary = describeSelection(editor);
    expect(summary).toMatchObject({type: 'range', sectionKey: null});
    if (summary.type === 'range') {
      expect(summary.anchor).toContain(':3');
    }
  });
});
