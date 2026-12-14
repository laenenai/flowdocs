# Security and encryption design

This documents the first production security slice: signed document access,
OpenBao-backed envelope encryption, and encrypted image assets.

## Threat model

Protected against:

- stolen Postgres backups or database snapshots
- a compromised object-storage bucket
- a leaked presigned URL (there are none for app-encrypted assets)
- a user with a valid token for document A using it on document B

Not protected against:

- a compromised application server that can obtain an OpenBao token
- a compromised OpenBao instance
- client-side malware after decryption
- traffic analysis / metadata leakage

That is the normal boundary for a server-side translation and agent product.

## Real app identity: Dex + Go BFF

The example application uses Dex as its OIDC identity provider. The Go BFF runs
the authorization-code flow with PKCE, state, and nonce validation, then stores
the verified identity and Dex tokens in a server-side session. The browser
receives only a random session identifier in an `HttpOnly`, `SameSite=Lax`
cookie. Local HTTP uses `BFF_SECURE_COOKIES=false`; HTTPS deployments must set
it to `true`, choose a strong session TTL, and keep the callback/origin URLs in
sync. The OIDC transaction state is held in a separate short-lived HTTP-only
cookie and consumed once.

The SPA never handles a Dex token or a service-admin credential. Same-origin API
requests and collaboration-token requests authenticate to the BFF with the
session cookie. The BFF then signs short-lived Ed25519 FlowDoc JWTs containing
the expected issuer/audience and the demo bucket/document role scope. REST
proxy requests carry those tokens upstream; the editor obtains a per-document
token from `/bff/collab-token` and proactively refreshes it before expiry. The
Node API and Hocuspocus verify the signature through the BFF's public
`/.well-known/jwks.json` endpoint and enforce issuer, audience, expiry, scope,
and document claims. Only the public JWKS leaves the BFF. Its private signing
key file must be protected; deleting or rotating it invalidates tokens signed
with the old key and makes the Node verifier resolve the new JWKS key.

The showcase's authorizer grants the configured demo bucket/role to Dex's two
static users (`demo@flowdoc.local` and `ada@flowdoc.local`). Those users, their
passwords, the shared demo role mapping, and `BFF_ALLOW_EPHEMERAL_KEY=true` are
development-only conveniences, not a production identity or authorization
system. There is no static service
credential: mint a short-lived service-admin JWT with
`mise run token -- --service --admin`. Replace the demo users and grant mapping
with a real IdP, per-user authorization, and persistent protected signing
material.

BFF sessions and in-flight login transactions are intentionally memory-only.
A restart drops every session, even if its browser cookie has not expired;
users must sign in again. There is no seamless restart recovery or shared
session store in this example.

## 1. Document access tokens

The host backend mints a short-lived JWT scoped to one bucket, one
folder-boundary prefix, and a role. An optional `doc` narrows it to one
document:

```json
{
  "iss": "https://app.example.com",
  "aud": "lexical-collab",
  "sub": "user_123",
  "name": "Ada Lovelace",
  "color": "#2563eb",
  "bucket": "acme",
  "prefix": "contracts/",
  "role": "editor",
  "doc": "2e9fd023-7bee-4270-a2b2-18d630b7b041",
  "exp": 1760000300
}
```

The collab server verifies:

- signature against JWKS
- `iss`, `aud`, `exp` / `nbf`
- required, valid `bucket` and `prefix` (`""` or ending `/`)
- known `role`
- optional `doc`; when present it must equal the requested document/room
- the document's current `bucket`/`key` against the token scope

An optional `treeGrants` claim carries host-assigned tree grants. Each grant
names a verified `treeId`, `bucket`, `prefix`, and `role`; the server resolves
node capabilities from the pinned tree ACL for that role. The claim is trusted
exactly like `role` because the host signs the whole token; the server never
accepts a role assignment from a request body. A malformed grant fails the
token closed with `401`. A section-scoped token also binds one node and its
content document; the token's `doc` claim remains the content document while
the grant names the tree.

Tokens without `bucket`/`prefix` fail closed; there is no global fallback.
Out-of-scope document ids return 404 rather than 403 so a token cannot probe
another bucket. `key` accepts arbitrary UTF-8 (NFC, ≤1024 bytes, no control
characters, no empty/`.`/`..` segments); bucket names are lowercase
`[a-z0-9-]`, 3–63 characters.

Configuration:

```text
AUTH_JWKS_URL=https://app.example.com/.well-known/jwks.json
# Or exactly one of: AUTH_PUBLIC_KEY_FILE=/run/secrets/lexical-public.pem
AUTH_ISSUER=https://app.example.com
AUTH_AUDIENCE=lexical-collab
AUTH_DISABLE_COLLECTION_ROUTES=false
```

The server always verifies JWTs. `AUTH_ISSUER` is required, and exactly one of
`AUTH_JWKS_URL`/`AUTH_PUBLIC_KEY_FILE` must be set; both or neither fail
startup. Retired dev-mode variables fail startup rather than being ignored.

Least privilege is expressed by claims, not credential type. Collection
create/list accepts any scoped JWT whose bucket/prefix covers the target and
whose role has the required capability; a service-admin JWT may additionally
name a bucket. Document routes and Hocuspocus accept a service JWT through the
same document-access path as any other JWT: it must carry a concrete bucket,
prefix, and role, and still passes the normal scope/capability checks. Bucket
administration and cross-bucket moves are the only operations that require the
service + admin claims (owner role). Prefer a document-scoped token for content
and reserve a service-admin JWT for administration. The deprecated flat
collection routes follow the same rule and use `default` unless `?bucket=` is
supplied by an admin token. `AUTH_DISABLE_COLLECTION_ROUTES=true` disables those
aliases.

REST uses `Authorization: Bearer <jwt>`. Hocuspocus uses the provider `token`
option. `viewer` and `commenter` connections set `connection.readOnly = true`;
Hocuspocus drops document writes from those sockets. Moving a document closes
all live connections so clients re-authenticate against the new address.

### Token lifetime and refresh

The access token is verified when a collaboration connection is established.
Hocuspocus does not re-verify an established socket on a timer, so an open
connection keeps the claims it authenticated with until it closes. Three
consequences follow:

- A live collaboration session can outlast the JWT's `exp`; the socket stays
  authorized while it remains connected.
- Role, scope, and `treeGrants` changes take effect only at the next
  authentication: a new connection or an in-place token sync. Revoking access is
  not an immediate mid-session action; close the connection to force
  re-authentication (moving a document does this automatically).
- REST calls are verified per request, so after `exp` they return `401` even
  while the collaboration socket still works.

The editor does not run its own refresh timer, but token refresh is supported
in place. Pass a `refreshAccessToken` callback that returns a freshly minted
JWT. When the server rejects a token, the editor calls it and sends the new
token over the live Hocuspocus connection (`provider.sendToken()`); the server
re-verifies it in the `onTokenSync` hook and updates the connection's claims
and read-only state. No provider or Y.Doc is recreated, so unsynced local
edits survive and the document is not resynced.

A changed `accessToken` prop is also sent over the live connection; it no
longer recreates the provider. Hosts should still refresh proactively (the
local BFF mints short-lived tokens, default 5 minutes and capped at 15 minutes,
and refreshes them before expiry) and update the REST bearer token at the same
time. If no `refreshAccessToken` callback is supplied,
a reconnect after `exp` fails as before, and the host must recover by supplying
a new `accessToken` or remounting the editor. The retry loop is bounded, so an
invalid token cannot mint new JWTs indefinitely.

Schema changes are versioned SQL migrations. `AUTO_MIGRATE` defaults true outside
production; production deploys run `npm run db:migrate` first. Migration
checksums, an advisory lock, and a startup pending-schema check prevent an
unexpected schema from serving traffic.

## 2. Role capabilities

| Capability | Viewer | Commenter | Editor | Owner |
| --- | --- | --- | --- | --- |
| Read document/history/translation/assets | yes | yes | yes | yes |
| Create/reply/resolve comments | no | yes | yes | yes |
| Edit document/blocks | no | no | yes | yes |
| Restore history | no | no | yes | yes |
| Rename/delete/share | no | no | no | yes |
| Upload/delete assets | no | no | yes | yes |

Enforcement lives in one `requireDocumentAccess(req, documentId, capability)`
function used by REST and in `onAuthenticate` for the WebSocket.

## 3. OpenBao without Kubernetes

OpenBao is a service; Kubernetes is optional.

Recommended non-K8s setup: **AppRole + OpenBao Agent**.

```hcl
auto_auth {
  method "approle" {
    config = {
      role_id_file_path   = "/etc/openbao/role_id"
      secret_id_file_path = "/etc/openbao/secret_id"
    }
  }
  sink "file" {
    config = {
      path = "/run/openbao/token"
    }
  }
}
```

The app reads `OPENBAO_TOKEN_FILE=/run/openbao/token`. The agent renews the
token. The policy is limited to the Transit key:

```hcl
path "transit/encrypt/lexical-documents" { capabilities = ["update"] }
path "transit/decrypt/lexical-documents" { capabilities = ["update"] }
path "transit/keys/lexical-documents"    { capabilities = ["read"] }
```

Other supported options:

- AWS IAM auth on EC2/ECS/Lambda
- GCP IAM auth
- Azure MSI auth
- TLS client certificates
- `OPENBAO_TOKEN` for local development only

## 4. Document encryption: per-document DEK

Use envelope encryption:

```text
OpenBao Transit KEK (production) or ENCRYPTION_DEV_KEY (local dev)
      │ wraps/unwraps
      ▼
per-document DEK (256-bit)
      │ AES-256-GCM single-shot
      ▼
document state / history
```

Configuration:

```text
# Production default is openbao; local is refused when NODE_ENV=production.
ENCRYPTION_PROVIDER=openbao
ENCRYPTION_DEV_KEY=<base64 32-byte key, local development only>
# Strict by default. true is allowed only outside production and only during
# the migration window; it is refused at startup when NODE_ENV=production.
ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=false

OPENBAO_ADDR=https://openbao.example.com:8200
OPENBAO_TOKEN_FILE=/run/openbao/token
# OPENBAO_TOKEN=<local development only>
# Plaintext HTTP leaks X-Vault-Token and wrapped DEKs. The default is false;
# true is allowed only outside production and is refused at startup in
# production.
OPENBAO_ALLOW_HTTP=false
OPENBAO_TRANSIT_MOUNT=transit
OPENBAO_DOCUMENT_KEY=lexical-documents
OPENBAO_TIMEOUT_MS=5000
OPENBAO_CA_FILE=<optional private CA PEM>
```

`ENCRYPTION_PROVIDER` defaults to `openbao` when `NODE_ENV=production` and
`local` otherwise. Startup fails if production is configured with `local`.
OpenBao requires an `https://` address; `http://` is rejected unless
`OPENBAO_ALLOW_HTTP=true` is explicitly set outside production.

Create:

1. Generate a random 32-byte DEK.
2. Wrap the DEK with the configured provider.
3. Encrypt content with AES-256-GCM (12-byte random nonce, 16-byte tag).
4. Store `ciphertext`, `nonce`, and `tag` on the content row and the single
   wrapped DEK in `document_keys`.

Read:

1. Load the document's wrapped DEK.
2. Unwrap the DEK with its recorded provider and key version.
3. Decrypt with AES-256-GCM and verify the tag.
4. Cache the DEK in memory briefly (60s TTL, bounded count); never persist the
   raw DEK. Every expiry, eviction, mismatch, and clear zeroes the buffer, and
   a periodic unref'd sweep removes expired entries.

AAD binds the ciphertext to its identity:

```text
documentId || contentKind || schemaVersion
```

The implementation uses NUL separators and `contentKind` is `state` for the
live document or `history` for `document_versions`. Any mismatch, tampered
ciphertext, or tampered tag fails closed; ciphertext is never returned as
plaintext.

One wrapped DEK is stored per document:

```sql
CREATE TABLE document_keys (
  document_id  text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  wrapped_dek  text NOT NULL,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
```

History rows share the document DEK instead of duplicating key material on
every version. Store `key_version` for OpenBao key rotation. Rotating the KEK
re-wraps DEKs; it does not require re-encrypting content.

Existing rows have `encryption IS NULL`. Reads are strict by default: such a
row raises an operator error telling them to run `npm run migrate:encryption`,
and plaintext is never returned. `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=true` is an
explicit non-production transition escape hatch; production refuses it at
startup. New writes are always encrypted. A failed key-provider or encryption
call aborts the write rather than falling back to plaintext.

## 5. Images: capped, single-shot, app-encrypted

First release:

- **Hard cap:** 10 MiB per image, configurable with `ASSET_MAX_BYTES`; startup
  refuses anything above 15 MiB.
- **MIME allowlist:** JPEG, PNG, WebP, AVIF, GIF. **SVG is deliberately
  excluded**: SVG is active XML and can execute script or load remote
  resources when rendered. This service accepts raster images only.
- **Detection:** the server inspects the bytes with `sharp`; the request
  `Content-Type` is never trusted.
- **Metadata:** `sharp` auto-orients and re-encodes the image, which strips
  EXIF/XMP/GPS and other metadata before encryption. Dimensions and a
  40,000,000-pixel default cap reject decompression bombs.
- **Encryption:** one random 256-bit DEK per asset, single-shot AES-256-GCM.
  Asset DEKs are separate from document DEKs.
- **Storage:** ciphertext in a private S3-compatible bucket (`STORAGE_PROVIDER=s3`).
  The development filesystem provider refuses production.
- **Access:** authenticated proxy only. No presigned URLs, because the object
  store only holds ciphertext.
- **Browser:** fetch with `Authorization`, create a blob URL for `<img>`, and
  revoke it on unmount.

Storage configuration:

```text
STORAGE_PROVIDER=s3          # production default; local is dev-only
S3_ENDPOINT=https://s3.example.com
S3_REGION=us-east-1
S3_BUCKET=lexical-assets
S3_ACCESS_KEY_ID=<key>
S3_SECRET_ACCESS_KEY=<secret>
S3_FORCE_PATH_STYLE=true     # required by SeaweedFS/MinIO
S3_AUTO_CREATE_BUCKET=false  # e2e sets true; provision in production
ASSET_MAX_BYTES=10485760
ASSET_MAX_PIXELS=40000000
```

Single-shot format:

```text
magic    "LCEIMG1"
version  1 byte
nonce    12 bytes
tag      16 bytes
ciphertext
```

Metadata:

```sql
CREATE TABLE document_assets (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  storage_key  text NOT NULL,
  mime_type    text NOT NULL,
  byte_size    bigint NOT NULL,
  sha256       text NOT NULL,
  width        integer NOT NULL,
  height       integer NOT NULL,
  encryption   text NOT NULL, -- 'app-aes-gcm-v1'
  wrapped_dek  text NOT NULL,
  key_version  integer NOT NULL,
  provider     text NOT NULL,
  nonce        bytea NOT NULL,
  tag          bytea NOT NULL,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  deleted_at   timestamptz
);
```

The object-store key is `documents/<documentId>/assets/<assetId>/<variant>`.
AAD binds the ciphertext to
`assetId || documentId || mimeType || byteSize || variant || schemaVersion`.
The wrapped DEK uses the context `asset-dek:v1:<assetId>:<variant>`.

The local provider cryptographically binds the wrap context. OpenBao Transit
does not bind a context unless the key is created with `derived=true`; for the
managed provider, payload AAD is the cryptographic isolation between variants
and assets. Do not rely on the wrap context alone in production.

API:

| Method | Path | Capability |
| --- | --- | --- |
| POST | `/api/documents/:id/assets` | write |
| GET | `/api/documents/:id/assets/:assetId` | read |
| DELETE | `/api/documents/:id/assets/:assetId` | write |

Upload:

1. Enforce the byte cap and capability before parsing the body.
2. Inspect the real format; auto-orient, re-encode, strip metadata, and
   validate dimensions and pixel count.
3. Hash the processed plaintext with SHA-256.
4. Generate the asset id and a per-asset DEK; wrap it with the configured
   provider.
5. Encrypt the processed bytes and upload the envelope to S3.
6. Insert metadata; delete the object if the insert fails.

Serving:

1. Require `read`; load live metadata (soft-deleted rows are excluded).
2. Download the envelope, unwrap the per-asset DEK with the recorded provider,
   verify the header, AAD, length, and SHA-256.
3. Return `Content-Type` from the validated allowlist, `Content-Length`,
   a quoted SHA-256 `ETag`, `Cache-Control: private`, and
   `X-Content-Type-Options: nosniff`.

Do not store presigned URLs or plaintext asset bytes in the document. The
Lexical `ImageNode` stores only `assetId`, `alt`, `width`, and `height`, and
Markdown export uses `![alt](asset:<id>)`.

Operational rules:

- delete is crypto-shred first: soft-delete the row and null the wrapped DEK,
  then best-effort delete the ciphertext object
- virus-scan before marking available in deployments that accept hostile uploads
- re-wrap asset DEKs when rotating the OpenBao key
- one rendition is stored in this slice; responsive variants and pixel
  annotations are future work

## 6. Host anchors, variants, and annotations

### Host anchors

An anchor stores only `{anchorType, ref, label, display}`. The host supplies
the create flow and the React renderer; the editor never fetches the referenced
object. Security rules:

- `ref` is untrusted document input. Cap its length, reject control characters
  and line breaks, and validate `anchorType` against a host allowlist.
- The host renderer maps an anchor type to a known backend endpoint. It must
  never fetch an arbitrary URL taken from `ref`.
- Never store access tokens, signed URLs, or personal data in `ref`. Anyone who
  can read the document or a history snapshot can read the ref.
- Document access and referenced-object access are separate. The renderer must
  authorize every resolution and show a safe “no access” state.
- A renderer error is caught by an error boundary and falls back to the stored
  label.
- Markdown export is label-only by default. `ANCHOR_EXPORT_REFS=true` is an
  explicit opt-in for round-trippable `[label](anchor:type:ref)` links; it can
  leak internal identifiers into downloaded files.

### Image variants

`thumb` (320 px) and `medium` (960 px) are generated for JPEG/PNG/WebP only;
GIF and AVIF stay full-only. Every variant is a separate object with its own
random 256-bit DEK, wrap context `asset-dek:v1:<assetId>:<variant>`, and AAD
that includes the variant name. Cross-variant ciphertext substitution fails
authentication. The full object keeps the original variant-aware format; a
read-only fallback decrypts pre-variant full objects with the legacy context.
Thumb/medium never use that fallback.

### Image annotations

Image comments store normalized `x`/`y` in `[0,1]` plus the immutable
`assetId`. The server verifies the asset belongs to the same document and that
the coordinates are finite and in range. Creating an annotation requires the
`comment` capability; viewers receive `403`. Pins are presentation metadata and
do not weaken document or asset encryption. Deleting an asset leaves existing
threads readable. The current client shows the deleted image as a load failure;
a dedicated “asset deleted” state is a UX follow-up.

## 7. Schema migration

The encryption metadata is part of the versioned baseline migration in
`migrations/0001_baseline.sql`:

```sql
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS encryption  text,
  ADD COLUMN IF NOT EXISTS state_nonce bytea,
  ADD COLUMN IF NOT EXISTS state_tag   bytea;

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS encryption  text,
  ADD COLUMN IF NOT EXISTS state_nonce bytea,
  ADD COLUMN IF NOT EXISTS state_tag   bytea;
```

Existing plaintext rows get `encryption IS NULL` and are encrypted by the
migration helper. New writes are always encrypted. Post-migration reads run in
strict mode by default and reject any remaining plaintext row with an
instruction to run the migration; `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=true` is
only a non-production transition escape hatch. The migration script queries
legacy rows directly and does not need that flag. Titles remain plaintext
metadata; comment and translation encryption are follow-up slices.

Migration runbook:

1. Take a Postgres backup.
2. Deploy the new server so `document_keys` and the columns exist.
3. Run `npm run migrate:encryption` (works in strict mode; it reads legacy rows
   directly).
4. Confirm with `npm run smoke:crypto` and by checking that
   `documents.encryption` and `document_versions.encryption` are non-null.
5. Keep `ENCRYPTION_ALLOW_LEGACY_PLAINTEXT=false` after the backfill and rerun
   the migration if it reports work.

The script is idempotent: it encrypts only rows where `encryption IS NULL`,
reuses the document key, streams per-document transactions, and rolls back that
document if the provider or encryption fails. Rerunning is safe after a partial
run. There is no automatic rollback to plaintext; restore the backup if a
rollback is required before the first encrypted writes.

## 8. PDF and WASM rendering

PDFs are untrusted input: they can carry JavaScript, launch actions, URI
actions, embedded files, XFA, hostile fonts, decompression bombs, and malformed
object graphs. The PDF block therefore parses and renders in a dedicated
PDFium-WASM worker with no DOM, no network, no storage use, and a hard memory
ceiling. The viewer is not a permission boundary; asset reads, annotations, and
comments are authorized by the existing document capabilities.

The review authority is
[PDF/WASM threat model and data classification](security/PDF_WASM_THREAT_MODEL.md).
It defines the assets, trust boundaries, threat catalogue (`TH-01`–`TH-15`), the
numeric limits, the active-content allow/deny policy, the data classes and
retention rules, the identifier-only audit contract, and the verification
matrix. A change that weakens it needs security review.

**Status legend:** this is a target-state checklist, not a claim that every
control is shipped. Plan 1d (headers, serving, CI, supply chain) and the M0
PDFium-WASM spike are shipped at this revision, so their paths are unmarked;
open items are named in the table and in `reports/pdf-release-gate.md`. Unmarked paths exist at this revision.

PDF parsing is **off** by default. The runtime flags exist and default to false:
`PDF_FEATURE_ENABLED` in the Node API and `BFF_PDF_ENABLED` in the Go BFF, with
`pdfEnabled` surfaced to the SPA in the existing `GET /bff/config`. The SPA
refetches that config on mount, window focus, and when the document becomes
visible. While false, the block renders its file-icon fallback, PDF uploads are
rejected with a typed `503`, open viewers close, and the in-memory thumbnail
object URLs are revoked. Existing PDF bytes remain downloadable.

### PDF audit and observability

Migration `0014_pdf_audit_events.sql` appends identifier-only rows to
`pdf_audit_events`: `actor_id`, nullable `document_id`/`asset_id`/`annotation_id`,
`action`, `result`, and `request_id`, plus the row id and timestamp. **PDF bytes,
annotation quotes or geometry, comment bodies, document/blocked/source URIs, and
script samples are never audit columns, log fields, or metric labels.** Upload
and annotation mutations await their audit insert and propagate a database
failure. Annotation mutation and its success audit commit in one transaction;
if that audit fails, the mutation rolls back. Upload storage compensates with
`deleteAsset` if its success audit fails, so an unaudited PDF never remains
publicly readable. Download audit is best-effort so an audit outage cannot make a
readable PDF unavailable; those failures emit a sanitized `PdfAuditFailed`
event and increment `flowdoc_pdf_audit_failures_total`. Every browser read of
PDF bytes—including a viewer fetch and a user download—is a `download` event;
there is no separate `view` operation.

| Action | Results emitted by the routes |
| --- | --- |
| `upload` | `success`, `failure` |
| `download` | `success` for every PDF asset read, whether by the viewer or a user download |
| `annotation.create` / `annotation.update` / `annotation.delete` | `success`, `failure` |
| `worker.failure` | `failure` for the upload-time server parse worker |
| `feature.denied` | `denied` when `PDF_FEATURE_ENABLED=false` caused the rejection |

All families use the existing metrics registry; labels are fixed enums, never
actor, document, asset, request, URI, or error values.

| Counter | Labels |
| --- | --- |
| `flowdoc_pdf_parse_failures_total` | `reason=malformed, too_many_pages, timeout, worker, busy` |
| `flowdoc_pdf_worker_crashes_total` | `kind=error, exit, messageerror, fatal` |
| `flowdoc_pdf_oom_total` | none beyond the registry-wide instance label |
| `flowdoc_pdf_csp_reports_total` | `directive=script-src, worker-src, connect-src, img-src, style-src, default-src, unknown`; `disposition=enforce, report` |
| `flowdoc_pdf_audit_failures_total` | none beyond the registry-wide instance label |

The browser's PDF.js/PDFium render worker is a separate trust boundary: its
failures surface to the viewer as client-side typed errors and **do not** create
server parse-worker rows or counters. Only fatal/error/exit/OOM failures in the
Node upload-time `worker_threads` parser are audited and counted server-side.

Both CSP baselines append `report-uri /api/csp-report`; this changes only the
reporting directive and grants no new script, worker, image, style, frame, or
connection source. `POST /api/csp-report` is deliberately unauthenticated. The
Go BFF's exact-path handler wins over `/api/`, caps bodies at 8 KiB, limits each
observed client IP, constructs a fresh upstream request with no browser
`Authorization`, `Cookie`, `Forwarded`, or other client headers and no BFF token,
then returns 204 regardless of upstream outcome. Non-POST methods are rejected;
oversize and limited requests receive 413 and 429. The Node endpoint accepts
CSP Level 2 and Level 3 JSON under `application/csp-report`,
`application/reports+json`, `application/json`, or `text/plain`, applies its own
8 KiB cap and client limit, and reduces report-controlled values to the bounded
labels above. It never records blocked/document/source URIs or script samples,
even reduced to origins. These diagnostics are not a production-readiness
claim.

### PDF release gate

A PDF release is blocked until every item has passing evidence in the release
PR. The required `security` and `pdfium-wasm` jobs must both be green; a red job
blocks the feature.

**Decision at 2026-12-10 (`3ab06f3`, revised): NO-GO for production
enablement.** Items 1, 2, 4, 6, 7, and 8 are shipped with passing evidence.
Item 4 (active content) is closed by the Chromium/WebKit probe including
XFA-only and committed side-effect observer controls. R1 is closed with
4 B/pixel image-bitmap charging and a real image memory probe. R2's
preflight-only scope and R6's prebuilt-engine exception were accepted by
Pascal (CISO) for commit `3ab06f3`. R5 (physical iPad) is deferred with
product-owner sign-off for the desktop-first release; it is not a pass and no
iPad support is claimed. Only R4 (manual visual corpus pass) remains open.
Blockers R1–R6, their compensating controls, and the GO conditions are in
`reports/pdf-release-gate.md`. The flags stay false by default, so this is a
configuration decision, not a merge blocker.

| # | Gate item | Requirement |
| --- | --- | --- |
| 1 | **Headers** | `packages/server/src/security-headers.ts` sets `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src <api/SSE/Hocuspocus origins>; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, plus `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and HSTS at ingress. `apps/flowdoc-app/internal/httpserver/security_headers.go` covers the SPA, `/api` proxy, and `/bff` without duplicating conflicting API headers (plan ruling R1). COOP/COEP stay off unless the renderer proves threads are needed and Safari is validated (R2). |
| 2 | **Worker isolation** | One dedicated PDF worker per open viewer; no DOM, cookies, storage credentials, or network. The worker is served from a same-origin URL (not a blob, which would inherit the document's `connect-src`) and its response carries `Content-Security-Policy: default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'`. Engine bytes are fetched by the main thread (or inlined), hash-checked, and transferred, so `connect-src 'none'` does not block the engine and the worker never fetches. `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, IndexedDB, and CacheStorage are never used. The worker is terminated on close, panic, OOM, or a missed deadline and never reused across documents. |
| 3 | **Caps** | The 15 MiB file cap, 500 pages, page dimension/area, decoded-stream, object-count/depth, CPU/wall-clock, and 400 MB worker-memory limits in the threat model §4 are enforced. A breach is a typed error plus a fresh worker, never a crash or a hung tab. |
| 4 | **Active content** | Embedded JavaScript, Launch/URI/SubmitForm actions, embedded files/attachments, XFA, external streams, multimedia, and remote fonts are disabled or inert. PDFium is built or selected with `PDF_ENABLE_V8=OFF` and `PDF_ENABLE_XFA=OFF`; a prebuilt package's configuration is recorded and verified, not assumed. AcroForm and signatures render statically; encrypted PDFs are rejected in v1. Malicious fixtures assert nothing executes, navigates, or fetches. |
| 5 | **Supply chain** | PDFium is pinned by revision and SHA-256 (`scripts/pdfium/fetch-pdfium.mjs`), the build is reproducible, `cargo audit` and `cargo deny check` pass, `npm run security:check` passes, `npm run security:sbom` writes `reports/sbom.cdx.json`, the license allowlist includes the engine license and any bundled font license, and `THIRD_PARTY_NOTICES.md` ships the notices. |
| 6 | **Audit and observability** | Upload, download, annotation create/update/delete, worker failure, and kill-switch denial record actor, document, asset/annotation, result, and request id — identifiers only, never content — with 365-day retention. A PDF byte read is audited as `download`; there is no separate `view` action. Metrics count parse failures, worker crashes, OOM, and CSP violations with bounded labels. |
| 7 | **Kill switch** | The `PDF_FEATURE_ENABLED` (Node) and `BFF_PDF_ENABLED` (Go) flags exist and default to false; the latter surfaces as `pdfEnabled` in `GET /bff/config`. A runtime false rejects new PDF uploads before parser work with `503 PdfFeatureDisabled`, rejects annotation mutations while leaving reads available, closes an open viewer on config refetch, renders PDF blocks as file icons, and clears in-memory thumbnails without a frontend deploy. Existing PDF downloads remain available as `attachment` + `no-store`, so bytes stay recoverable. Enabling PDF in production still requires every other gate and release sign-off. |
| 8 | **Server parse isolation** | Server-side PDF metadata parsing (`pdf-lib`) runs in a bounded `worker_threads` worker, off the request event loop. `PDF_PARSE_HARD_DEADLINE_MS` terminates a parse that exceeds its preemptive wall-clock deadline; worker memory, global parser concurrency, queue size, and queue wait are bounded by the `PDF_PARSE_*` settings. A timeout or worker failure returns a typed error and never falls back to synchronous request-thread parsing. The event-loop responsiveness and worker lifecycle tests are in `packages/server/src/pdf-parse.test.ts` and `packages/server/src/pdf-parse-admission.test.ts`. |

The gate also covers serving and cache behavior: PDF responses use
`packages/server/src/pdf-serving.ts` for
`Content-Disposition: attachment`, `Cache-Control: no-store`, and
`X-Content-Type-Options: nosniff`; the client
thumbnail cache is ciphertext under a per-device, non-extractable WebCrypto key,
cleared on logout, asset deletion, renderer version change, and kill switch. The
threat model's data-classification table is the source of truth for PDF bytes,
thumbnails, extracted text, annotations, comment bodies, and render metrics; the
short version is: PDF bytes stay under the existing per-asset envelope
encryption, extracted text is memory-only, comment bodies and annotations are
plaintext metadata in Postgres as comments are today, and no PDF content enters
logs, metrics, or SSE events.

## 9. Implementation order

1. JWT verification and role enforcement.
2. OpenBao client + document envelope encryption.
3. Encrypt history, comments, and translation snapshots.
4. Asset table + upload/serve proxy + single-shot encryption.
5. `ImageNode` + upload UI + blob rendering.
6. Migration and rollback runbook.
