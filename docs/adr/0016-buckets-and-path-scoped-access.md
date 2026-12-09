# ADR 0016: Buckets, keys, and path-scoped access

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** ADR 0012, ADR 0019, ADR 0020

## Context

Documents were a flat global list. A collection service token could list every
document, and a document token granted access to one document with no notion of
where it lived. The product needs S3-like ergonomics and a real boundary.

## Decision

Documents have a stable `id` and an S3-style address `bucket/key`. Buckets are
security namespaces; keys are prefix paths with `/` separators, not real
folders. `UNIQUE (bucket, key)` is enforced.

A JWT carries `bucket`, `prefix`, `role`, and optionally `doc`:

- `prefix` is `""` or ends with `/`, so `/contracts/` never matches
  `/contracts-secret/`;
- a document is in scope when its bucket matches and its key starts with the
  prefix;
- an optional `doc` narrows the token to one document and cannot list;
- a document id outside the scope returns 404, not 403, to prevent
  enumeration.

Every document route applies the scope inside `requireDocumentAccess`, and the
Hocuspocus handshake applies the same check. Listing uses `prefix`,
`delimiter`, `max-keys`, and continuation tokens, with `commonPrefixes` for
S3-like browsing. Create and move are scope-checked; a move requires `owner`
and a token covering both source and destination, closes live connections, and
is audited.

A short-lived service-admin JWT administers buckets and cross-bucket moves.
A service JWT with a concrete bucket, prefix, and role is otherwise a normal
scoped credential for document and collaboration access, subject to the same
scope and capability checks. There is no tokenless or wildcard path: the host
issuer mints document or scope tokens, and the server always verifies them. The
flat `/api/documents` routes remain as deprecated single-bucket aliases.

## Consequences

- Bucket isolation applies to REST, Hocuspocus, comments, assets, history, and
  translations through one check.
- Existing documents backfill to `default/<id>`.
- Hosts must add `bucket` and `prefix` to minted JWTs; tokens without a scope
  fail closed.
- A move can invalidate old tokens if the document leaves their scope; live
  connections are closed and clients re-authenticate.
- One bucket per token is the v1 model; multi-bucket grants are deferred.
- Keys are mutable addresses; the document id remains the stable identity.

## References

- `docs/superpowers/specs/2026-12-05-buckets-keys-design.md`
- The implementation plan lives on the buckets branch with its code.
