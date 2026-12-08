# Go BFF + Dex + Embedded React App — Design

## Intent

Make the showcase feel like a real product rather than a dev-token sandbox:

- **Dex** is the OIDC identity provider.
- A new **Go BFF** owns the login session, serves the SPA, proxies the REST API,
  and mints short-lived FlowDoc tokens.
- A **separate Vite/React app**, embedded in the Go binary for production, uses
  the existing `flowdoc` React package.
- The existing **Node API + Hocuspocus collaboration server stays unchanged**.

The point is to exercise the production auth shape without rewriting the
collaboration core.

## Goals

- Sign in through Dex with authorization code + PKCE.
- Keep Dex tokens and the browser session server-side; the SPA gets no
  long-lived token.
- Mint short-lived FlowDoc JWTs from the BFF and verify them in the Node server
  through JWKS — the same path production uses.
- Give the editor a `accessToken` / `refreshAccessToken` pair that refreshes
  without recreating the provider or losing unsynced edits.
- Serve a real app: sign in, list documents, create a document, open the
  collaborative editor, see another tab's edits.
- One command starts Dex, the Node services, the Go BFF, and the Vite app.

## Non-goals

- Replacing Hocuspocus/Lexical/Yjs with a Go or Rust collaboration server.
- Embedding Dex inside the Go binary. Dex runs as a sidecar/container.
- Full feature parity with `apps/web` (templates, FlowDoc import/export,
  translation, comments, tree history). The sandbox remains the kitchen sink.
- A production multi-instance session store in v1. The BFF uses an in-memory
  store behind an interface; Redis/Postgres is a follow-up.
- Proxying the collaboration WebSocket through the BFF. The SPA connects
  directly to Hocuspocus with a short-lived token.

## Architecture

```text
Browser (React SPA)
  │  HttpOnly session cookie
  ▼
Go BFF ──────────────► Dex (OIDC, sidecar)
  │  verifies Dex ID token
  │  mints short-lived FlowDoc token
  │
  ├──► Node API (REST proxy, token injected)
  └──► Node Hocuspocus (direct WS, token in auth message)
          verifies FlowDoc token via BFF JWKS
```

Components:

| Component | Responsibility |
| --- | --- |
| Dex | Identity. Static demo user; public SPA client; PKCE; refresh tokens. |
| Go BFF | OIDC flow, session cookie, token exchange, JWKS, API proxy, SPA serving. |
| Node API | Existing REST API and Hocuspocus server, untouched except `AUTH_MODE=jwt` env. |
| SPA | New Vite/React app; documents list and collaborative editor using `flowdoc`. |
| `flowdoc` | Existing React package; no auth assumptions beyond `accessToken`/`refreshAccessToken`. |

## Token flows

### Login

1. SPA sends the browser to `GET /bff/login?returnTo=/doc/<id>`.
2. BFF creates `state`, `nonce`, and a PKCE verifier, stores a short-lived login
   transaction, sets a login cookie, and redirects to Dex.
3. Dex authenticates the user and redirects to
   `GET /bff/callback?code=...&state=...`.
4. BFF validates state, exchanges the code with PKCE, verifies the ID token
   (`iss`, `aud`, `exp`, nonce), creates a server-side session, sets an
   HttpOnly `SameSite=Lax` cookie, and redirects to `returnTo` or `/`.

### API proxy

1. SPA calls relative `/api/...` paths.
2. BFF resolves the session, mints (or reuses) a short-lived bucket-scoped
   FlowDoc token, strips the browser cookie and any client `Authorization`
   header, sets `Authorization: Bearer <token>`, sets `X-Forwarded-For` to the
   observed client address, and proxies to the Node API.
3. The Node API verifies the FlowDoc token against the BFF JWKS.

### Collaboration token

1. SPA calls `GET /bff/collab-token?documentId=<uuid>`.
2. BFF checks the document exists and is readable using the session API token,
   then mints a document-scoped FlowDoc token (`doc` claim) with a short TTL.
3. SPA passes the token to `CollaborativeEditor` as `accessToken`.
4. On expiry or authentication failure, `refreshAccessToken` calls the same
   endpoint. The editor sends the new token over the live Hocuspocus connection
   (`sendToken`) and the server re-verifies it in `onTokenSync`.

### FlowDoc token claims

Top-level claims match `packages/server/src/auth-jwt.ts`:

- `sub`, `name`, optional `color`
- `bucket`, `prefix`, `role`
- optional `doc`
- optional `templateRoles`
- `iss`, `aud`, `exp`, `nbf`, `iat`

The BFF signs with Ed25519 and publishes
`/.well-known/jwks.json`. The Node server runs with:

```text
AUTH_MODE=jwt
AUTH_ISSUER=http://localhost:8088
AUTH_AUDIENCE=flowdoc
AUTH_JWKS_URL=http://localhost:8088/.well-known/jwks.json
```

## Security

- Session cookie: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` in production.
- OIDC: state, nonce, PKCE `S256`; login transactions expire after 10 minutes.
- FlowDoc tokens: 5-minute TTL, document or bucket scoped, signed Ed25519,
  verified via JWKS.
- The BFF never exposes Dex access/refresh tokens to the SPA.
- The API proxy strips the BFF session cookie and client-supplied
  `Authorization`/`X-Forwarded-For` headers.
- Dex is dev-only here: a static demo user. Production points the same BFF at
  the real IdP and a real host authorization service.
- The signing key is persisted in `.data/` for the showcase. Production requires
  an explicit key file and secure cookies.

## Dev topology

```text
Dex                 http://localhost:5556/dex   (docker compose, profile "app")
Node API/collab     http://localhost:3000, ws://localhost:1234
Go BFF              http://localhost:8088
Vite app            http://localhost:5173       (proxies /api, /bff, /.well-known)
```

- `npm run app:dev` starts the whole stack.
- In dev, Vite serves the SPA and proxies to the BFF.
- In production, `npm run app:build` builds the SPA, copies it into the Go
  module, and builds the binary with `-tags embedspa`; the Go binary serves the
  SPA with SPA fallback.
- The existing `npm run dev` / `AUTH_MODE=dev` sandbox remains available.

## Decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Go HTTP stack | stdlib `net/http` + `go-oidc` + `oauth2` + `golang-jwt` | Small, standard, matches the security-sensitive work. |
| Session store | In-memory behind `session.Store` | Enough for the showcase; the interface leaves Redis/Postgres open. |
| Token issuer | BFF itself, JWKS endpoint | Production-shaped: host backend mints scoped tokens, server verifies via JWKS. |
| Dex deployment | Sidecar container | Independent upgrades, standard operations, no embedding coupling. |
| SPA embedding | `go:embed` behind `-tags embedspa` | Dev/test builds work without a built SPA; the release binary is self-contained. |
| Demo authorization | `FLOWDOC_DEMO_BUCKET` + `FLOWDOC_DEMO_ROLE` behind an `Authorizer` seam | Keeps the demo working without inventing a full ACL service. |
| Collaboration server | Existing Node/Hocuspocus | The CRDT/protocol stack is the expensive, risky rewrite. |

## Open questions

None for v1. Future work: Redis/Postgres session store, Dex group/role mapping,
WebSocket-through-BFF proxy, and a production authorizer.
