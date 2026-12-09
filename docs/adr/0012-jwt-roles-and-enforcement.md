# ADR 0012: JWT document roles, capabilities, and Hocuspocus enforcement

- **Status:** Accepted
- **Date:** 2026-12-04
- **Supersedes:** The MVP’s self-asserted actor identity (`DECISION_LOG` D9)
- **Related:** ADR 0016, ADR 0018

## Context

The MVP accepted actor id, name, and colour from the caller and had no real
access control. That is unsafe for a platform that stores private documents,
runs agents, and exposes history and comments.

## Decision

The host backend mints a short-lived, document-scoped JWT:

```json
{
  "sub": "user_123",
  "name": "Ada Lovelace",
  "color": "#2563eb",
  "doc": "2e9fd023-...",
  "role": "editor"
}
```

Verify signature (JWKS or public key), issuer, audience, expiry, the `doc`
binding, and a known role. Roles map to capabilities:

| Capability | Viewer | Commenter | Editor | Owner |
| --- | --- | --- | --- | --- |
| Read document/history/translation/assets | yes | yes | yes | yes |
| Comment | no | yes | yes | yes |
| Edit document/blocks | no | no | yes | yes |
| Restore history | no | no | yes | yes |
| Rename/delete | no | no | no | yes |
| Upload/delete assets | no | no | yes | yes |

`requireDocumentAccess(req, documentId, capability)` is the single REST
authorization funnel. Hocuspocus uses the same claims and sets
`connection.readOnly = true` for roles without write capability. Agent writes
go through the same server path.

Collection create/list accepts any scoped JWT with the required capability;
bucket administration and cross-bucket moves require a short-lived service-admin
JWT. Document routes and Hocuspocus accept a scoped service JWT through the
normal document-access checks, not a blanket exclusion. The earlier dev-mode
branch was removed by the 2026-12-09 JWT-only auth design: the server always
verifies JWTs and has no tokenless or self-asserted-identity path.
`AUTH_DISABLE_COLLECTION_ROUTES=true` disables the deprecated collection
aliases.

## Consequences

- Actor identity always comes from verified claims, never headers or body
  fields.
- A token for document A cannot open document B.
- Read-only viewers and commenters cannot write over Hocuspocus.
- The host must mint tokens and rotate keys; token lifetime and reconnect
  behaviour are host concerns.
- Buckets extend the token with `bucket` and `prefix` claims (ADR 0016).
- Service administration is a short-lived JWT claim, not a static
  document-content credential.

## References

- `docs/SECURITY.md` §1–2
- `packages/server/src/auth.ts`
