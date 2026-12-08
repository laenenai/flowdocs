# Go BFF + Dex + Embedded React App Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a production-shaped FlowDoc app: Dex OIDC login, a Go BFF that serves an embedded Vite/React SPA, mints short-lived FlowDoc tokens, and proxies the existing Node API while the Node Hocuspocus server keeps handling collaboration.

**Architecture:** Dex authenticates the user; the Go BFF keeps the session server-side, mints FlowDoc JWTs and publishes JWKS, proxies `/api`, and serves the SPA. The SPA uses the existing `flowdoc` React package; the editor receives a short-lived `accessToken` and a `refreshAccessToken` callback. The existing Node API and Hocuspocus server stay in place and switch to `AUTH_MODE=jwt` for this app.

**Tech Stack:** Go 1.27 (stdlib `net/http`, `coreos/go-oidc/v3`, `golang.org/x/oauth2`, `golang-jwt/jwt/v5`), Dex v2.42.0, React 19, Vite 8, React Router 7, Vitest, Playwright, Docker Compose, the existing `flowdoc` package and Node collaboration server.

**Spec:** `docs/superpowers/specs/2026-12-08-go-bff-dex-app-design.md`

## Global Constraints

- Do **not** rewrite the Node API, Hocuspocus, Lexical, or Yjs in Go.
- Do **not** embed Dex in the Go binary. Run Dex as a sidecar container.
- Keep the existing `apps/web` sandbox working with `AUTH_MODE=dev`.
- The new app runs the Node server with `AUTH_MODE=jwt`.
- FlowDoc token claims must match `packages/server/src/auth-jwt.ts`: top-level `sub`, `name`, optional `color`, `bucket`, `prefix`, `role`, optional `doc`, optional `templateRoles`, plus `iss`, `aud`, `exp`, `nbf`, `iat`.
- Short-lived FlowDoc tokens: 5 minutes. Session TTL: 8 hours. Login transaction TTL: 10 minutes.
- Session cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`; `Secure` when `BFF_SECURE_COOKIES=true`.
- The API proxy must strip the browser `Cookie` and any client `Authorization`/`X-Forwarded-For` headers before adding its own.
- Go tests use stdlib `testing`; frontend tests use Vitest; end-to-end uses Playwright.
- Every task ends with focused tests passing and a commit.
- Demo Dex user: `demo@flowdoc.local` / `flowdoc-demo`.
- Demo authorization: bucket `default`, role `owner`, behind an `Authorizer` interface.

## Review Focus

These are the input/failure classes most likely to bite a user, and each has a test in the task that owns the behavior:

1. **Dex unreachable at BFF startup** — the BFF must fail clearly or retry; it must never serve an unauthenticated session as if login succeeded.
2. **Missing or expired session cookie** — `/bff/session` and `/bff/collab-token` return unauthenticated/401, and the SPA shows login rather than a broken editor.
3. **Document not found or out of scope** — `/bff/collab-token` returns 404/403 and never mints a token for it.
4. **Token expires mid-session** — the editor refreshes in place and keeps unsynced edits; it does not show a permanent “Connected” badge on a dead document.
5. **Client header spoofing** — the proxy strips browser `Authorization`, `Cookie`, and `X-Forwarded-For` and sets its own trusted values.
6. **SPA deep links** — `/doc/<id>` and unknown non-API paths serve `index.html`; `/api`, `/bff`, and `/.well-known` never fall through to the SPA.
7. **BFF restart or key rotation** — the Node server refetches JWKS, and the editor re-authenticates without a browser reload.

---

### Task 0: Land the in-place token refresh and truthful status changes

**Files:**
- Modify: `packages/react/src/useCollaborationSession.ts`
- Modify: `packages/react/src/useCollaborationState.ts`
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/ConnectionBadge.tsx`
- Modify: `packages/react/src/editor.css`
- Modify: `packages/react/src/useCollaborationSession.test.tsx`
- Create: `packages/react/src/useCollaborationState.test.ts`
- Modify: `packages/server/src/collab.ts`
- Modify: `packages/server/src/collab-config.test.ts`
- Modify: `docs/SECURITY.md`
- Modify: `docs/editor.md`
- Modify: `README.md`

**Interfaces:**
- `useCollaborationSession(documentId, collabUrl, token?, onError?, socket?, refreshAccessToken?)`.
- `CollaborativeEditor` accepts `refreshAccessToken?: () => Promise<string | null | undefined>`.
- `EditorStatus` includes `'unauthorized'`.
- `deriveEditorStatus({authenticationFailed, authenticated, socketStatus, synced})` returns `EditorStatus`.
- Server configuration includes `onTokenSync`; the hook re-verifies the refreshed token and updates `connection.readOnly`/`connection.context`.

- [ ] **Step 1: Verify the editor tests**

Run: `npm test -w flowdoc -- src/useCollaborationSession.test.tsx src/useCollaborationState.test.ts`
Expected: PASS (22 tests).

- [ ] **Step 2: Verify the server token-sync tests**

Run: `npm test -w @lexical-collab/server -- src/collab-config.test.ts`
Expected: PASS (14 tests).

- [ ] **Step 3: Typecheck and docs**

Run:
```bash
npm run build -w flowdoc
npm run typecheck -w flowdoc
npm run typecheck -w @lexical-collab/web
npm run typecheck -w @lexical-collab/server
npm run docs:html
```
Expected: all pass; `docs/guide.html` regenerated and current.

- [ ] **Step 4: Commit**

```bash
git add packages/react packages/server/src/collab.ts packages/server/src/collab-config.test.ts docs/SECURITY.md docs/editor.md docs/guide.html README.md
git commit -m "feat: refresh collaboration tokens in place and report provider state"
```

---

### Task 1: Add Dex to the local stack

**Files:**
- Create: `docker/dex/config.yaml`
- Modify: `docker-compose.yml`
- Modify: `.gitignore` (only if a Dex data volume needs it)

**Interfaces:**
- Dex issuer: `http://localhost:5556/dex`.
- OIDC client: `flowdoc-web`, public, redirect URIs
  `http://localhost:5173/bff/callback` and `http://localhost:8088/bff/callback`.
- Static user: `demo@flowdoc.local` / `flowdoc-demo`.

- [ ] **Step 1: Write the Dex config**

`docker/dex/config.yaml`:

```yaml
issuer: http://localhost:5556/dex
storage:
  type: memory
web:
  http: 0.0.0.0:5556
oauth2:
  skipApprovalScreen: true
staticClients:
  - id: flowdoc-web
    public: true
    name: FlowDoc
    redirectURIs:
      - http://localhost:5173/bff/callback
      - http://localhost:8088/bff/callback
enablePasswordDB: true
staticPasswords:
  - email: demo@flowdoc.local
    hash: $2a$10$FoXuf1BCoD5i2133BCTl7.HBeYnCh.VltjM.YHtCD5bWHjn4AnhTu
    username: demo
    userID: 6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f
```

- [ ] **Step 2: Add the compose service**

Add to `docker-compose.yml` under `services`:

```yaml
  dex:
    image: ghcr.io/dexidp/dex:v2.42.0
    profiles: ["app"]
    command: ["dex", "serve", "/etc/dex/config.yaml"]
    ports:
      - "5556:5556"
    volumes:
      - ./docker/dex/config.yaml:/etc/dex/config.yaml:ro
```

Do not add a healthcheck: the Dex image is distroless and has no `wget`/`curl`. The app dev script polls discovery instead.

- [ ] **Step 3: Verify the service config and discovery**

Run:
```bash
docker compose --profile app config
docker compose --profile app up -d dex
curl -fsS http://localhost:5556/dex/.well-known/openid-configuration
```
Expected: the config validates; discovery returns an `issuer` of `http://localhost:5556/dex` and `authorization_endpoint`/`token_endpoint`/`jwks_uri`.

- [ ] **Step 4: Commit**

```bash
git add docker/dex/config.yaml docker-compose.yml
git commit -m "feat: add Dex identity provider to the local stack"
```

---

### Task 2: Scaffold the Go app with config and health

**Files:**
- Create: `apps/flowdoc-app/go.mod` (module `github.com/laenenai/flowdocs/apps/flowdoc-app`)
- Create: `apps/flowdoc-app/cmd/flowdoc/main.go`
- Create: `apps/flowdoc-app/internal/config/config.go`
- Create: `apps/flowdoc-app/internal/config/config_test.go`
- Create: `apps/flowdoc-app/internal/httpserver/server.go`
- Create: `apps/flowdoc-app/internal/httpserver/server_test.go`

**Interfaces:**
- `config.Config` fields: `Addr`, `PublicURL`, `OIDCIssuer`, `OIDCClientID`, `OIDCClientSecret`, `OIDCRedirectURL`, `OIDCScopes`, `FlowDocIssuer`, `FlowDocAudience`, `FlowDocTokenTTL`, `SigningKeyFile`, `AllowEphemeralKey`, `APIUpstream`, `CollabURL`, `SessionTTL`, `CookieName`, `SecureCookies`, `DemoBucket`, `DemoRole`, `WebDir`.
- `config.Load() (config.Config, error)`.
- `httpserver.New(cfg config.Config, deps httpserver.Deps) http.Handler`.
- `GET /healthz` returns `{"ok":true}`.

- [ ] **Step 1: Write the failing config test**

`internal/config/config_test.go`:
- `TestLoadDefaults`: with the minimum env, `Addr` is `:8088`, `FlowDocTokenTTL` is `5m`, `SessionTTL` is `8h`, `CookieName` is `flowdoc_sid`.
- `TestLoadRequiresOIDC`: missing `OIDC_ISSUER` returns an error naming it.
- `TestLoadRejectsInvalidRole`: `FLOWDOC_DEMO_ROLE=root` returns an error.
- `TestLoadRejectsInvalidDuration`: `FLOWDOC_TOKEN_TTL=soon` returns an error.

- [ ] **Step 2: Run it and watch it fail**

Run: `cd apps/flowdoc-app && go test ./internal/config -run TestLoad -v`
Expected: FAIL because the package does not exist.

- [ ] **Step 3: Implement `config.Load`**

Read env with `os.LookupEnv`, parse durations with `time.ParseDuration`, validate required fields and the role set (`viewer`, `commenter`, `editor`, `reviewer`, `owner`). Defaults:

```text
BFF_ADDR=:8088
BFF_COOKIE_NAME=flowdoc_sid
BFF_SESSION_TTL=8h
BFF_SECURE_COOKIES=false
FLOWDOC_TOKEN_TTL=5m
FLOWDOC_DEMO_BUCKET=default
FLOWDOC_DEMO_ROLE=owner
OIDC_SCOPES=openid,profile,email,offline_access
```

Keys of the env vars: `BFF_ADDR`, `BFF_PUBLIC_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URL`, `OIDC_SCOPES`, `FLOWDOC_ISSUER`, `FLOWDOC_AUDIENCE`, `FLOWDOC_TOKEN_TTL`, `BFF_SIGNING_KEY_FILE`, `BFF_ALLOW_EPHEMERAL_KEY`, `API_UPSTREAM`, `COLLAB_URL`, `BFF_SESSION_TTL`, `BFF_COOKIE_NAME`, `BFF_SECURE_COOKIES`, `FLOWDOC_DEMO_BUCKET`, `FLOWDOC_DEMO_ROLE`, `FLOWDOC_WEB_DIR`.

- [ ] **Step 4: Write the failing health test**

`internal/httpserver/server_test.go`:
- `TestHealthz` calls the handler with `GET /healthz` and asserts status 200 and body `{"ok":true}`.

- [ ] **Step 5: Implement the minimal router and `main.go`**

Use Go 1.22+ `http.ServeMux` method patterns. `main.go` loads config, builds the router, starts `http.Server` with `ReadHeaderTimeout: 10s`, `IdleTimeout: 120s`, and graceful shutdown on SIGINT/SIGTERM. Log with `log/slog`.

- [ ] **Step 6: Verify**

Run:
```bash
cd apps/flowdoc-app
gofmt -w .
go test ./...
```
Expected: PASS.

Then:
```bash
cd apps/flowdoc-app
BFF_ADDR=:8088 BFF_PUBLIC_URL=http://localhost:8088 \
OIDC_ISSUER=http://localhost:5556/dex OIDC_CLIENT_ID=flowdoc-web \
OIDC_REDIRECT_URL=http://localhost:5173/bff/callback \
FLOWDOC_ISSUER=http://localhost:8088 FLOWDOC_AUDIENCE=flowdoc \
API_UPSTREAM=http://localhost:3000 COLLAB_URL=ws://localhost:1234 \
go run ./cmd/flowdoc
curl -fsS http://localhost:8088/healthz
```
Expected: `{"ok":true}`.

- [ ] **Step 7: Commit**

```bash
git add apps/flowdoc-app
git commit -m "feat: scaffold the Go BFF with config and health"
```

---

### Task 3: Add the Ed25519 signing key, FlowDoc issuer, and JWKS

**Files:**
- Create: `apps/flowdoc-app/internal/token/key.go`
- Create: `apps/flowdoc-app/internal/token/key_test.go`
- Create: `apps/flowdoc-app/internal/token/claims.go`
- Create: `apps/flowdoc-app/internal/token/issuer.go`
- Create: `apps/flowdoc-app/internal/token/issuer_test.go`
- Create: `apps/flowdoc-app/internal/token/jwks.go`
- Create: `apps/flowdoc-app/internal/token/jwks_test.go`

**Interfaces:**
- `token.Identity{ID, Name, Email, Color string}`.
- `token.Scope{Bucket, Prefix, Role, DocumentID string}`.
- `token.Claims` with top-level `sub` via `jwt.RegisteredClaims.Subject`, plus `name`, `color`, `bucket`, `prefix`, `role`, `doc`, `templateRoles`.
- `token.NewIssuer(privateKey ed25519.PrivateKey, issuer, audience string, ttl time.Duration) (*Issuer, error)`.
- `(*Issuer).Sign(identity Identity, scope Scope) (string, time.Time, error)`.
- `(*Issuer).JWKS() map[string]any`.
- `(*Issuer).KeyID() string`.
- `token.LoadOrCreateSigningKey(path string, allowCreate bool) (ed25519.PrivateKey, error)`.

- [ ] **Step 1: Write the failing key tests**

`key_test.go`:
- `TestLoadOrCreateSigningKey`: temp dir; first call creates; file mode is `0600`; second call returns the same public key.
- `TestLoadSigningKeyMissing`: `allowCreate=false` and a missing path returns an error.

- [ ] **Step 2: Run and watch fail**

Run: `cd apps/flowdoc-app && go test ./internal/token -run TestLoad -v`
Expected: FAIL because the package does not exist.

- [ ] **Step 3: Implement `LoadOrCreateSigningKey`**

Use `crypto/ed25519`, `crypto/x509`, `encoding/pem`, `os.MkdirAll`, `os.WriteFile` with `0600`. The PEM type is `PRIVATE KEY` and the block is PKCS#8. Fail if an existing key is not Ed25519.

- [ ] **Step 4: Write the failing issuer tests**

`issuer_test.go`:
- `TestSignAndVerify`: generate a key, create an issuer with `issuer=https://flowdoc.test`, `audience=flowdoc`, `ttl=5m`; sign identity `{ID:"u1", Name:"Ada", Color:"#2563eb"}` and scope `{Bucket:"default", Prefix:"", Role:"editor", DocumentID:"doc-1"}`; parse with `jwt.ParseWithClaims` and the public key; assert `sub`, `name`, `bucket`, `prefix`, `role`, `doc`, `iss`, `aud`, and `exp` ≈ now+5m.
- `TestSignRejectsEmptyIdentity`: missing `ID` or `Name` returns an error.
- `TestSignRejectsInvalidScope`: empty bucket or invalid role returns an error.

- [ ] **Step 5: Implement the issuer**

Use `jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims)`, set `Token.Header["kid"] = issuer.KeyID()`, and sign with the private key. `keyID` is `base64.RawURLEncoding` of the first 8 bytes of `sha256(publicKey)`.

- [ ] **Step 6: Write the failing JWKS test**

`jwks_test.go`:
- `TestJWKSContainsEd25519Key`: `kty == "OKP"`, `crv == "Ed25519"`, `alg == "EdDSA"`, `use == "sig"`, `kid` matches `KeyID()`, and `x` decodes to the 32-byte public key.

- [ ] **Step 7: Implement JWKS and verify**

Run: `cd apps/flowdoc-app && gofmt -w . && go test ./internal/token -v`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/internal/token
git commit -m "feat: add Ed25519 FlowDoc token issuer and JWKS"
```

---

### Task 4: Add session and login-transaction stores

**Files:**
- Create: `apps/flowdoc-app/internal/session/store.go`
- Create: `apps/flowdoc-app/internal/session/store_test.go`
- Create: `apps/flowdoc-app/internal/auth/login.go`
- Create: `apps/flowdoc-app/internal/auth/login_test.go`

**Interfaces:**
- `session.Session{ID string; Identity token.Identity; DexAccessToken, DexRefreshToken string; DexExpiry time.Time; APIToken string; APIExpiry time.Time; CreatedAt, ExpiresAt time.Time}`.
- `session.Store` with `Create`, `Get`, `Update`, `Delete`.
- `session.ErrNotFound`.
- `session.NewMemoryStore(ttl time.Duration) *MemoryStore`.
- `auth.LoginTransaction{State, Nonce, Verifier, ReturnTo string; ExpiresAt time.Time}`.
- `auth.NewLoginTransaction(returnTo string) (*LoginTransaction, error)`.
- `auth.CodeChallenge(verifier string) string` (S256, base64url).
- `auth.LoginStore` with `Create`, `Consume`.
- `auth.NewMemoryLoginStore(ttl time.Duration) *MemoryLoginStore`.

- [ ] **Step 1: Write the failing session tests**

`store_test.go`:
- `TestCreateGetUpdateDelete`.
- `TestExpiredSessionIsNotFound`: use a fake clock or a 1ns TTL and sleep.
- `TestUnknownSessionIsNotFound`.

- [ ] **Step 2: Run and watch fail**

Run: `cd apps/flowdoc-app && go test ./internal/session -v`
Expected: FAIL because the package does not exist.

- [ ] **Step 3: Implement the memory store**

Use `sync.RWMutex`, a `map[string]*Session`, and 32 random bytes for the session ID (`crypto/rand`, base64url). `Get` removes expired entries. Do not add a background janitor in v1; expiry is checked on access.

- [ ] **Step 4: Write the failing login tests**

`login_test.go`:
- `TestNewLoginTransactionIsRandom`: two transactions have different state/nonce/verifier.
- `TestCodeChallenge`: the challenge equals base64url(SHA256(verifier)).
- `TestConsumeOnce`: the first consume returns the transaction; the second returns `ErrNotFound`.
- `TestReturnToValidation`: `returnTo` must be empty or start with `/` and not `//`; `https://evil.example` is rejected.
- `TestExpiredTransaction`: a 1ns TTL expires.

- [ ] **Step 5: Implement the login store and verify**

Run: `cd apps/flowdoc-app && gofmt -w . && go test ./internal/session ./internal/auth -v`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/internal/session apps/flowdoc-app/internal/auth
git commit -m "feat: add BFF session and OIDC login transaction stores"
```

---

### Task 5: Add the OIDC provider and login/callback handlers

**Files:**
- Create: `apps/flowdoc-app/internal/auth/oidc.go`
- Create: `apps/flowdoc-app/internal/auth/oidc_test.go`
- Create: `apps/flowdoc-app/internal/auth/handlers.go`
- Create: `apps/flowdoc-app/internal/auth/handlers_test.go`
- Create: `apps/flowdoc-app/internal/auth/identity.go`
- Create: `apps/flowdoc-app/internal/auth/identity_test.go`

**Interfaces:**
- `auth.Provider`:
  ```go
  AuthCodeURL(state, nonce, codeVerifier string) string
  Exchange(ctx context.Context, code, codeVerifier string) (*TokenSet, error)
  VerifyIDToken(ctx context.Context, rawIDToken, expectedNonce string) (*Identity, error)
  ```
- `auth.TokenSet{IDToken, AccessToken, RefreshToken string; Expiry time.Time}`.
- `auth.Identity{Subject, Name, Email string}`.
- `auth.NewOIDCProvider(ctx, issuer, clientID, clientSecret, redirectURL string, scopes []string) (*OIDCProvider, error)`.
- `auth.WaitForProvider(ctx context.Context, timeout, interval time.Duration, newProvider func(context.Context) (Provider, error)) (Provider, error)`: retries discovery; returns the last error on timeout.
- `auth.Handlers{Provider Provider; Sessions session.Store; Logins LoginStore; CookieName string; SecureCookies bool; SessionTTL, LoginTTL time.Duration; Now func() time.Time}`.
- Handlers: `Login`, `Callback`, `Session`, `Logout`.
- `auth.ColorFor(sub string) string` and `auth.DisplayName(identity Identity) string`.

- [ ] **Step 1: Write the failing handler tests with fakes**

`handlers_test.go`:
- `TestLoginRedirectsAndSetsLoginCookie`: a fake provider's `AuthCodeURL` returns `https://dex.test/auth?...`; response is 303 with `Location`; `flowdoc_login` cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`.
- `TestCallbackRejectsWrongState`: no/incorrect state returns 400 and does not create a session.
- `TestCallbackCreatesSession`: valid state, fake exchange returns an ID token, fake verifier returns `{Subject:"u1", Name:"Ada", Email:"ada@example.com"}`; response is 303 to `/`; `flowdoc_sid` cookie is set; `Sessions.Get` returns the identity.
- `TestSessionReturnsUser`: with a valid cookie, 200 with `{"authenticated":true,"user":{...}}`; without a cookie, `{"authenticated":false}`.
- `TestLogoutDeletesSession`: 204 and a subsequent `/bff/session` is unauthenticated.

- [ ] **Step 2: Run and watch fail**

Run: `cd apps/flowdoc-app && go test ./internal/auth -run TestLogin -v`
Expected: FAIL because the handlers do not exist.

- [ ] **Step 3: Implement the handlers**

Login: create/consume transaction; set `flowdoc_login` cookie to the state; redirect to `Provider.AuthCodeURL`. Callback: read the login cookie and the query `state`; require they match; `Logins.Consume(state)`; `Provider.Exchange(code, verifier)`; `Provider.VerifyIDToken(idToken, nonce)`; create `session.Session`; set `flowdoc_sid`; redirect to `ReturnTo` or `/`. Never log tokens.

- [ ] **Step 4: Write the failing provider-retry tests**

`oidc_test.go`:
- `TestWaitForProviderRetries`: the constructor fails twice then returns a fake provider; `WaitForProvider` returns it and the constructor was called 3 times.
- `TestWaitForProviderTimesOut`: the constructor always fails; the call returns the last error within the timeout.
- Use short intervals (1ms) so the test is fast.

- [ ] **Step 5: Implement `WaitForProvider` and `NewOIDCProvider`**

`WaitForProvider` loops with `time.NewTicker(interval)` until `timeout`, calling the constructor. `NewOIDCProvider` uses `oidc.NewProvider`, `provider.Verifier(&oidc.Config{ClientID: clientID})`, and `oauth2.Config`. Add `nonce` and PKCE `S256` to `AuthCodeURL`; pass `code_verifier` to `Exchange`. `VerifyIDToken` checks the nonce after verifying the signature/issuer/audience.

- [ ] **Step 6: Write the failing OIDC integration test**

`oidc_test.go` uses `httptest` to serve:
- `/.well-known/openid-configuration` with `issuer`, `authorization_endpoint`, `token_endpoint`, `jwks_uri`.
- `/keys` with a generated Ed25519 JWK.
- A token endpoint not needed for this test.

Then assert `NewOIDCProvider` discovers the provider and `VerifyIDToken` accepts a token signed with the test key and rejects a wrong nonce/audience. If building the signed ID token is too much for this task, test discovery only and leave the verifier to the Dex e2e; state that explicitly in the test name.

- [ ] **Step 7: Verify**

Run: `cd apps/flowdoc-app && gofmt -w . && go test ./internal/auth -v`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app/internal/auth
git commit -m "feat: add Dex OIDC login and session handlers"
```

---

### Task 6: Add document checking, the authorizer, and the collaboration token endpoint

**Files:**
- Create: `apps/flowdoc-app/internal/flowdoc/client.go`
- Create: `apps/flowdoc-app/internal/flowdoc/client_test.go`
- Create: `apps/flowdoc-app/internal/auth/authorizer.go`
- Create: `apps/flowdoc-app/internal/auth/authorizer_test.go`
- Create: `apps/flowdoc-app/internal/httpserver/collab.go`
- Create: `apps/flowdoc-app/internal/httpserver/collab_test.go`

**Interfaces:**
- `flowdoc.DocumentChecker`:
  ```go
  Check(ctx context.Context, token, documentID string) error
  ```
- `flowdoc.ErrNotFound`, `flowdoc.ErrForbidden`.
- `flowdoc.NewAPIClient(baseURL string, httpClient *http.Client) *APIClient`.
- `auth.Authorizer`:
  ```go
  ScopeFor(ctx context.Context, identity token.Identity, documentID string) (token.Scope, error)
  ```
- `auth.NewDemoAuthorizer(bucket, role string) *DemoAuthorizer`.
- `httpserver.NewCollabTokenHandler(sessions session.Store, issuer *token.Issuer, checker flowdoc.DocumentChecker, authorizer auth.Authorizer, now func() time.Time) http.Handler`.
- `GET /bff/collab-token?documentId=<uuid>` returns `{"token":"...","expiresAt":"RFC3339"}`.

- [ ] **Step 1: Write the failing API client tests**

`client_test.go` with `httptest`:
- 200 → nil.
- 404 → `ErrNotFound`.
- 401/403 → `ErrForbidden`.
- The request carries `Authorization: Bearer test-token`.
- A malformed document ID is rejected before the request.

- [ ] **Step 2: Implement the API client**

Use `net/http` and `encoding/json` only to read the status. The endpoint is `GET {baseURL}/api/documents/{id}`. Timeout: 5s.

- [ ] **Step 3: Write the failing authorizer tests**

`authorizer_test.go`:
- `DemoAuthorizer` returns `{Bucket:"default", Prefix:"", Role:"owner", DocumentID:"doc-1"}`.
- An empty `DocumentID` returns an error.
- An invalid role returns an error at construction.

- [ ] **Step 4: Write the failing collab-token tests**

`collab_test.go`:
- No session cookie → 401.
- Valid session + checker returns `ErrNotFound` → 404.
- Valid session + checker returns `ErrForbidden` → 403.
- Valid session + checker nil → 200; decode `token` and verify with the issuer's public key; assert `sub`, `name`, `bucket`, `role`, `doc`, `exp`.
- Unknown query params are ignored; missing `documentId` → 400.

- [ ] **Step 5: Implement and verify**

Run: `cd apps/flowdoc-app && gofmt -w . && go test ./internal/flowdoc ./internal/auth ./internal/httpserver -v`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/internal/flowdoc apps/flowdoc-app/internal/auth/authorizer.go apps/flowdoc-app/internal/auth/authorizer_test.go apps/flowdoc-app/internal/httpserver/collab.go apps/flowdoc-app/internal/httpserver/collab_test.go
git commit -m "feat: mint document-scoped collaboration tokens"
```

---

### Task 7: Add the authenticated API reverse proxy

**Files:**
- Create: `apps/flowdoc-app/internal/proxy/api.go`
- Create: `apps/flowdoc-app/internal/proxy/api_test.go`

**Interfaces:**
- `proxy.TokenSource func(ctx context.Context, r *http.Request) (string, error)`.
- `proxy.ErrUnauthenticated`.
- `proxy.NewAPIProxy(upstream *url.URL, tokenSource TokenSource) http.Handler`.
- The proxy forwards `/api/...` to `upstream` with:
  - `Authorization: Bearer <token>`
  - `X-Forwarded-For` set to the observed client IP (overwrite, never append)
  - `Cookie` and client `Authorization` stripped
  - `FlushInterval: -1` for SSE
- For an unauthenticated request, `tokenSource` returns an error and the proxy responds 401 without contacting the upstream.

- [ ] **Step 1: Write the failing proxy tests**

`api_test.go` with `httptest.NewServer` as the upstream:
- `TestProxyInjectsAuthAndStripsClientHeaders`: send `GET /api/documents` with `Authorization: Bearer attacker`, `Cookie: flowdoc_sid=x`, `X-Forwarded-For: 1.2.3.4`; upstream sees `Authorization: Bearer minted`, no `Cookie`, and `X-Forwarded-For` equal to the test client address.
- `TestProxyPreservesMethodPathBody`: `POST /api/documents` with a JSON body; upstream sees the same method/path/body.
- `TestProxyUnauthenticated`: tokenSource returns `ErrUnauthenticated`; response is 401 and upstream is not called.
- `TestProxyStreams`: upstream writes two chunks with a flush; the response reader can read the first chunk before the second is written. (Use a deadline or a channel.)

- [ ] **Step 2: Run and watch fail**

Run: `cd apps/flowdoc-app && go test ./internal/proxy -v`
Expected: FAIL because the package does not exist.

- [ ] **Step 3: Implement the proxy**

Use `httputil.ReverseProxy`; build the target URL in `Director`; delete untrusted headers; set `X-Forwarded-For` from `r.RemoteAddr` (strip the port, handle IPv6); set `FlushInterval: -1`. Do not forward the `Cookie` header.

- [ ] **Step 4: Verify**

Run: `cd apps/flowdoc-app && gofmt -w . && go test ./internal/proxy -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/internal/proxy
git commit -m "feat: proxy authenticated REST traffic through the BFF"
```

---

### Task 8: Wire the full BFF router, JWKS, and embedded SPA

**Files:**
- Create: `apps/flowdoc-app/internal/webassets/handler.go`
- Create: `apps/flowdoc-app/internal/webassets/handler_test.go`
- Create: `apps/flowdoc-app/internal/webassets/assets_dev.go`
- Create: `apps/flowdoc-app/internal/webassets/assets_embed.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server.go`
- Modify: `apps/flowdoc-app/internal/httpserver/server_test.go`
- Create: `apps/flowdoc-app/internal/httpserver/token_source.go`
- Create: `apps/flowdoc-app/internal/httpserver/token_source_test.go`
- Modify: `apps/flowdoc-app/cmd/flowdoc/main.go`

**Interfaces:**
- `webassets.NewHandler(fsys fs.FS) http.Handler`: serves files from `fsys`; if the path does not exist and has no file extension, serves `index.html`; if `index.html` is missing, returns 503 with a build hint.
- `webassets.FS(webDir string) (fs.FS, error)`:
  - `//go:build !embedspa`: `os.DirFS(webDir)` (default `web/dist`).
  - `//go:build embedspa`: `fs.Sub(embedded, "dist")` from `//go:embed all:dist`; `webDir` is ignored.
- `httpserver.New` mounts:
  - `GET /healthz`
  - `GET /.well-known/jwks.json`
  - `GET /bff/config` → `{"collabUrl":"...","bucket":"..."}`
  - `GET /bff/session`, `GET /bff/login`, `GET /bff/callback`, `POST /bff/logout`, `GET /bff/collab-token`
  - `/api/` → proxy
  - `/` → SPA
- `httpserver.NewSessionTokenSource(sessions session.Store, issuer *token.Issuer, cookieName, bucket, role string, now func() time.Time) proxy.TokenSource`: reads the session cookie, reuses a cached `APIToken` when it is valid for more than 60s, otherwise signs a bucket-scoped token, stores it in the session, and returns it; a missing/expired session returns `proxy.ErrUnauthenticated`.
- `main.go` loads the key, issuer, session store, login store, OIDC provider, API client, authorizer, proxy, and web assets; starts the server; handles graceful shutdown.

- [ ] **Step 1: Write the failing static-handler tests**

`handler_test.go` with `fstest.MapFS`:
- `GET /` → 200 `index.html`.
- `GET /assets/app.js` → the JS file with its content.
- `GET /doc/123` → `index.html` (SPA fallback).
- `GET /api/missing` → 404 (the handler itself; the router mounts `/api/` separately).
- Empty FS → 503 with a message mentioning `npm run app:dev` or `npm run app:build`.

- [ ] **Step 2: Implement the static handler**

Use `fs.Stat`, `path.Ext`, and `http.ServeContent`/`http.FileServer`. Only fallback for extensionless paths. Do not fallback for `/api`, `/bff`, or `/.well-known` (the router's more specific patterns already prevent this; add a test for the mounted router).

- [ ] **Step 3: Write the failing session token-source test**

`token_source_test.go`:
- Missing cookie → `proxy.ErrUnauthenticated`.
- Valid session with no cached token → returns a token whose claims have `bucket`, `prefix`, `role`, and `sub` from the session; the session now has `APIToken`/`APIExpiry`.
- Valid session with a cached token expiring in 5 minutes → returns the cached token and does not sign a new one (inject a fake signer or count `issuer.Sign` calls).
- Cached token expiring in 30 seconds → signs a new one.

- [ ] **Step 4: Implement the session token source**

Use `http.Request.Cookie`; get the session; reuse `APIToken` when `APIExpiry.After(now.Add(60*time.Second))`; otherwise `issuer.Sign(session.Identity, token.Scope{Bucket: bucket, Prefix: "", Role: role})`, set `session.APIToken/APIExpiry`, call `Sessions.Update`, and return the token. Return `proxy.ErrUnauthenticated` for a missing/expired session.

- [ ] **Step 5: Write the failing router test**

`server_test.go`:
- `GET /healthz` → 200.
- `GET /.well-known/jwks.json` → 200 with `keys` array.
- `GET /bff/config` → 200 with `collabUrl`.
- `GET /bff/session` without a cookie → 200 `{"authenticated":false}`.
- `GET /api/nope` without a session → 401 and the upstream is not called.
- `GET /doc/123` → the SPA handler's `index.html`.

- [ ] **Step 6: Implement `httpserver.New` and `main.go`**

Use a `Deps` struct so tests can inject fakes:
```go
type Deps struct {
    Issuer *token.Issuer
    Sessions session.Store
    Logins auth.LoginStore
    Provider auth.Provider
    Checker flowdoc.DocumentChecker
    Authorizer auth.Authorizer
    APIProxy http.Handler
    Web http.Handler
}
```
`main.go` wires the real implementations: `auth.WaitForProvider` for Dex discovery, `httpserver.NewSessionTokenSource` for the proxy, and `webassets.FS(cfg.WebDir)` for the SPA.

- [ ] **Step 7: Verify both build modes**

Run:
```bash
cd apps/flowdoc-app
gofmt -w .
go test ./...
go build ./cmd/flowdoc
mkdir -p internal/webassets/dist
printf '<!doctype html><title>test</title>' > internal/webassets/dist/index.html
go build -tags embedspa ./cmd/flowdoc
rm -rf internal/webassets/dist
```
Expected: tests pass; both builds succeed.

- [ ] **Step 8: Commit**

```bash
git add apps/flowdoc-app
git commit -m "feat: wire the BFF router, JWKS, and embedded SPA"
```

---

### Task 9: Scaffold the new Vite/React app with auth and the API client

**Files:**
- Create: `apps/flowdoc-app/web/package.json`
- Create: `apps/flowdoc-app/web/index.html`
- Create: `apps/flowdoc-app/web/vite.config.ts`
- Create: `apps/flowdoc-app/web/tsconfig.json`
- Create: `apps/flowdoc-app/web/src/main.tsx`
- Create: `apps/flowdoc-app/web/src/App.tsx`
- Create: `apps/flowdoc-app/web/src/styles.css`
- Create: `apps/flowdoc-app/web/src/auth/AuthProvider.tsx`
- Create: `apps/flowdoc-app/web/src/auth/AuthProvider.test.tsx`
- Create: `apps/flowdoc-app/web/src/api/client.ts`
- Create: `apps/flowdoc-app/web/src/api/client.test.ts`
- Modify: `package.json` (root workspaces)
- Modify: `package-lock.json`

**Interfaces:**
- Package name `@flowdoc/app-web`.
- `AuthProvider`/`useAuth` with `{loading, user, login(), logout()}`; user `{id, name, email, color}`.
- `apiRequest<T>(path, init?)`; `ApiError` with `status`/`body`.
- `listDocuments()`, `createDocument(title)`, `getDocument(id)`; `DocumentSummary` `{id, title, bucket, key, createdAt, updatedAt, address}`.
- `getAppConfig(): Promise<{collabUrl: string; bucket: string}>` calls `/bff/config`.
- Vite proxies `/api`, `/bff`, and `/.well-known` to `http://localhost:8088`.
- The SPA uses `BrowserRouter` with `/` (documents) and `/doc/:id` (editor) routes; deeper pages are added in later tasks.

- [ ] **Step 1: Add the workspace and package**

Root `package.json`:
```json
"workspaces": ["packages/*", "apps/*", "apps/flowdoc-app/web"]
```

`apps/flowdoc-app/web/package.json`:
```json
{
  "name": "@flowdoc/app-web",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run --passWithNoTests"
  },
  "dependencies": {
    "flowdoc": "0.1.0",
    "react": "^19.3.1",
    "react-dom": "^19.3.1",
    "react-router-dom": "^7.18.7"
  },
  "devDependencies": {
    "@testing-library/dom": "^10.4.2",
    "@testing-library/react": "^16.3.3",
    "@types/react": "^19.2.7",
    "@types/react-dom": "^19.2.3",
    "@vitejs/plugin-react": "^6.3.1",
    "jsdom": "^31.0.1",
    "typescript": "^5.9.3",
    "vite": "^8.4.1",
    "vitest": "^5.1.2"
  }
}
```

Run `npm install` at the root and commit the lockfile.

- [ ] **Step 2: Write the failing auth-provider test**

`AuthProvider.test.tsx` (`// @vitest-environment jsdom`):
- Mock `fetch` to return `{"authenticated":true,"user":{"id":"u1","name":"Ada","email":"ada@example.com","color":"#2563eb"}}`; render a child that calls `useAuth`; assert the user is exposed after loading.
- Mock `{"authenticated":false}`; assert `user` is null.
- `login()` sets `window.location.href` to `/bff/login?returnTo=...` (stub `window.location` or use a helper `loginURL(returnTo)` that is pure and testable).
- `logout()` calls `POST /bff/logout` and clears the user.

- [ ] **Step 3: Implement `AuthProvider`**

Fetch `/bff/session` with `credentials: 'same-origin'`. Provide `login()`/`logout()`; `logout` awaits the POST, sets `user` null, and navigates to `/`.

- [ ] **Step 4: Write the failing API client test**

`client.test.ts`:
- 200 JSON returns the decoded body.
- 204 returns `undefined`.
- Non-2xx throws `ApiError` with the status/body.
- Network failure throws `ApiError` with status 0.
- `listDocuments` unwraps `{documents}`.
- `getAppConfig` returns `{collabUrl, bucket}` from `/bff/config`.

- [ ] **Step 5: Implement `client.ts` and the app shell skeleton**

Use relative paths. `apiRequest` sets `Content-Type: application/json` when a body is present and never sets an `Authorization` header (the BFF does that). `App.tsx` renders a minimal `AuthProvider` + `BrowserRouter` with placeholder pages; later tasks replace the placeholders.

- [ ] **Step 6: Verify**

Run:
```bash
npm run build -w flowdoc
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
```
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add package.json package-lock.json apps/flowdoc-app/web
git commit -m "feat: scaffold the embedded Vite/React app with auth"
```

---

### Task 10: Build the login and documents pages

**Files:**
- Create: `apps/flowdoc-app/web/src/components/AppShell.tsx`
- Create: `apps/flowdoc-app/web/src/pages/LoginPage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/DocumentsPage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/LoginPage.test.tsx`
- Create: `apps/flowdoc-app/web/src/pages/DocumentsPage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/App.tsx`
- Modify: `apps/flowdoc-app/web/src/styles.css`

**Interfaces:**
- `AppShell` renders the FlowDoc header, the signed-in user, logout, and the page children.
- `LoginPage` shows the demo credentials and a “Sign in with Dex” button that calls `login()`.
- `DocumentsPage` calls `listDocuments()` on mount, renders a list with links to `/doc/{id}`, and has a “New document” action that calls `createDocument(title)` and navigates to the new document.

- [ ] **Step 1: Write the failing page tests**

`DocumentsPage.test.tsx`:
- Mock `listDocuments` to return two documents; assert both titles and links are rendered.
- Mock `createDocument`; click “New document”, enter a title, submit; assert `createDocument` is called and the router navigates to `/doc/new-id`.
- On a failed load, assert an error message and no crash.

`LoginPage.test.tsx`:
- Assert the demo credentials are visible.
- Click “Sign in with Dex”; assert `login()` was called.

- [ ] **Step 2: Run and watch fail**

Run: `npm test -w @flowdoc/app-web -- src/pages`
Expected: FAIL because the pages do not exist.

- [ ] **Step 3: Implement the pages and shell**

Use `useAuth()`. If `loading`, render a small loading state. If unauthenticated, render `LoginPage`. If authenticated, render the app shell and routes. Keep the visual style simple and aligned with the sandbox (same fonts/colors); use `flowdoc/styles.css` plus a small app stylesheet.

- [ ] **Step 4: Verify**

Run: `npm test -w @flowdoc/app-web && npm run typecheck -w @flowdoc/app-web`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/flowdoc-app/web
git commit -m "feat: add login and documents pages to the app"
```

---

### Task 11: Add the collaborative editor page and token refresh

**Files:**
- Create: `apps/flowdoc-app/web/src/api/collab.ts`
- Create: `apps/flowdoc-app/web/src/api/collab.test.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useCollabToken.ts`
- Create: `apps/flowdoc-app/web/src/hooks/useCollabToken.test.ts`
- Create: `apps/flowdoc-app/web/src/pages/DocumentPage.tsx`
- Create: `apps/flowdoc-app/web/src/pages/DocumentPage.test.tsx`
- Modify: `apps/flowdoc-app/web/src/App.tsx`

**Interfaces:**
- `fetchCollabToken(documentId: string): Promise<{token: string; expiresAt: string}>` calls `/bff/collab-token?documentId=<uuid>`.
- `useCollabToken(documentId)` returns `{token, error, refresh}`:
  - fetches on mount and when `documentId` changes;
  - schedules `refresh` at `expiresAt - 60s`;
  - refreshes on `visibilitychange` when the tab becomes visible;
  - `refresh` returns the new token and updates state.
- `DocumentPage`:
  - loads `getDocument(id)` and `getDocumentConfig()` (`/bff/config`);
  - calls `useCollabToken(id)`;
  - renders `<CollaborativeEditor documentId={id} collabUrl={config.collabUrl} accessToken={token} refreshAccessToken={refresh} user={{name: auth.user.name, color: auth.user.color}} ... />`;
  - shows a status badge and an error banner; on a 401 from the token endpoint, offers a sign-in link.

- [ ] **Step 1: Write the failing collab API test**

`collab.test.ts`: mock `fetch`; assert the URL includes the document id; decode `{token, expiresAt}`; non-2xx throws `ApiError`.

- [ ] **Step 2: Write the failing hook test**

`useCollabToken.test.ts` with fake timers:
- Initial fetch returns a token with `expiresAt` 5 minutes ahead; assert the token is available.
- Advance to `expiresAt - 60s`; assert a second fetch happened and the new token is returned.
- Call `refresh()` explicitly; assert the token changes.
- A rejected fetch exposes `error` and leaves `token` null.

- [ ] **Step 3: Write the failing page test**

`DocumentPage.test.tsx`:
- Mock `flowdoc` with a `CollaborativeEditor` stub that captures props; assert it receives the document id, collab URL, token, and a `refreshAccessToken` function.
- Mock `getDocument` and `/bff/config`; assert the page renders the title.
- Call the captured `refreshAccessToken`; assert a new token is fetched.

- [ ] **Step 4: Implement and verify**

Run:
```bash
npm test -w @flowdoc/app-web
npm run typecheck -w @flowdoc/app-web
```
Expected: PASS.

- [ ] **Step 5: Add the two-tab browser proof**

Create `scripts/app-two-tab-sync.mjs` using Playwright:
- Assume the app is running at `APP_URL` (default `http://localhost:5173`).
- Sign in as the demo user (fill Dex’s login/password fields).
- Create a document.
- Open the document in two pages.
- Type a unique marker in page 1’s editor.
- Wait up to 5s for page 2 to contain the marker.
- Print the observed texts on failure.

Run it manually once the dev script from Task 12 exists. This script becomes part of the final e2e verification.

- [ ] **Step 6: Commit**

```bash
git add apps/flowdoc-app/web scripts/app-two-tab-sync.mjs
git commit -m "feat: open documents in the real app with refreshable collab tokens"
```

---

### Task 12: Add app scripts, env files, docs, and the end-to-end proof

**Files:**
- Create: `.env.app.example`
- Modify: `.gitignore`
- Create: `scripts/app-dev.mjs`
- Create: `scripts/app-build.mjs`
- Create: `scripts/app-e2e.mjs`
- Modify: `package.json` (scripts)
- Modify: `mise.toml` (tasks)
- Modify: `README.md`
- Modify: `docs/getting-started.md`
- Modify: `docs/operations.md`
- Modify: `docs/SECURITY.md`
- Modify: `docs/editor.md`
- Regenerate: `docs/guide.html`

**Interfaces:**
- `.env.app` is gitignored; `.env.app.example` is committed.
- `npm run app:dev` starts Dex, waits for discovery, starts the Node server with the app env, starts the Go BFF, starts Vite, and prints the app URL + demo credentials.
- `npm run app:build` builds `flowdoc`, builds the SPA, copies it to `internal/webassets/dist`, and runs `go build -tags embedspa`.
- `npm run app:go:test` runs `go test ./...` in `apps/flowdoc-app`.
- `npm run app:e2e` runs the two-tab Playwright proof against the full stack.

- [ ] **Step 1: Write `.env.app.example`**

```dotenv
# Node API/collab server overrides for the real app.
NODE_ENV=development
AUTH_MODE=jwt
AUTH_ISSUER=http://localhost:8088
AUTH_AUDIENCE=flowdoc
AUTH_JWKS_URL=http://localhost:8088/.well-known/jwks.json
CORS_ORIGIN=http://localhost:5173
AUTO_MIGRATE=true

# Go BFF.
BFF_ADDR=:8088
BFF_PUBLIC_URL=http://localhost:8088
BFF_ENV=development
BFF_COOKIE_NAME=flowdoc_sid
BFF_SECURE_COOKIES=false
BFF_SESSION_TTL=8h
BFF_SIGNING_KEY_FILE=../../.data/flowdoc-app-signing-key.pem
BFF_ALLOW_EPHEMERAL_KEY=true
OIDC_ISSUER=http://localhost:5556/dex
OIDC_CLIENT_ID=flowdoc-web
OIDC_CLIENT_SECRET=
OIDC_REDIRECT_URL=http://localhost:5173/bff/callback
OIDC_SCOPES=openid,profile,email,offline_access
FLOWDOC_ISSUER=http://localhost:8088
FLOWDOC_AUDIENCE=flowdoc
FLOWDOC_TOKEN_TTL=5m
API_UPSTREAM=http://localhost:3000
COLLAB_URL=ws://localhost:1234
FLOWDOC_DEMO_BUCKET=default
FLOWDOC_DEMO_ROLE=owner
```

Add `.env.app` to `.gitignore`.

- [ ] **Step 2: Implement `scripts/app-dev.mjs`**

- Load `.env.app` if present; fail with a copy hint if missing.
- Start `docker compose up -d --wait db redis` and `docker compose --profile app up -d dex`.
- Poll `http://localhost:5556/dex/.well-known/openid-configuration` for up to 30s.
- Run `npm run db:migrate`.
- Spawn `npm run dev:server` with `env: {...process.env, ...appEnv}`.
- Poll `http://localhost:3000/api/health`.
- Spawn `go run ./cmd/flowdoc` in `apps/flowdoc-app` with the app env.
- Poll `http://localhost:8088/healthz`.
- Spawn `npm run dev -w @flowdoc/app-web` with the app env.
- On SIGINT/SIGTERM, terminate children and exit.
- Print:
  ```text
  App:   http://localhost:5173
  Dex:   http://localhost:5556/dex
  Login: demo@flowdoc.local / flowdoc-demo
  ```

- [ ] **Step 3: Implement `scripts/app-build.mjs`**

```text
npm run build -w flowdoc
npm run build -w @flowdoc/app-web
rm -rf apps/flowdoc-app/internal/webassets/dist
cp -R apps/flowdoc-app/web/dist apps/flowdoc-app/internal/webassets/dist
cd apps/flowdoc-app && go build -tags embedspa -o ../../.data/flowdoc-app ./cmd/flowdoc
```

- [ ] **Step 4: Implement `scripts/app-e2e.mjs`**

Start the same stack as `app:dev` but with the built SPA served by the Go BFF on 8088 (or Vite, if using `app:dev`). Use Playwright:
- Navigate to the app.
- Sign in with `demo@flowdoc.local` / `flowdoc-demo`.
- Create a document.
- Open it in two pages.
- Type a unique marker in page 1; assert page 2 receives it within 5s.
- Stop the Go BFF, restart it, type a second marker; assert page 2 receives it after the editor re-authenticates. (This proves the refresh path and JWKS refetch.)
- Always tear down child processes.

- [ ] **Step 5: Add root scripts and mise tasks**

`package.json`:
```json
"app:dev": "node scripts/app-dev.mjs",
"app:build": "node scripts/app-build.mjs",
"app:go:test": "cd apps/flowdoc-app && go test ./...",
"app:e2e": "node scripts/app-e2e.mjs"
```

`mise.toml`: add these tasks (the documented entrypoints):

```toml
[tasks."app:dex-up"]
description = "Start the Dex sidecar for the real app"
run = "docker compose --profile app up -d dex"

[tasks."app:dev"]
description = "Start Dex, the Node services, the Go BFF, and the Vite app"
run = "node scripts/app-dev.mjs"

[tasks."app:build"]
description = "Build flowdoc, the SPA, and the embedded Go binary"
run = "node scripts/app-build.mjs"

[tasks."app:test"]
description = "Run the Go BFF tests and the embedded app tests"
run = "cd apps/flowdoc-app && go test ./... && cd ../.. && npm test -w @flowdoc/app-web"

[tasks."app:e2e"]
description = "Run the Dex login + two-tab collaboration proof"
run = "node scripts/app-e2e.mjs"
```

Keep the npm scripts as aliases for people who do not use mise. Document `mise run app:dev` as the primary command and `npm run app:dev` as the fallback.

- [ ] **Step 6: Update docs**

- `README.md`: a “Run the real app” section with prerequisites, `cp .env.app.example .env.app`, `mise run app:dev` (fallback `npm run app:dev`), the URL, and the demo credentials. State that the sandbox (`npm run dev`) remains available.
- `docs/getting-started.md`: the same quickstart plus the architecture summary.
- `docs/operations.md`: the new env vars, Dex sidecar, JWKS endpoint, and the `AUTH_MODE=jwt` switch.
- `docs/SECURITY.md`: Dex identity, BFF session/token exchange, short-lived FlowDoc tokens, JWKS verification, cookie settings, and the demo-only static user.
- `docs/editor.md`: add the `refreshAccessToken` row and the `unauthorized` status.
- Run `npm run docs:html` and keep the generated `docs/guide.html` in sync.

- [ ] **Step 7: Run the full verification**

```bash
mise run app:test
npm run typecheck -ws --if-present
npm test -ws --if-present
mise run app:build
mise run docs-check
```

Then, with the stack up:
```bash
mise run app:e2e
```

Expected:
- Go tests pass.
- Typechecks/tests pass.
- The SPA build and `go build -tags embedspa` succeed.
- The e2e signs in through Dex, syncs two pages, and recovers after a BFF restart.

- [ ] **Step 8: Commit**

```bash
git add .env.app.example .gitignore package.json package-lock.json mise.toml scripts/app-*.mjs scripts/app-two-tab-sync.mjs README.md docs
git commit -m "feat: run the real app with Dex and the Go BFF"
```

---

## Self-Review

**Spec coverage**

- Dex identity/login → Tasks 1, 5, 12.
- Go BFF OIDC/session → Tasks 2, 4, 5.
- Short-lived FlowDoc tokens + JWKS → Tasks 3, 6.
- API proxy → Task 7.
- Embedded SPA → Tasks 8, 9.
- Real app documents/editor → Tasks 10, 11.
- Token refresh and recovery → Task 0, 11, 12 e2e.
- Docs/run scripts → Task 12.
- Non-goals (no Go collab rewrite, no embedded Dex, no full parity) are stated in the spec and constraints.

**Type consistency**

- `token.Identity` is used by `session.Session`, `auth.Authorizer`, and the token issuer.
- `token.Scope` is produced by `auth.Authorizer` and consumed by `token.Issuer.Sign`.
- `auth.Provider` is implemented by `OIDCProvider` and faked in handler tests.
- `flowdoc.DocumentChecker` is consumed by the collab token handler.
- `session.Store` is used by the auth handlers and the collab endpoint.
- Frontend `SessionUser` matches the BFF’s `/bff/session` response.
- `fetchCollabToken` returns `{token, expiresAt}`, which `useCollabToken` and `DocumentPage` consume.

**Review Focus mapping**

1. Dex unreachable → Task 5/12 (startup retry/fail-fast) and Task 5 provider test.
2. Missing/expired session → Task 5 handler tests, Task 6 401 test, Task 11 page test.
3. Document not found/out of scope → Task 6 404/403 tests.
4. Token expires mid-session → Task 10 hook test, Task 11 refresh test, Task 12 e2e restart.
5. Header spoofing → Task 7 proxy test.
6. SPA deep links → Task 8 fallback test.
7. BFF restart/key rotation → Task 12 e2e restart; JWKS is fetched lazily by the Node server.

**Proportion**

The plan is detailed because the work spans two runtimes, a new auth flow, and a new app; the code bodies are left to the implementer. No task defines the same type twice.
