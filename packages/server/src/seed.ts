import {$createParagraphNode, $getRoot, type SerializedEditorState} from 'lexical';
import * as Y from 'yjs';

import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';

/**
 * A new document starts with one empty paragraph. The state is generated on
 * the server so two clients opening a new document cannot both bootstrap it.
 */
export function createInitialState(): Uint8Array {
  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'seed');

  try {
    editor.update(
      () => {
        const root = $getRoot();
        if (root.getChildrenSize() === 0) {
          root.append($createParagraphNode());
        }
      },
      {discrete: true},
    );
    return Y.encodeStateAsUpdate(doc);
  } finally {
    bound.dispose();
  }
}

export function readStateAsJSON(state: Uint8Array): SerializedEditorState {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'read');

  try {
    return editor.read('latest', () => editor.getEditorState().toJSON());
  } finally {
    bound.dispose();
  }
}
