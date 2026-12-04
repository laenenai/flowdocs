/**
 * Access-control types shared by REST and the collaboration server.
 *
 * A token is scoped to one document and carries the role the host backend
 * granted for that document. Callers must never derive these values from
 * request headers.
 */

export const DOCUMENT_ROLES = [
  'viewer',
  'commenter',
  'editor',
  'owner',
] as const;

export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

export type Capability = 'read' | 'comment' | 'write' | 'owner';

export type Actor = {
  id: string;
  name: string;
  color?: string;
};

export type AccessClaims = {
  actor: Actor;
  documentId: string;
  role: DocumentRole;
};

export function isDocumentRole(value: unknown): value is DocumentRole {
  return (
    typeof value === 'string' &&
    (DOCUMENT_ROLES as readonly string[]).includes(value)
  );
}
