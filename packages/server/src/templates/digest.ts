import {createHash} from 'node:crypto';

import type {BlockProjection} from './types.js';
import {canonicalJson} from './validate.js';

/**
 * The manifest digest input for one live block. `type` comes from the live
 * projection; `required` comes from the template position (or `false` for an
 * untracked block).
 */
export type ManifestDigestBlock = {
  blockId: string;
  type: string;
  required: boolean;
  digest: string;
};

function sha256(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

/**
 * SHA-256 over the canonical JSON projection. Comment marks and other
 * non-content state are already absent from the projection, so adding a
 * comment cannot stale an approval.
 */
export function blockDigest(projection: BlockProjection): string {
  return sha256(projection);
}

/**
 * SHA-256 over the template identity and the ordered block tuples. Reordering,
 * adding, deleting, or editing a block changes this digest; acceptance pins it.
 */
export function manifestDigest(
  templateId: string,
  templateVersion: string,
  blocks: readonly ManifestDigestBlock[],
): string {
  return sha256({
    templateId,
    templateVersion,
    blocks: blocks.map((block) => ({
      blockId: block.blockId,
      type: block.type,
      required: block.required,
      digest: block.digest,
    })),
  });
}
