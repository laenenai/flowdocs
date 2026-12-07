import {pool} from '../db-pool.js';

/**
 * Persist the live section membership of a tracked block after it leaves the
 * tree. The registry row is not the authority (the live tree is), but a deleted
 * block has no live location: restore and the unlock fallback read this hint
 * until the block reappears. The live section at delete time is the only
 * reliable value, so the delete path writes it inside the document lock.
 */
export async function recordBlockSection(
  documentId: string,
  blockId: string,
  sectionKey: string | null,
): Promise<void> {
  await pool.query(
    `UPDATE document_blocks
        SET section_key = $3
      WHERE document_id = $1 AND block_id = $2
        AND section_key IS DISTINCT FROM $3`,
    [documentId, blockId, sectionKey],
  );
}
