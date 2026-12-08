/**
 * The single authority for document and section-scoped authorization.
 *
 * The resolver is pure: it reads verified claims plus the document's pinned
 * template manifest and returns a decision. REST content routes and the
 * requirements projection both call these functions, so UI hints and
 * enforcement cannot drift.
 *
 * V1 implements the authenticated base-role floor, template section grants,
 * and a default deny. Obligations and deny rules are reserved fields for the
 * future policy pipeline.
 */

import type {
  AccessClaims,
  DocumentRole,
} from '../auth-types.js';
import type {DocumentTemplateManifest} from './types.js';

/** The capabilities that can be granted per section. */
export type SectionCapability = 'read' | 'comment' | 'write' | 'review';

export type EffectiveCapabilities = Record<SectionCapability, boolean>;

export type PolicyReason = {
  code: string;
  message: string;
  target: 'document' | 'section' | 'block' | 'comment';
  remediation?: string;
};

export type PolicyObligation = {
  kind: 'reason_required' | 'second_approver' | 'notify';
  message: string;
};

export type PolicyDecision = {
  allow: boolean;
  reasons: PolicyReason[];
  obligations: PolicyObligation[];
};

export type PolicyTarget =
  | {kind: 'document'}
  | {kind: 'section'; key: string}
  | {
      kind: 'block';
      blockId: string;
      sectionKey: string | null;
      readonly: boolean;
      locked: boolean;
      lockOverrideRoles?: string[] | null;
    };

export type PolicyAction = 'read' | 'comment' | 'write' | 'review' | 'unlock';

const CAPABILITY_ORDER: readonly SectionCapability[] = [
  'read',
  'comment',
  'write',
  'review',
];

/**
 * The base token role is a document-wide floor. `owner` is the admin escape
 * hatch and has every section capability; it is not a manifest grant.
 */
const BASE_CAPABILITIES: Record<DocumentRole, readonly SectionCapability[]> = {
  viewer: ['read'],
  commenter: ['read', 'comment'],
  editor: ['read', 'comment', 'write'],
  reviewer: ['read', 'comment', 'review'],
  owner: ['read', 'comment', 'write', 'review'],
};

export function baseCapabilities(role: DocumentRole): EffectiveCapabilities {
  const granted = new Set<SectionCapability>(BASE_CAPABILITIES[role] ?? []);
  return toCapabilityRecord(granted);
}

function toCapabilityRecord(
  granted: ReadonlySet<SectionCapability>,
): EffectiveCapabilities {
  return {
    comment: granted.has('comment'),
    read: granted.has('read'),
    review: granted.has('review'),
    write: granted.has('write'),
  };
}

/**
 * Own-property lookup for the host-signed map. Template ids are untrusted
 * string keys, so `constructor`/`__proto__` must not resolve through the
 * prototype chain into a non-array value.
 */
function assignedTemplateRoles(
  claims: AccessClaims,
  templateId: string,
): string[] | undefined {
  const templateRoles = claims.templateRoles;
  if (
    templateRoles === undefined ||
    !Object.hasOwn(templateRoles, templateId)
  ) {
    return undefined;
  }
  return templateRoles[templateId];
}

/**
 * Resolve the capabilities named grants add to one section.
 *
 * Grants only count for the document's pinned template id and for a section
 * the pinned manifest declares. Unknown template ids, roles, and sections
 * grant nothing; they are never an error here because the host may be signing
 * for a different document type.
 */
export function templateRoleGrants(input: {
  claims: AccessClaims;
  templateId: string | null;
  manifest: DocumentTemplateManifest | null;
  sectionKey: string | null;
}): SectionCapability[] {
  const {claims, manifest, sectionKey, templateId} = input;
  if (templateId === null || manifest === null || sectionKey === null) {
    return [];
  }

  const assignedRoles = assignedTemplateRoles(claims, templateId);
  if (assignedRoles === undefined || assignedRoles.length === 0) {
    return [];
  }

  // Only sections the pinned template declares can carry a grant. A role that
  // names a section of another template version is inert here.
  const declared = manifest.sections?.some(
    (section) => section.key === sectionKey,
  );
  if (declared !== true) {
    return [];
  }

  const acl = manifest.acl;
  if (acl === undefined) {
    return [];
  }

  const granted = new Set<SectionCapability>();
  for (const roleKey of assignedRoles) {
    // `acl` is validated into a plain object; its prototype must never supply
    // a role for a key such as `constructor`.
    if (!Object.hasOwn(acl, roleKey)) {
      continue;
    }
    const role = acl[roleKey]!;
    if (!Object.hasOwn(role.sections, sectionKey)) {
      continue;
    }
    for (const capability of role.sections[sectionKey]!) {
      granted.add(capability);
    }
  }

  return CAPABILITY_ORDER.filter((capability) => granted.has(capability));
}

/**
 * Union the base role floor with the named grants for one section.
 *
 * `actorId`/`createdBy` are accepted so the same input shape can drive future
 * attribute rules; self-approval is an action decision, not a capability, and
 * is applied by `decideAction`.
 */
export function effectiveCapabilities(input: {
  claims: AccessClaims;
  templateId: string | null;
  manifest: DocumentTemplateManifest | null;
  sectionKey: string | null;
  actorId: string;
  createdBy: string | null;
}): EffectiveCapabilities {
  const granted = new Set<SectionCapability>(
    BASE_CAPABILITIES[input.claims.role] ?? [],
  );
  for (const capability of templateRoleGrants(input)) {
    granted.add(capability);
  }
  return toCapabilityRecord(granted);
}

function targetKind(target: PolicyTarget): PolicyReason['target'] {
  return target.kind;
}

function targetSectionKey(target: PolicyTarget): string | null {
  if (target.kind === 'section') {
    return target.key;
  }
  if (target.kind === 'block') {
    return target.sectionKey;
  }
  return null;
}

function reason(
  code: string,
  message: string,
  target: PolicyTarget,
  remediation?: string,
): PolicyReason {
  return {
    code,
    message,
    target: targetKind(target),
    ...(remediation === undefined ? {} : {remediation}),
  };
}

function allow(): PolicyDecision {
  return {allow: true, obligations: [], reasons: []};
}

function deny(reasonValue: PolicyReason): PolicyDecision {
  // V1 has no obligations; the field stays present for the future pipeline.
  return {allow: false, obligations: [], reasons: [reasonValue]};
}

function sectionNoun(target: PolicyTarget): string {
  switch (target.kind) {
    case 'block':
      return 'block';
    case 'section':
      return 'section';
    default:
      return 'document';
  }
}

/**
 * Whether the actor holds any role named in a section's lock override list,
 * scoped to the pinned template. An absent/empty list means any effective
 * editor may unlock.
 */
function holdsLockOverride(
  claims: AccessClaims,
  templateId: string | null,
  overrideRoles: readonly string[],
): boolean {
  if (templateId === null) {
    return false;
  }
  const assigned = assignedTemplateRoles(claims, templateId) ?? [];
  return overrideRoles.some((role) => assigned.includes(role));
}

/**
 * Decide one action against one target.
 *
 * Default deny. Self-approval is checked before the review capability so the
 * author always gets `SelfApproval` regardless of base or named roles.
 */
export function decideAction(input: {
  claims: AccessClaims;
  templateId: string | null;
  manifest: DocumentTemplateManifest | null;
  target: PolicyTarget;
  action: PolicyAction;
  actorId: string;
  createdBy: string | null;
}): PolicyDecision {
  const {action, target} = input;
  const capabilities = effectiveCapabilities({
    actorId: input.actorId,
    claims: input.claims,
    createdBy: input.createdBy,
    manifest: input.manifest,
    sectionKey: targetSectionKey(target),
    templateId: input.templateId,
  });

  if (action === 'read') {
    if (!capabilities.read) {
      return deny(
        reason(
          'ReadDenied',
          'You do not have read access to this document.',
          target,
          'Ask the document owner for access.',
        ),
      );
    }
    return allow();
  }

  if (action === 'comment') {
    if (!capabilities.comment) {
      return deny(
        reason(
          'CommentDenied',
          `You cannot comment on this ${sectionNoun(target)}.`,
          target,
          'Ask the document owner for comment access.',
        ),
      );
    }
    return allow();
  }

  if (action === 'write') {
    if (!capabilities.write) {
      return deny(
        reason(
          'WriteDenied',
          `You cannot edit this ${sectionNoun(target)}.`,
          target,
          'Ask the document owner for edit access to this section.',
        ),
      );
    }
    if (target.kind === 'block' && target.locked) {
      return deny(
        reason(
          'BlockLocked',
          'This block is locked. Unlock it before editing.',
          target,
          'Ask an owner or an authorised role to unlock it.',
        ),
      );
    }
    return allow();
  }

  if (action === 'review') {
    if (
      input.createdBy !== null &&
      input.actorId === input.createdBy
    ) {
      return deny(
        reason(
          'SelfApproval',
          target.kind === 'block'
            ? 'Authors cannot review their own blocks.'
            : 'Authors cannot review their own document.',
          target,
          'Ask another reviewer to review it.',
        ),
      );
    }
    if (!capabilities.review) {
      return deny(
        reason(
          'ReviewDenied',
          `You cannot review this ${sectionNoun(target)}.`,
          target,
          'Ask a reviewer or a section reviewer for help.',
        ),
      );
    }
    return allow();
  }

  // action === 'unlock'
  if (target.kind !== 'block') {
    return deny(
      reason(
        'UnlockDenied',
        'Only readonly blocks can be unlocked.',
        target,
      ),
    );
  }
  if (!capabilities.write) {
    return deny(
      reason(
        'UnlockDenied',
        'You cannot edit this section, so you cannot unlock its blocks.',
        target,
        'Ask the document owner for edit access to this section.',
      ),
    );
  }
  if (!target.readonly) {
    return deny(
      reason(
        'UnlockDenied',
        'This block is not read-only and cannot be unlocked.',
        target,
      ),
    );
  }

  const overrideRoles = target.lockOverrideRoles ?? null;
  if (input.claims.role === 'owner') {
    return allow();
  }
  if (overrideRoles === null || overrideRoles.length === 0) {
    return allow();
  }
  if (holdsLockOverride(input.claims, input.templateId, overrideRoles)) {
    return allow();
  }
  return deny(
    reason(
      'UnlockDenied',
      'Your role cannot unlock this block.',
      target,
      'Ask an owner or a role named in the section lock override.',
    ),
  );
}
