import {createHash} from 'node:crypto';

import type {BlockProjection} from '../templates/types.js';
import {canonicalJson} from '../templates/validate.js';

/** The block-row metadata bound into a section digest. */
export type SectionDigestBlock = {
  blockKey: string;
  ordinal: number;
  required: boolean;
  readonly: boolean;
  locked: boolean;
};

/** The workflow identity in force when a section digest is taken. */
export type SectionDigestWorkflow = {id: string; version: number} | null;

export type SectionDigestInput = {
  label: string;
  workflow: SectionDigestWorkflow;
  blocks: readonly SectionDigestBlock[];
  content: readonly BlockProjection[];
};

function sha256(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

/**
 * The live `block_id` is excluded: restore and template upgrades may re-key
 * block ids without changing the authored content, and an approval must
 * survive that re-key. `block_key` remains bound through the block rows.
 */
function contentForDigest(projection: BlockProjection): Record<string, unknown> {
  const content: Record<string, unknown> = {...projection};
  delete content.blockId;
  return content;
}

/** Bound content digest for one block, excluding its live block id. */
export function blockContentDigest(projection: BlockProjection): string {
  return sha256(contentForDigest(projection));
}

/**
 * SHA-256 over the canonical section preimage: the section label, the
 * workflow identity in force, every block row's manifest metadata in order,
 * and the ordered live projection. Live block ids are intentionally excluded
 * from both sides of the binding.
 */
export function sectionDigest(input: SectionDigestInput): string {
  return sha256({
    label: input.label,
    workflow: input.workflow,
    blocks: input.blocks.map((block) => ({
      blockKey: block.blockKey,
      ordinal: block.ordinal,
      required: block.required,
      readonly: block.readonly,
      locked: block.locked,
    })),
    content: input.content.map(contentForDigest),
  });
}
