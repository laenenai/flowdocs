# ADR 0013: Envelope encryption for documents, history, and images

- **Status:** Accepted
- **Date:** 2026-12-04
- **Related:** ADR 0006, ADR 0010, ADR 0014, ADR 0019

## Context

Postgres backups and object-storage buckets are realistic leak paths. A stolen
database snapshot currently contains readable document state and image bytes.
Titles, comments, and translations are separate metadata, but the document and
history payloads are the most sensitive.

## Decision

Use envelope encryption:

```text
OpenBao Transit KEK (production) or ENCRYPTION_DEV_KEY (local)
      │ wraps/unwraps
      ▼
per-document DEK (256-bit)
      │ AES-256-GCM
      ▼
document state and history
```

- `document_keys` stores one wrapped DEK per document; history shares it.
- A bounded in-process DEK cache zeroes removed keys and is cleared on
  recreation.
- New writes are always encrypted. Strict reads reject any remaining plaintext
  row; `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=true` is a non-production transition
  escape hatch.
- `npm run migrate:encryption` is an idempotent, per-document backfill with a
  backup as the rollback strategy.
- Image objects use app-level AES-GCM with a wrapped DEK. `thumb` and `medium`
  variants get their own DEK and AAD; the full object stays on
  `document_assets`.
- Uploads are capped at 10 MiB by default, hard-capped at 15 MiB. SVG is
  excluded. The object store holds ciphertext only; there are no presigned
  URLs. `GET /assets/:assetId?variant=…` is an authenticated proxy.
- Titles, comments, and translation snapshots remain plaintext in Postgres in
  this slice; encrypting them is follow-up work.

## Consequences

- A stolen Postgres backup or S3 bucket does not expose document or image
  plaintext.
- OpenBao becomes a runtime dependency; production uses AppRole or another
  managed identity and a token-renewal agent.
- Key rotation and crypto-shred must cover the document DEK and every variant
  DEK.
- A compromised application server or OpenBao instance is outside the threat
  model.
- The DEK cache is per process; multi-instance deletion/rotation needs shared
  invalidation or short TTLs (ADR 0020).

## References

- `docs/SECURITY.md` §3–5
- `packages/server/src/crypto.ts`, `crypto-cache.ts`, `assets.ts`
