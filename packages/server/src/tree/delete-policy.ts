/**
 * Delete policy for documents that participate in a tree.
 *
 * A tree container owns the structure of many section content documents, and
 * section content is referenced by the node that holds it. Deleting either
 * one through the ordinary document route would silently corrupt the tree or
 * permanently retained content, so both are rejected before any row is removed.
 */

import {HttpError} from '../types.js';

/** The tree membership questions the policy needs, injectable for tests. */
export type DeletePolicyLookup = {
  isTreeContainer(documentId: string): Promise<boolean>;
  isTreeContentDocument(documentId: string): Promise<boolean>;
};

/**
 * Throws when the document may not take the ordinary delete path: tree
 * containers first (`TreeContainerDeleteNotSupported`), then section
 * content (`TreeContentInUse`). Resolves for a document outside any tree.
 */
export async function assertDocumentDeleteAllowed(
  documentId: string,
  lookup: DeletePolicyLookup,
): Promise<void> {
  if (await lookup.isTreeContainer(documentId)) {
    throw new HttpError(
      409,
      'This document is the container of a document tree and cannot be deleted',
      'TreeContainerDeleteNotSupported',
    );
  }
  if (await lookup.isTreeContentDocument(documentId)) {
    throw new HttpError(
      409,
      'This document is section content in a document tree; delete the section first',
      'TreeContentInUse',
    );
  }
}
