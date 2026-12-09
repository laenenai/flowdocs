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
  /** Canonical schema-1 tree grants; no role is inherited from `role`. */
  treeGrants?: TreeGrant[];
  /** Pre-cutover named node roles. Schema-3 tree resolution never reads these. */
  nodeRoles?: Record<string, string[]>;
  /** Token expiry as epoch milliseconds; absent for dev wildcard access. */
  expiresAt?: number;
  /** Short-lived service-account token; never grants privacy administration alone. */
  service?: true;
  /** Service-account administration flag; requires `service` and the owner role. */
  admin?: true;
  /** Internal dev-mode wildcard; never produced by JWT verification. */
  wildcard?: true;
};

export function isDocumentRole(value: unknown): value is DocumentRole {
  return (
    typeof value === 'string' &&
    (DOCUMENT_ROLES as readonly string[]).includes(value)
  );
}
