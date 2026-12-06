const chains = new Map<string, Promise<unknown>>();

/**
 * Serialize server-side writes per document. Hocuspocus documents are
 * in-memory; two markdown imports on the same document must not build two
 * headless bindings at the same time.
 */
export function withDocumentLock<T>(
  documentId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = chains.get(documentId) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  // The chain must not retain (and leave unhandled) the caller's rejection;
  // `next` still rejects for the caller, while `tracked` only sequences work.
  const tracked = next
    .catch(() => undefined)
    .finally(() => {
      if (chains.get(documentId) === tracked) {
        chains.delete(documentId);
      }
    });
  chains.set(documentId, tracked);
  return next;
}
