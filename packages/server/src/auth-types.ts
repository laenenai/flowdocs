/**
 * Access-control types shared by REST and the collaboration server.
 *
 * A token is scoped to one bucket and one folder-boundary prefix, and carries
 * the role the host backend granted for every document inside that scope. A
 * token may additionally narrow itself to one document with `documentId`.
 * Callers must never derive these values from request headers.
 */

export const DOCUMENT_ROLES = [
  'viewer',
  'commenter',
  'editor',
  'reviewer',
  'owner',
] as const;

export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

export type Capability = 'read' | 'comment' | 'write' | 'review' | 'owner';

export type Actor = {
  id: string;
  name: string;
  color?: string;
};

/**
 * Host-signed named-role assignments keyed by the published template id.
 *
 * The key is the template id verbatim (schemas allow `/`, so it is not a slug);
 * the values are ACL role keys declared by that template. The server resolves
 * these against the document's pinned manifest. A malformed claim fails token
 * verification instead of being silently ignored.
 */
export type TemplateRoleGrants = Record<string, string[]>;

export const TEMPLATE_ROLE_CLAIM_LIMITS = {
  /** Maximum number of template ids in one token. */
  templates: 20,
  /** Maximum number of role keys per template id. */
  rolesPerTemplate: 32,
  /** Maximum template-id length, in UTF-16 code units. */
  templateIdLength: 200,
} as const;

const TEMPLATE_ROLE_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
// C0 controls, DEL, and C1 controls are never part of a published id.
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** A `templateRoles` claim that is not an object of slug role arrays. */
export class TemplateRoleClaimError extends Error {
  constructor(message = 'Invalid templateRoles claim') {
    super(message);
    this.name = 'TemplateRoleClaimError';
  }
}

/**
 * Strictly parse a host-signed `templateRoles` claim.
 *
 * `undefined` means the claim is absent. Any other malformed value throws so
 * callers can fail the token closed. Limits match the host integration
 * contract: at most 20 template ids, 32 roles each, ids 1-200 characters with
 * no control characters, and role keys matching `^[a-z][a-z0-9-]{0,63}$`.
 */
export function parseTemplateRoleGrants(
  value: unknown,
): TemplateRoleGrants | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TemplateRoleClaimError('templateRoles must be an object');
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > TEMPLATE_ROLE_CLAIM_LIMITS.templates) {
    throw new TemplateRoleClaimError('Too many template ids in templateRoles');
  }

  const parsed: Array<[string, string[]]> = [];
  for (const [templateId, rawRoles] of entries) {
    if (
      templateId.length === 0 ||
      templateId.length > TEMPLATE_ROLE_CLAIM_LIMITS.templateIdLength ||
      CONTROL_CHARACTER_RE.test(templateId)
    ) {
      throw new TemplateRoleClaimError('Invalid template id in templateRoles');
    }
    if (!Array.isArray(rawRoles)) {
      throw new TemplateRoleClaimError('templateRoles values must be arrays');
    }
    if (rawRoles.length > TEMPLATE_ROLE_CLAIM_LIMITS.rolesPerTemplate) {
      throw new TemplateRoleClaimError('Too many roles for one template id');
    }

    const roles: string[] = [];
    for (const role of rawRoles) {
      if (typeof role !== 'string' || !TEMPLATE_ROLE_KEY_RE.test(role)) {
        throw new TemplateRoleClaimError('Invalid role key in templateRoles');
      }
      roles.push(role);
    }
    parsed.push([templateId, roles]);
  }

  // `Object.fromEntries` defines own properties, so a hostile key such as
  // `__proto__` cannot mutate the prototype chain.
  return Object.fromEntries(parsed);
}

export type TreeGrant = {
  treeId: string;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  /** Both bindings absent means tree-wide; either one means section-scoped. */
  nodeId?: string;
  documentId?: string;
};

export type AccessClaims = {
  actor: Actor;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  /** Optional document narrowing from the `doc` claim. */
  documentId?: string;
  /** Optional host-signed named-role assignments keyed by template id. */
  templateRoles?: TemplateRoleGrants;
  /** Canonical schema-3 tree grants; no role is inherited from `role`. */
  treeGrants?: TreeGrant[];
  /** Pre-cutover named node roles. Schema-3 tree resolution never reads these. */
  nodeRoles?: Record<string, string[]>;
  /** Token expiry as epoch milliseconds; absent for dev wildcard access. */
  expiresAt?: number;
  /** Internal dev-mode wildcard; never produced by JWT verification. */
  wildcard?: true;
};

export function isDocumentRole(value: unknown): value is DocumentRole {
  return (
    typeof value === 'string' &&
    (DOCUMENT_ROLES as readonly string[]).includes(value)
  );
}
