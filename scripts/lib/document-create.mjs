/**
 * Tree-v1 document creation returns an envelope:
 * `{document, treeVersion, rootId, template, placementMap}`.
 * Smoke scripts must read `document` rather than the pre-tree-v1 top-level
 * `{id, bucket, key, title}` document shape.
 */
export function unwrapCreatedDocument(body) {
  const document = body?.document;
  if (!document || typeof document.id !== 'string' || document.id === '') {
    throw new Error(
      `document create did not return the canonical \`document\` envelope: ${JSON.stringify(body)}`,
    );
  }
  return document;
}
