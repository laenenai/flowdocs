import {
  $createParagraphNode,
  $getRoot,
  $parseSerializedNode,
  type SerializedEditorState,
} from 'lexical';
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

/**
 * Offline JSON→Yjs conversion for imports: the offline mirror of
 * `restoreDocumentFromJSON`. Builds a fresh Y.Doc, replays the validated
 * serialized state through a headless editor, and returns the update bytes.
 * Never touches the network, storage, or a live document; block ids, marks,
 * and unknown `$` state survive because the same headless editor and
 * binding render the live document.
 */
export function createYStateFromJSON(
  json: SerializedEditorState,
): Uint8Array {
  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'flowdoc-import');

  try {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const children = json.root?.children ?? [];
        for (const child of children) {
          root.append($parseSerializedNode(child));
        }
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
