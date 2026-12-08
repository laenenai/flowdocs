import type {TreeTemplateRef} from './default-tree.js';
import {
  parseTreeTemplateManifest,
  type TreeTemplateManifest,
} from './tree-manifest.js';

/**
 * Copy one standalone tree manifest into a new standalone identity.
 *
 * The clone is a one-time deep value copy: `structuredClone` duplicates every
 * role, capability, policy, section type, placement, and content descriptor,
 * the given identity replaces `id`/`version`, and the SAME canonical validator
 * (`parseTreeTemplateManifest`) reparses the result — there is no separate or
 * weaker clone validator, and no source pointer, lineage, subscription, or
 * merge relationship is stored anywhere.
 *
 * Consequences are deliberate: editing or publishing the clone never changes
 * the source or a sibling clone, and a later source publication never
 * changes an existing clone. A clone improves only by publishing its own new
 * immutable version and explicitly upgrading trees.
 */
export function cloneTreeManifest(
  source: TreeTemplateManifest,
  identity: TreeTemplateRef,
): TreeTemplateManifest {
  if (identity.id === source.id && identity.version === source.version) {
    throw new Error(
      'clone identity must be a new template id and version, not the source identity',
    );
  }
  const copy = structuredClone(source);
  copy.id = identity.id;
  copy.version = identity.version;
  return parseTreeTemplateManifest(copy);
}
