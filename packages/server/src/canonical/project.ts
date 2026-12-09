import type {Hocuspocus} from '@hocuspocus/server';
import {$getRoot} from 'lexical';
import {
  validateCanonicalDocument,
  type CanonicalBlock,
  type CanonicalDocument,
} from 'flowdoc-canonical';

import {SERVICE_ACTOR} from '../auth.js';
import {withLiveDocument} from '../live-document.js';
import {withDocumentLock} from '../locks.js';
import {$isSectionNode} from '../section-node.js';
import {$blockToCanonical} from './blocks.js';
import {
  CanonicalTooLargeError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import {type CanonicalConversionContext} from './inline.js';

/** The document projection is rejected above eight mebibytes. */
export const MAX_CANONICAL_BYTES = 8 * 1024 * 1024;

/**
 * Project the live Lexical root into the flat canonical document format.
 * Level 1 is flat: a legacy sectioned document is rejected instead of
 * flattened or leaking a section key. Must run inside an active editor read.
 */
export function $documentToCanonical(
  ctx: CanonicalConversionContext,
): CanonicalDocument {
  const blocks: CanonicalBlock[] = [];
  for (const child of $getRoot().getChildren()) {
    if ($isSectionNode(child)) {
      throw new CanonicalUnsupportedNodeError('section', 'level 1 is flat');
    }
    blocks.push($blockToCanonical(child, ctx));
  }
  // The projection is the reference producer, so it validates its own output
  // instead of emitting a structurally broken document (for example, two
  // blocks that share an id).
  return validateCanonicalDocument({schemaVersion: 1, blocks});
}

/** Byte size of the canonical serialization, counted in UTF-8. */
export function canonicalByteLength(document: CanonicalDocument): number {
  return Buffer.byteLength(JSON.stringify(document), 'utf8');
}

/** Throw when the canonical serialization exceeds `maxBytes`. */
export function assertCanonicalWithinLimit(
  document: CanonicalDocument,
  maxBytes: number = MAX_CANONICAL_BYTES,
): void {
  const bytes = canonicalByteLength(document);
  if (bytes > maxBytes) {
    throw new CanonicalTooLargeError(bytes, maxBytes);
  }
}

/**
 * Read the live document under the per-document lock and the live room, then
 * enforce the canonical byte cap before returning it.
 */
export async function projectCanonicalDocument(
  hocuspocus: Hocuspocus,
  documentId: string,
  ctx: CanonicalConversionContext,
): Promise<CanonicalDocument> {
  const document = await withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor}) => editor.read('latest', () => $documentToCanonical(ctx)),
      SERVICE_ACTOR,
    ),
  );
  assertCanonicalWithinLimit(document);
  return document;
}
