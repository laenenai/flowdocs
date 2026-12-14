// Package httpserver builds the HTTP surface of the flowdoc Go BFF:
// the login and session endpoints, the JWKS, the SPA's boot
// configuration, the API proxy, and the SPA itself, all on one mux
// with the BFF's path families kept apart.
package httpserver

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// DefaultLoginTTL is the lifetime of one login transaction and its
// cookie: the ten minutes a user takes to pick an identity at Dex and
// come back. The configuration owns no such setting — the spec fixes
// the value — so this constant is the one source both New (for the
// handlers' cookie Max-Age) and main.go (for the login store) wire
// from.
const DefaultLoginTTL = 10 * time.Minute

// Deps carries the collaborators the BFF is wired from. The production
// wiring in main.go builds every one of them; tests inject fakes for
// the collaborators a route needs and leave the rest nil. A nil
// APIProxy or Web answers 503 on the routes they own, so an
// incompletely wired server refuses requests visibly instead of
// panicking.
type Deps struct {
	// Issuer signs the FlowDoc tokens and publishes the JWKS.
	Issuer *token.Issuer
	// Sessions holds the logged-in browsers.
	Sessions session.Store
	// Logins holds the in-flight login transactions.
	Logins auth.LoginStore
	// Provider builds authorization URLs and verifies the OIDC
	// responses.
	Provider auth.Provider
	// Checker resolves a document to its tree metadata, for the
	// collaboration-token endpoint and the API proxy.
	Checker flowdoc.TreeMetadataChecker
	// Authorizer decides the tree grant a collaboration token is
	// signed with, after the metadata check.
	Authorizer auth.TreeAuthorizer
	// APIProxy forwards the SPA's authenticated REST traffic to the
	// FlowDoc API, swapping the session cookie for a minted token.
	APIProxy http.Handler
	// APITokens mints API tokens for document access checks.
	APITokens proxy.TokenSource
	// AppStore owns people, document membership, and command data.
	AppStore appdb.Store
	// PdfStore owns standalone PDF metadata and authorization.
	PdfStore appdb.PdfDocumentStore
	// Web serves the SPA's static build.
	Web http.Handler
}

// New returns the HTTP handler for the BFF, mounted as:
//
//	GET  /healthz                the liveness probe
//	GET  /.well-known/jwks.json  the issuer's JWKS (the collab
//	                             server's AUTH_JWKS_URL target)
//	GET  /bff/config             the SPA's boot configuration
//	GET  /bff/session             who the browser is
//	GET  /bff/login               start the OIDC flow
//	GET  /bff/callback            finish the OIDC flow
//	POST /bff/logout              end the session
//	GET  /bff/collab-token         the collaboration ticket
//	POST /bff/pdf-documents        create a standalone PDF document
//	GET  /bff/pdf-documents        list the caller's standalone PDFs
//	POST /api/csp-report           unauthenticated CSP report intake
//	/api/                          the FlowDoc API, through the proxy
//	/                              the SPA
//
// The SPA handler answers 404 under /api, /bff, and /.well-known even
// though the mux routes those families elsewhere, so a path no route
// claims can never be masked by the app shell.
func New(cfg config.Config, deps Deps) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(`{"ok":true}`))
	})

	// The JWKS. Only the public key ever leaves the process.
	mux.HandleFunc("GET /.well-known/jwks.json", func(w http.ResponseWriter, _ *http.Request) {
		if deps.Issuer == nil {
			http.Error(w, "jwks unavailable", http.StatusServiceUnavailable)
			return
		}
		writeJSON(w, deps.Issuer.JWKS())
	})

	// The SPA's boot configuration: where the collaboration server
	// listens and which bucket the demo grants.
	mux.HandleFunc("GET /bff/config", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, bffConfig{
			CollabURL:  cfg.CollabURL,
			Bucket:     cfg.DemoBucket,
			PDFEnabled: cfg.PDFEnabled,
		})
	})

	// The OIDC login flow and the session it leaves behind. The login
	// TTL is the package's fixed ten minutes, the same constant the
	// wiring builds the login store from.
	handlers := auth.Handlers{
		Provider:      deps.Provider,
		Sessions:      deps.Sessions,
		Logins:        deps.Logins,
		CookieName:    cfg.CookieName,
		SecureCookies: cfg.SecureCookies,
		SessionTTL:    cfg.SessionTTL,
		LoginTTL:      DefaultLoginTTL,
	}
	mux.HandleFunc("GET /bff/login", handlers.Login)
	mux.HandleFunc("GET /bff/callback", handlers.Callback)
	mux.HandleFunc("GET /bff/session", handlers.Session)
	mux.HandleFunc("POST /bff/logout", handlers.Logout)

	// The collaboration-token endpoint, mounted from the very
	// collaborators the wiring built. The metadata token is a viewer
	// credential for the demo bucket: the endpoint narrows it to the
	// requested document and strips tree grants before signing.
	mux.Handle("GET /bff/collab-token", NewCollabTokenHandler(
		deps.Sessions, deps.Issuer, deps.Checker, deps.Authorizer,
		token.Scope{Bucket: cfg.DemoBucket, Prefix: "", Role: token.RoleViewer},
		cfg.CookieName, time.Now,
	))

	// The BFF-owned app data. People and commands need only a session;
	// member and mention routes additionally verify engine read access.
	reader := newSessionReader(deps.Sessions, cfg.CookieName, time.Now)
	access := newDocumentAccess(deps.Sessions, deps.APITokens, deps.Checker, cfg.CookieName, time.Now)
	appRoute := func(handler http.Handler, what string) http.Handler {
		if deps.Sessions == nil || deps.AppStore == nil {
			return unavailable(what)
		}
		return handler
	}
	mux.Handle("GET /bff/people", appRoute(
		NewPeopleHandler(reader.sessions, reader.cookieName, deps.AppStore, reader.now), "people store",
	))
	mux.Handle("GET /bff/commands", appRoute(
		NewCommandsHandler(reader.sessions, reader.cookieName, deps.AppStore, reader.now), "commands store",
	))
	members := NewMembersHandler(access, deps.AppStore)
	memberRoute := func(handler http.HandlerFunc) http.Handler {
		if deps.Sessions == nil || deps.APITokens == nil || deps.Checker == nil || deps.AppStore == nil {
			return unavailable("document members")
		}
		return handler
	}
	mux.Handle("POST /bff/documents/{id}/members/bootstrap", memberRoute(members.Bootstrap))
	mux.Handle("GET /bff/documents/{id}/members", memberRoute(members.List))
	mux.Handle("POST /bff/documents/{id}/members", memberRoute(members.Add))
	mux.Handle("DELETE /bff/documents/{id}/members/{personId}", memberRoute(members.Remove))
	mux.Handle("GET /bff/documents/{id}/mentions", memberRoute(members.Mentions))

	pdfDocuments := newPdfDocumentsHandler(deps.Sessions, cfg.CookieName, deps.APITokens, deps.PdfStore, cfg.APIUpstream, nil)
	pdfRoute := pdfDocuments
	if deps.Sessions == nil || deps.APITokens == nil || deps.PdfStore == nil {
		pdfRoute = unavailable("pdf documents store")
	}
	mux.Handle("/bff/pdf-documents", pdfRoute)

	// Browser CSP reports bypass the session proxy. The exact path takes
	// precedence over /api/ (Go 1.22 ServeMux), and the handler itself rejects
	// every non-POST method without consulting a session.
	mux.Handle("/api/csp-report", newCSPReportHandler(cfg.APIUpstream))

	// The SPA's REST traffic, through the proxy; then the SPA itself.
	mux.Handle("/api/", orUnavailable(deps.APIProxy, "api proxy"))
	mux.Handle("/", orUnavailable(deps.Web, "spa"))

	// The security headers wrap the whole mux, so every BFF answer —
	// the SPA, /healthz, the JWKS, the /bff family, and the proxied
	// /api per the ownership split documented on withSecurityHeaders —
	// carries the PDF-safe policy.
	return withSecurityHeaders(mux, SecurityHeadersConfig{
		CSPConnectSrc: cfg.CSPConnectSrc,
		CSPReportOnly: cfg.CSPReportOnly,
		HSTS:          cfg.HSTS,
	})
}

// bffConfig is the /bff/config wire shape: where the SPA finds the
// collaboration server, and which bucket the demo grants it.
type bffConfig struct {
	CollabURL  string `json:"collabUrl"`
	Bucket     string `json:"bucket"`
	PDFEnabled bool   `json:"pdfEnabled"`
}

// writeJSON marshals v and writes it as one JSON body, so even a
// marshal failure is still answered as 500 before any byte is written.
func writeJSON(w http.ResponseWriter, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		http.Error(w, "json response failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(payload)
}

// orUnavailable answers 503 with what was not wired when handler is
// nil, so a route without its collaborator refuses requests visibly
// rather than panicking on them.
func orUnavailable(handler http.Handler, what string) http.Handler {
	if handler == nil {
		return unavailable(what)
	}
	return handler
}

// unavailable answers every request with the same 503 and the name of
// what is missing.
func unavailable(what string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, what+" unavailable", http.StatusServiceUnavailable)
	})
}
