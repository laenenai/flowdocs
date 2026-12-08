import {describe, expect, it} from 'vitest';

import type {AccessClaims, DocumentRole} from '../auth-types.js';
import {
  decideAction,
  effectiveCapabilities,
  templateRoleGrants,
  type EffectiveCapabilities,
  type PolicyTarget,
} from './policy.js';
import type {DocumentTemplateManifest} from './types.js';

const TEMPLATE_ID = 'vendor-policy';

/**
 * A manifest in its normalized (validated) form: ACL capabilities use the
 * internal `write` vocabulary and already include the implied read/comment
 * capabilities.
 */
const manifest: DocumentTemplateManifest = {
  schema: 2,
  id: TEMPLATE_ID,
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Vendor policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {key: 'legal', label: {en: 'Legal'}},
    {key: 'standard', label: {en: 'Standard terms'}, lockOverrideRoles: []},
    {key: 'constructor', label: {en: 'Constructor section'}},
    {
      key: 'restricted',
      label: {en: 'Restricted'},
      lockOverrideRoles: ['auditor'],
    },
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['read', 'comment', 'write', 'review']},
    },
    'legal-person': {
      label: {en: 'Legal counsel'},
      sections: {
        finance: ['read'],
        legal: ['read', 'comment', 'write', 'review'],
      },
    },
    auditor: {
      label: {en: 'Auditor'},
      sections: {finance: ['read', 'review'], restricted: ['read', 'review']},
    },
  },
  blocks: [],
  checks: [],
};

type ClaimsInput = {
  role: DocumentRole;
  actorId?: string;
  templateRoles?: Record<string, string[]>;
};

function claims({
  role,
  actorId = 'user-1',
  templateRoles,
}: ClaimsInput): AccessClaims {
  return {
    actor: {id: actorId, name: actorId},
    bucket: 'acme',
    prefix: '',
    role,
    ...(templateRoles === undefined ? {} : {templateRoles}),
  };
}

function capsFor(
  role: DocumentRole,
  sectionKey: string | null,
  templateRoles?: Record<string, string[]>,
): EffectiveCapabilities {
  return effectiveCapabilities({
    actorId: 'user-1',
    claims: claims({role, templateRoles}),
    createdBy: 'user-2',
    manifest,
    sectionKey,
    templateId: TEMPLATE_ID,
  });
}

function sectionTarget(key: string): PolicyTarget {
  return {kind: 'section', key};
}

function blockTarget(
  overrides: Partial<Extract<PolicyTarget, {kind: 'block'}>> = {},
): PolicyTarget {
  return {
    blockId: 'block-1',
    kind: 'block',
    locked: false,
    readonly: false,
    sectionKey: 'finance',
    ...overrides,
  };
}

const EXPECTED_BASE: Record<DocumentRole, EffectiveCapabilities> = {
  viewer: {comment: false, read: true, review: false, write: false},
  commenter: {comment: true, read: true, review: false, write: false},
  editor: {comment: true, read: true, review: false, write: true},
  reviewer: {comment: true, read: true, review: true, write: false},
  owner: {comment: true, read: true, review: true, write: true},
};

describe('effectiveCapabilities', () => {
  it.each(Object.keys(EXPECTED_BASE) as DocumentRole[])(
    'maps the %s base role to its document-wide floor',
    (role) => {
      expect(capsFor(role, 'finance')).toEqual(EXPECTED_BASE[role]);
    },
  );

  it('adds a section edit grant to a commenter without widening other sections', () => {
    const templateRoles = {[TEMPLATE_ID]: ['finance-reviewer']};
    const finance = capsFor('commenter', 'finance', templateRoles);
    const legal = capsFor('commenter', 'legal', templateRoles);

    expect(finance).toMatchObject({comment: true, write: true, review: true});
    expect(legal).toMatchObject({comment: true, write: false, review: false});
  });

  it('ignores roles for another template', () => {
    expect(
      capsFor('viewer', 'finance', {other: ['finance-reviewer']}).write,
    ).toBe(false);
  });

  it('ignores an unknown role key', () => {
    expect(capsFor('viewer', 'finance', {[TEMPLATE_ID]: ['ghost']}).write).toBe(
      false,
    );
  });

  it('grants nothing for a section the manifest does not declare', () => {
    expect(
      capsFor('viewer', 'ghost-section', {[TEMPLATE_ID]: ['finance-reviewer']})
        .write,
    ).toBe(false);
  });

  it('grants nothing at document scope', () => {
    expect(
      capsFor('viewer', null, {[TEMPLATE_ID]: ['finance-reviewer']}),
    ).toEqual(EXPECTED_BASE.viewer);
  });

  it('keeps the base role as a floor that named grants cannot subtract', () => {
    // An editor edits every section even where the ACL grants only read.
    expect(capsFor('editor', 'legal')).toMatchObject({comment: true, write: true});
    // A commenter keeps the document-wide comment right.
    expect(
      capsFor('commenter', 'finance', {[TEMPLATE_ID]: ['legal-person']}),
    ).toMatchObject({comment: true, read: true, write: false});
  });

  it('falls back to the base role when there is no pinned manifest', () => {
    const caps = effectiveCapabilities({
      actorId: 'user-1',
      claims: claims({
        role: 'commenter',
        templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
      }),
      createdBy: 'user-2',
      manifest: null,
      sectionKey: 'finance',
      templateId: TEMPLATE_ID,
    });
    expect(caps).toEqual(EXPECTED_BASE.commenter);
  });

  it('returns the union of every matching role grant', () => {
    const caps = capsFor('commenter', 'finance', {
      [TEMPLATE_ID]: ['finance-reviewer', 'legal-person'],
    });
    expect(caps).toEqual({comment: true, read: true, review: true, write: true});

    const reviewOnly = templateRoleGrants({
      claims: claims({role: 'commenter', templateRoles: {[TEMPLATE_ID]: ['auditor']}}),
      manifest,
      sectionKey: 'finance',
      templateId: TEMPLATE_ID,
    });
    expect(reviewOnly).toEqual(['read', 'review']);
  });

  it('ignores grants when the template id does not match the pinned id', () => {
    const caps = effectiveCapabilities({
      actorId: 'user-1',
      claims: claims({
        role: 'commenter',
        templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
      }),
      createdBy: 'user-2',
      manifest,
      sectionKey: 'finance',
      templateId: 'another-template',
    });
    expect(caps).toEqual(EXPECTED_BASE.commenter);
  });

  it('treats a prototype-named role key as no grant instead of throwing', () => {
    expect(() =>
      capsFor('viewer', 'finance', {[TEMPLATE_ID]: ['constructor']}),
    ).not.toThrow();
    expect(
      capsFor('viewer', 'finance', {[TEMPLATE_ID]: ['constructor']}),
    ).toEqual(EXPECTED_BASE.viewer);
  });

  it.each(['constructor', '__proto__'] as const)(
    'does not resolve template id %s through the prototype chain',
    (templateId) => {
      const caps = effectiveCapabilities({
        actorId: 'user-1',
        claims: claims({
          role: 'viewer',
          // A plain object with no own property for the requested id.
          templateRoles: {other: ['finance-reviewer']},
        }),
        createdBy: 'user-2',
        manifest,
        sectionKey: 'finance',
        templateId,
      });
      expect(caps).toEqual(EXPECTED_BASE.viewer);
    },
  );

  it('treats a prototype-named section key as no grant instead of throwing', () => {
    expect(() =>
      capsFor('viewer', 'constructor', {
        [TEMPLATE_ID]: ['finance-reviewer'],
      }),
    ).not.toThrow();
    expect(
      capsFor('viewer', 'constructor', {
        [TEMPLATE_ID]: ['finance-reviewer'],
      }),
    ).toEqual(EXPECTED_BASE.viewer);
  });
});

describe('decideAction', () => {
  it('allows read for every base role', () => {
    for (const role of Object.keys(EXPECTED_BASE) as DocumentRole[]) {
      expect(
        decideAction({
          action: 'read',
          actorId: 'user-1',
          claims: claims({role}),
          createdBy: 'user-2',
          manifest,
          target: sectionTarget('finance'),
          templateId: TEMPLATE_ID,
        }),
      ).toEqual({allow: true, obligations: [], reasons: []});
    }
  });

  it('denies a comment without the comment capability', () => {
    const decision = decideAction({
      action: 'comment',
      actorId: 'user-1',
      claims: claims({role: 'viewer'}),
      createdBy: 'user-2',
      manifest,
      target: blockTarget(),
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('CommentDenied');
    expect(decision.obligations).toEqual([]);
  });

  it('denies a write without the write capability', () => {
    const decision = decideAction({
      action: 'write',
      actorId: 'user-1',
      claims: claims({role: 'commenter'}),
      createdBy: 'user-2',
      manifest,
      target: sectionTarget('finance'),
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('WriteDenied');
  });

  it('lets a named section writer edit only their section', () => {
    const sectionWriter = claims({
      role: 'commenter',
      templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
    });
    const base = {
      action: 'write' as const,
      actorId: 'user-1',
      claims: sectionWriter,
      createdBy: 'user-2',
      manifest,
      templateId: TEMPLATE_ID,
    };

    expect(
      decideAction({...base, target: sectionTarget('finance')}).allow,
    ).toBe(true);
    const denied = decideAction({...base, target: sectionTarget('legal')});
    expect(denied.allow).toBe(false);
    expect(denied.reasons[0]?.code).toBe('WriteDenied');
  });

  it('denies writes to a locked block even for the owner', () => {
    const decision = decideAction({
      action: 'write',
      actorId: 'user-1',
      claims: claims({role: 'owner'}),
      createdBy: 'user-2',
      manifest,
      target: blockTarget({locked: true, readonly: true}),
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('BlockLocked');
    expect(decision.reasons[0]?.target).toBe('block');
  });

  it('lets a section reviewer review their section but not another', () => {
    const sectionReviewer = claims({
      role: 'commenter',
      templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
    });
    const base = {
      action: 'review' as const,
      actorId: 'user-1',
      claims: sectionReviewer,
      createdBy: 'user-2',
      manifest,
      templateId: TEMPLATE_ID,
    };

    expect(
      decideAction({...base, target: blockTarget({sectionKey: 'finance'})}).allow,
    ).toBe(true);
    const denied = decideAction({
      ...base,
      target: blockTarget({sectionKey: 'legal'}),
    });
    expect(denied.allow).toBe(false);
    expect(denied.reasons[0]?.code).toBe('ReviewDenied');
  });

  it('keeps a base reviewer able to review every section', () => {
    expect(
      decideAction({
        action: 'review',
        actorId: 'user-1',
        claims: claims({role: 'reviewer'}),
        createdBy: 'user-2',
        manifest,
        target: blockTarget({sectionKey: 'legal'}),
        templateId: TEMPLATE_ID,
      }).allow,
    ).toBe(true);
  });

  it('does not let a section review grant approve the whole document', () => {
    const decision = decideAction({
      action: 'review',
      actorId: 'user-1',
      claims: claims({
        role: 'commenter',
        templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
      }),
      createdBy: 'user-2',
      manifest,
      target: {kind: 'document'},
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('ReviewDenied');
  });

  it('keeps the author out of review decisions', () => {
    const decision = decideAction({
      action: 'review',
      actorId: 'author',
      claims: claims({role: 'owner', actorId: 'author'}),
      createdBy: 'author',
      manifest,
      target: blockTarget(),
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('SelfApproval');
  });

  it('keeps the author out of review even with a named review grant', () => {
    const decision = decideAction({
      action: 'review',
      actorId: 'author',
      claims: claims({
        actorId: 'author',
        role: 'commenter',
        templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
      }),
      createdBy: 'author',
      manifest,
      target: blockTarget(),
      templateId: TEMPLATE_ID,
    });
    expect(decision.allow).toBe(false);
    expect(decision.reasons[0]?.code).toBe('SelfApproval');
  });

  describe('unlock', () => {
    const unlockBase = {
      action: 'unlock' as const,
      actorId: 'user-1',
      claims: claims({role: 'editor'}),
      createdBy: 'user-2',
      manifest,
      templateId: TEMPLATE_ID,
    };

    it('lets the base owner unlock a readonly block', () => {
      expect(
        decideAction({
          ...unlockBase,
          claims: claims({role: 'owner'}),
          target: blockTarget({locked: true, readonly: true}),
        }).allow,
      ).toBe(true);
    });

    it('lets an editor unlock when the section has no override list', () => {
      expect(
        decideAction({
          ...unlockBase,
          target: blockTarget({
            locked: true,
            readonly: true,
            sectionKey: 'legal',
          }),
        }).allow,
      ).toBe(true);
    });

    it('treats an empty override list as no override list', () => {
      expect(
        decideAction({
          ...unlockBase,
          target: blockTarget({
            locked: true,
            readonly: true,
            sectionKey: 'standard',
          }),
        }).allow,
      ).toBe(true);
    });

    it('denies an editor when the override list names another role', () => {
      const decision = decideAction({
        ...unlockBase,
        target: blockTarget({
          locked: true,
          lockOverrideRoles: ['finance-reviewer'],
          readonly: true,
          sectionKey: 'finance',
        }),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('lets a named override role unlock its section', () => {
      expect(
        decideAction({
          ...unlockBase,
          claims: claims({
            role: 'commenter',
            templateRoles: {[TEMPLATE_ID]: ['finance-reviewer']},
          }),
          target: blockTarget({
            locked: true,
            lockOverrideRoles: ['finance-reviewer'],
            readonly: true,
            sectionKey: 'finance',
          }),
        }).allow,
      ).toBe(true);
    });

    it('does not let a role from another template satisfy the override list', () => {
      const decision = decideAction({
        ...unlockBase,
        claims: claims({
          role: 'commenter',
          templateRoles: {other: ['finance-reviewer']},
        }),
        target: blockTarget({
          locked: true,
          lockOverrideRoles: ['finance-reviewer'],
          readonly: true,
          sectionKey: 'finance',
        }),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('does not resolve a lock override through a prototype-named template id', () => {
      const decision = decideAction({
        ...unlockBase,
        claims: claims({
          role: 'editor',
          templateRoles: {other: ['finance-reviewer']},
        }),
        target: blockTarget({
          locked: true,
          lockOverrideRoles: ['finance-reviewer'],
          readonly: true,
          sectionKey: 'finance',
        }),
        templateId: 'constructor',
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('denies an override role that lacks write on the section', () => {
      const decision = decideAction({
        ...unlockBase,
        claims: claims({
          role: 'commenter',
          templateRoles: {[TEMPLATE_ID]: ['auditor']},
        }),
        target: blockTarget({
          locked: true,
          lockOverrideRoles: ['auditor'],
          readonly: true,
          sectionKey: 'restricted',
        }),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('denies unlocking a block that is not readonly', () => {
      const decision = decideAction({
        ...unlockBase,
        target: blockTarget({locked: false, readonly: false}),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('denies unlocking without effective write on the section', () => {
      const decision = decideAction({
        ...unlockBase,
        claims: claims({role: 'viewer'}),
        target: blockTarget({locked: true, readonly: true}),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });

    it('denies unlock for a non-block target', () => {
      const decision = decideAction({
        ...unlockBase,
        target: sectionTarget('finance'),
      });
      expect(decision.allow).toBe(false);
      expect(decision.reasons[0]?.code).toBe('UnlockDenied');
    });
  });
});
