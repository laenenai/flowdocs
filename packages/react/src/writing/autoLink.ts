import {
  $createAutoLinkNode,
  $isLinkNode,
  autoLinkEmailMatcher,
  autoLinkUrlMatcher,
  type LinkMatcher,
} from '@lexical/link';
import {
  $createRangeSelection,
  $createTextNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setSelection,
  TextNode,
  type LexicalEditor,
} from 'lexical';

const MATCHERS: LinkMatcher[] = [autoLinkUrlMatcher, autoLinkEmailMatcher];
/** A URL must be followed only by separators (or the caret) to link. */
const TRAILING_SEPARATOR = /^[.,;:!?)\]}\s]*$/;
const LEADING_SEPARATOR = /(^|[\s([{])$/;

/**
 * Auto-link only the text the writer is currently editing. The stock Lexical
 * auto-link transform also rewrites URLs in a document when it is opened,
 * which would change an approved document's digest. This transform checks that
 * the caret is inside the changed text node and that the URL is the last
 * thing before the caret, so existing prose and remote updates stay untouched.
 */
export function registerTypedAutoLink(editor: LexicalEditor): () => void {
  return editor.registerNodeTransform(TextNode, (node) => {
    if (!editor.isEditable()) {
      return;
    }
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
      return;
    }
    if (selection.anchor.getNode() !== node || !$isTextNode(node)) {
      return;
    }
    if (!node.isSimpleText()) {
      return;
    }
    const parent = node.getParent();
    if (parent === null || $isLinkNode(parent)) {
      return;
    }

    const text = node.getTextContent();
    const caret = selection.anchor.offset;

    for (const matcher of MATCHERS) {
      const match = matcher(text);
      if (match === null) {
        continue;
      }
      const before = text.slice(0, match.index);
      const after = text.slice(match.index + match.length);
      const matchEnd = match.index + match.length;
      // Wait for a separator after the URL: linking on every keystroke would
      // capture a partial address like `https://example.c` while it is still
      // being typed.
      if (
        after === '' ||
        !LEADING_SEPARATOR.test(before) ||
        !TRAILING_SEPARATOR.test(after)
      ) {
        continue;
      }
      if (caret < matchEnd || caret > matchEnd + after.length) {
        continue;
      }

      const beforeNode = before === '' ? null : $createTextNode(before);
      const afterNode = after === '' ? null : $createTextNode(after);
      const link = $createAutoLinkNode(match.url);
      link.append($createTextNode(match.text));

      node.insertBefore(link);
      if (beforeNode !== null) {
        link.insertBefore(beforeNode);
      }
      if (afterNode !== null) {
        link.insertAfter(afterNode);
      }
      node.remove();

      const target =
        caret <= match.index
          ? beforeNode
          : caret <= matchEnd
            ? link.getFirstChild()
            : afterNode;
      if ($isTextNode(target)) {
        const offset =
          target === beforeNode
            ? caret
            : target === afterNode
              ? caret - matchEnd
              : Math.min(caret - match.index, match.text.length);
        const next = $createRangeSelection();
        next.anchor.set(target.getKey(), offset, 'text');
        next.focus.set(target.getKey(), offset, 'text');
        $setSelection(next);
      }
      return;
    }
  });
}
