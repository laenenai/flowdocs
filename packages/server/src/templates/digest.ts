import {createHash} from 'node:crypto';

import type {ProjectedSection} from './projection.js';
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
 *
 * Schema-2 callers pass the block's live section key so an approval is bound
 * to the section it was given in. Moving a block to another section changes
 * this digest (and therefore stales the old sign-off) even when the block's
 * text is unchanged. A `null` section keeps the schema-1 preimage byte-
 * identical.
 */
export function blockDigest(
  projection: BlockProjection,
  sectionKey: string | null = null,
): string {
  return sha256(
    sectionKey === null ? projection : {sectionKey, ...projection},
  );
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

function digestTuples(
  blocks: readonly BlockProjection[],
  requiredByBlockId: ReadonlyMap<string, boolean>,
  sectionKey: string | null = null,
): ManifestDigestBlock[] {
  return blocks.map((block) => ({
    blockId: block.blockId,
    type: block.type,
    required: requiredByBlockId.get(block.blockId) ?? false,
    digest: blockDigest(block, sectionKey),
  }));
}

/**
 * The manifest digest for a live document, selected by its persisted
 * `digest_version`.
 *
 * Version 1 is byte-identical to `manifestDigest` over the flat block list, so
 * existing schema-1 approvals never change. Version 2 binds the canonical
 * section structure: keys, section order, block membership, and the same block
 * tuple, but not section labels or instructions. Moving a block between
 * sections therefore changes the digest even when the flattened block order
 * does not.
 */
export function manifestDigestForDocument({
  templateId,
  templateVersion,
  digestVersion,
  sections,
  blocks,
  requiredByBlockId,
}: {
  templateId: string;
  templateVersion: string;
  digestVersion: number;
  sections: ProjectedSection[] | null;
  blocks: readonly BlockProjection[];
  requiredByBlockId: ReadonlyMap<string, boolean>;
}): string {
  if (digestVersion === 1) {
    return manifestDigest(
      templateId,
      templateVersion,
      digestTuples(blocks, requiredByBlockId),
    );
  }
  if (digestVersion === 2) {
    if (sections === null) {
      throw new Error(
        'A schema-2 manifest digest requires the live section structure',
      );
    }
    // The live tree is authoritative. A stray root-level block is not part of
    // any section but must still change the digest rather than silently escape
    // the accepted bytes. An empty group is omitted so every existing
    // section-only digest keeps its bytes.
    const sectionBlockIds = new Set(
      sections.flatMap((section) =>
        section.blocks.map((block) => block.blockId),
      ),
    );
    const unsectioned = blocks.filter(
      (block) => !sectionBlockIds.has(block.blockId),
    );
    return sha256({
      digestVersion: 2,
      templateId,
      templateVersion,
      sections: sections.map((section) => ({
        key: section.key,
        blocks: digestTuples(section.blocks, requiredByBlockId, section.key),
      })),
      ...(unsectioned.length === 0
        ? {}
        : {
            unsectioned: digestTuples(
              unsectioned,
              requiredByBlockId,
              null,
            ),
          }),
    });
  }
  throw new Error(`Unsupported digest version: ${digestVersion}`);
}
