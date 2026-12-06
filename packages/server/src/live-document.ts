import type {Hocuspocus} from '@hocuspocus/server';
import type {Doc} from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';

export type LiveContext = {
  editor: ReturnType<typeof createHeadlessEditor>;
  document: Doc;
  transact: (fn: () => void) => Promise<void>;
};

/**
 * Open a headless editor bound to a live Hocuspocus document, run `fn`, and
 * release the binding and direct connection afterwards.
 */
export async function withLiveDocument<T>(
  hocuspocus: Hocuspocus,
  documentId: string,
  fn: (ctx: LiveContext) => T | Promise<T>,
  actor: Actor = getDevUser(),
  skipHistory = false,
): Promise<T> {
  const connection = await hocuspocus.openDirectConnection(documentId, {
    skipHistory,
    user: actor,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }

  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);

  try {
    return await fn({
      document,
      editor,
      transact: (write) =>
        connection.transact(() => {
          write();
        }),
    });
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}
