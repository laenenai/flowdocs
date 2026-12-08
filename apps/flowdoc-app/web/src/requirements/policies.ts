import type { BlockPolicyMap, SectionPolicyMap } from 'flowdoc';
import { localizedText } from '../api/text';
import type { RequirementsProjection } from '../api/types';

/**
 * The editor and the checklist share one projection; the editor only needs the
 * policy slice it enforces, mapped to the shape its public props expose.
 */
export function sectionPolicies(
  projection: RequirementsProjection | null,
): SectionPolicyMap | undefined {
  const sections = projection?.sections;
  if (sections === undefined || sections.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    sections.map((section) => [
      section.key,
      {
        capabilities: section.capabilities,
        canUnlock: section.canUnlock,
        instructions: localizedText(section.instructions) || null,
        key: section.key,
        label: localizedText(section.label) || section.key,
        requiredMet: section.requiredMet,
        requiredTotal: section.requiredTotal,
      },
    ]),
  );
}

/**
 * The lock and instruction state the editor enforces per addressable block.
 * Keys are block ids, the address the editor's nodes carry.
 */
export function blockPolicies(
  projection: RequirementsProjection | null,
): BlockPolicyMap | undefined {
  const blocks = projection?.blocks;
  if (blocks === undefined || blocks.length === 0) {
    return undefined;
  }
  return Object.fromEntries(
    blocks.map((block) => [
      block.blockId,
      {
        blockId: block.blockId,
        instructions: localizedText(block.instructions) || null,
        label: localizedText(block.label) || 'Untitled block',
        locked: block.locked,
      },
    ]),
  );
}
