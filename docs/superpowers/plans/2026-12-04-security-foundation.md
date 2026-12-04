# Security Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce signed document access with roles, encrypt document/history content at rest with OpenBao-backed envelope encryption, and keep the sandbox working in dev mode.

**Architecture:** The host backend mints a short-lived JWT scoped to one document. The server verifies it against JWKS/public key, enforces capabilities in REST and Hocuspocus, and uses a per-document DEK for AES-256-GCM content encryption. OpenBao Transit wraps DEKs; a dev provider is available only outside production.

**Tech Stack:** TypeScript, `jose`, Node `crypto`, Express 5, Hocuspocus 4.9, Postgres, React 19, Playwright.

**Spec:** `docs/SECURITY.md`.

## Global Constraints

- No production plaintext fallback. `AUTH_MODE=jwt` and `ENCRYPTION_PROVIDER=openbao` are the production defaults.
- Dev auth/encryption must be impossible when `NODE_ENV=production`; fail startup if enabled.
- Validate JWT signature, `iss`, `aud`, `exp`, `nbf`, `doc`, and role.
- Bind tokens to one document; a token for A must fail on B.
- `viewer` and `commenter` WebSocket connections are read-only; Hocuspocus drops writes.
- AES-256-GCM nonce is 12 random bytes per encryption; AAD binds document id + content kind + version.
- Store wrapped DEK and key version; never store raw DEKs.
- No token in a URL query string; use `Authorization` or the Hocuspocus `token` option.
- No commits (no git repo).
- Keep Node for tests/dev.

## Review Focus

- Expired, wrong-audience, wrong-issuer, wrong-document, and tampered-signature tokens are rejected.
- Viewer/commenter cannot write document updates through a tampered WebSocket client.
- Owner-only rename/delete; editor-only content writes; commenter-only comment writes.
- Ciphertext tampering fails authentication and never returns plaintext.
- Missing/broken OpenBao fails closed; no silent plaintext write.
- Existing plaintext rows remain readable during migration, but all new writes are encrypted.

---

### Task 1: JWT verification and role enforcement

**Files:**
- Create: `packages/server/src/auth-types.ts`
- Create: `packages/server/src/auth-jwt.ts`
- Create: `packages/server/src/auth-dev.ts`
- Rewrite: `packages/server/src/auth.ts`
- Modify: `packages/server/src/env.ts`, `collab.ts`, `api.ts`
- Modify: `packages/react/src/types.ts`, `CollaborativeEditor.tsx`, `useCollaborationSession.ts`
- Modify: `apps/web/src/pages/DocumentPage.tsx`, `apps/web/src/api.ts`
- Test: `packages/server/src/auth.test.ts`, `scripts/e2e.mjs`

**Interfaces:**
- `type DocumentRole = 'viewer' | 'commenter' | 'editor' | 'owner'`
- `type Capability = 'read' | 'comment' | 'write' | 'owner'`
- `type Actor = {id: string; name: string; color?: string}`
- `type AccessClaims = {actor: Actor; documentId: string; role: DocumentRole}`
- `verifyAccessToken(token: string): Promise<AccessClaims>`
- `requireDocumentAccess(req, documentId, capability): Promise<AccessClaims>`
- `hasCapability(role, capability): boolean`
- `CollaborativeEditorProps.accessToken?: string`
- Dev endpoint: `POST /api/dev/token` body `{documentId, role, name?}` only when `AUTH_MODE=dev`.

- [ ] **Step 1: Add failing auth tests**
  Use `jose` `generateKeyPair`/`SignJWT` to test valid, expired, wrong audience, wrong issuer, wrong document, tampered signature, and role capability matrix.
- [ ] **Step 2: Run tests and verify failure.**
- [ ] **Step 3: Implement JWT verification**
  - `jose` `jwtVerify` with `createRemoteJWKSet(AUTH_JWKS_URL)` or `importSPKI` from `AUTH_PUBLIC_KEY_FILE`.
  - Validate claims; map to `AccessClaims`.
  - `AUTH_MODE=dev` uses an in-memory Ed25519 keypair and the dev token route; throw at startup if `NODE_ENV=production`.
- [ ] **Step 4: Enforce capabilities in REST**
  - `read`: GET document/blocks/markdown/history/comments/translations.
  - `comment`: POST/PATCH/DELETE comments and replies.
  - `write`: document markdown, block insert/replace/delete, history restore.
  - `owner`: rename/delete.
  - Actor comes from claims, never headers.
- [ ] **Step 5: Enforce in Hocuspocus**
  - `onAuthenticate`: verify token, require `documentName === claims.documentId`, set `connection.readOnly` for viewer/commenter, return `{user, role}`.
- [ ] **Step 6: Thread `accessToken` through React and sandbox**
  - `CollaborativeEditor` uses `accessToken` for the provider token when present.
  - Sandbox fetches a dev token per document in `AUTH_MODE=dev`; comments/translation adapters use `Authorization`.
- [ ] **Step 7: Run server tests, typecheck, E2E.**

---

### Task 2: Document and history envelope encryption

**Files:**
- Create: `packages/server/src/crypto-types.ts`
- Create: `packages/server/src/crypto-local.ts`
- Create: `packages/server/src/crypto-openbao.ts`
- Create: `packages/server/src/crypto.ts`
- Modify: `packages/server/src/db.ts`, `history-db.ts`, `history.ts`, `markdown.ts` (state reads/writes), `env.ts`
- Test: `packages/server/src/crypto.test.ts`, `scripts/crypto-smoke.mjs`

**Interfaces:**
- `type WrappedKey = {wrapped: string; keyVersion: number; provider: string}`
- `KeyProvider = {wrapKey(dek: Buffer, context: string): Promise<WrappedKey>; unwrapKey(wrapped: string, keyVersion: number, context: string): Promise<Buffer>}`
- `encryptBuffer(plaintext, context): Promise<EncryptedPayload>`
- `decryptBuffer(payload, context): Promise<Buffer>`
- `EncryptedPayload = {ciphertext: Buffer; nonce: Buffer; tag: Buffer; wrappedDek: string; keyVersion: number; provider: string; algorithm: 'aes-256-gcm'}`
- `getDocumentKey(documentId, existing?): Promise<{dek: Buffer; wrapped: WrappedKey}>`

- [ ] **Step 1: Add failing crypto tests**
  - round-trip, tampered ciphertext/tag fails, wrong AAD fails, wrong key fails, nonce uniqueness.
  - OpenBao provider uses a mock fetch that verifies paths/body.
  - Production refuses local dev provider.
- [ ] **Step 2: Run tests and verify failure.**
- [ ] **Step 3: Implement providers**
  - Local dev: master key from `ENCRYPTION_DEV_KEY` (32-byte base64), AES-GCM wrap; only non-production.
  - OpenBao: `POST /v1/transit/encrypt|decrypt/<key>` with `X-Vault-Token`, token from `OPENBAO_TOKEN_FILE`/`OPENBAO_TOKEN`, timeout, TLS CA if configured.
- [ ] **Step 4: Add schema columns + migration**
  - `documents`: `encryption`, `wrapped_dek`, `key_version`, `state_nonce`, `state_tag`.
  - `document_versions`: same for `state`.
  - Existing rows `encryption IS NULL` remain readable; new writes encrypted.
- [ ] **Step 5: Encrypt writes / decrypt reads**
  - Document create stores encrypted initial state.
  - Hocuspocus Database store encrypts state; fetch decrypts.
  - History insert encrypts; list/get decrypt.
  - Fail closed if encryption provider errors.
- [ ] **Step 6: Migration script for existing plaintext rows**
  - Idempotent script encrypts rows where `encryption IS NULL`; supports rollback by keeping plaintext? For first release, backup before migration, then null plaintext.
- [ ] **Step 7: Run tests, typecheck, `smoke:collab`, `smoke:history`, E2E.**

---

### Task 3: Image assets + editor upload (next slice)

This task is intentionally separate; it uses the same JWT and crypto provider.

**Files:**
- Create: `packages/server/src/storage-types.ts`, `storage-s3.ts`, `storage-local.ts`, `assets-db.ts`, `assets.ts`
- Create: `packages/react/src/ImageNode.tsx`, `ImageUploadPlugin.tsx`, `image.css`
- Modify: `packages/server/src/api.ts`, `db.ts`, `env.ts`
- Modify: `packages/react/src/extensions.ts`, `Toolbar.tsx`, `index.ts`
- Test: `scripts/assets-smoke.mjs`, E2E

**Interfaces:**
- `StorageProvider = {put(key, body, contentType): Promise<void>; get(key): Promise<Readable>; delete(key): Promise<void>}`
- `POST /api/documents/:id/assets` (editor) → `{asset}`
- `GET /api/documents/:id/assets/:assetId` (viewer) → decrypted bytes
- `DELETE /api/documents/:id/assets/:assetId` (editor)
- `ImageNode` stores `{assetId, alt, width, height}`.

- [ ] Add 10 MiB cap, MIME allowlist, single-shot AES-GCM per asset, S3/local storage, authenticated proxy, blob rendering, upload button, E2E.

---

### Final verification

- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run smoke:collab`
- [ ] `npm run smoke:history`
- [ ] `npm run smoke:translation`
- [ ] `npm run smoke:mcp`
- [ ] `npm run e2e`
- [ ] Security review of the final diff
