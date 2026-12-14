package httpserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/config"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/webassets"
)

// routerIndexHTML is the app shell the router's SPA test expects.
const routerIndexHTML = `<!doctype html><title>router test</title>`

// fakeProvider stands in for Dex: the router tests never run a login
// to completion, so the provider only has to build authorization URLs
// and answer the endpoints the router never reaches with errors.
type fakeProvider struct{}

func (fakeProvider) AuthCodeURL(state, _, _ string) string {
	return "https://dex.test/auth?state=" + url.QueryEscape(state)
}

func (fakeProvider) Exchange(context.Context, string, string) (*auth.TokenSet, error) {
	return nil, errors.New("fake provider: exchange not wired for this test")
}

func (fakeProvider) VerifyIDToken(context.Context, string, string) (*auth.Identity, error) {
	return nil, errors.New("fake provider: id token verification not wired for this test")
}

// Compile-time proof that the fake satisfies the interface the router
// mounts.
var _ auth.Provider = fakeProvider{}

// routerAppStore combines the people/commands fake with a successful bootstrap
// so the router test can prove requests reach each group of app handlers.
type routerAppStore struct {
	peopleCommandStore
	bootstrapCalls int
	gotDocumentID  string
}

func (s *routerAppStore) BootstrapMembership(_ context.Context, documentID string, _ appdb.Person) ([]appdb.Member, bool, error) {
	s.bootstrapCalls++
	s.gotDocumentID = documentID
	return nil, true, nil
}

var _ appdb.Store = (*routerAppStore)(nil)

// upstreamCounter is a fake FlowDoc API that counts what the proxy
// forwards, so a test can prove an anonymous request never left the
// BFF.
type upstreamCounter struct {
	mu     sync.Mutex
	calls  int
	server *httptest.Server
}

func newUpstreamCounter(t *testing.T) *upstreamCounter {
	t.Helper()
	upstream := &upstreamCounter{}
	upstream.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstream.mu.Lock()
		upstream.calls++
		upstream.mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(upstream.server.Close)
	return upstream
}

func (u *upstreamCounter) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.calls
}

// routerFixture wires the BFF the way main.go does — the real issuer,
// the real stores, the real demo authorizer, the real proxy and token
// source, and the real SPA handler — with a fake provider, a fake
// document checker, and a fake upstream. The router itself is the code
// under test, and everything behind the routes is the production
// wiring.
type routerFixture struct {
	handler  http.Handler
	issuer   *token.Issuer
	upstream *upstreamCounter
}

func newRouterFixture(t *testing.T) *routerFixture {
	t.Helper()
	issuer, _ := newTestIssuer(t)
	sessions := session.NewMemoryStore(testSessionTTL)
	logins := auth.NewMemoryLoginStore(DefaultLoginTTL)
	authorizer, err := auth.NewDemoTreeAuthorizer("default", token.RoleOwner)
	if err != nil {
		t.Fatalf("auth.NewDemoTreeAuthorizer error = %v, want nil", err)
	}
	checker := &fakeMetadataChecker{metadata: treeMetadata()}

	// The production proxy path: the router's own session token source
	// feeding the real reverse proxy against the fake upstream.
	upstream := newUpstreamCounter(t)
	upstreamURL, err := url.Parse(upstream.server.URL)
	if err != nil {
		t.Fatalf("parse upstream URL error = %v, want nil", err)
	}
	tokens := NewSessionTokenSource(sessions, issuer, checker, authorizer, nil, "", "default", token.RoleOwner, nil)
	apiProxy := proxy.NewAPIProxy(upstreamURL, tokens)

	// The production SPA path: the real webassets handler over a
	// minimal Vite-like build.
	web := webassets.NewHandler(fstest.MapFS{
		"index.html":    {Data: []byte(routerIndexHTML)},
		"assets/app.js": {Data: []byte("console.log('router test')")},
	})

	cfg := config.Config{
		PublicURL:  "http://bff.example",
		SessionTTL: testSessionTTL,
		CollabURL:  "wss://collab.example/ws",
		DemoBucket: "default",
		DemoRole:   token.RoleOwner,
	}
	return &routerFixture{
		handler: New(cfg, Deps{
			Issuer:     issuer,
			Sessions:   sessions,
			Logins:     logins,
			Provider:   fakeProvider{},
			Checker:    checker,
			Authorizer: authorizer,
			APIProxy:   apiProxy,
			Web:        web,
		}),
		issuer:   issuer,
		upstream: upstream,
	}
}

// do runs one request against the fixture's router and returns the
// recorded response.
func (f *routerFixture) do(method, target string) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	f.handler.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
	return rec
}

// TestDefaultLoginTTL pins the spec's fixed login TTL: the ten minutes
// a user takes to pick an identity at Dex and come back. The
// configuration owns no such setting by design, so the constant is the
// single source both New and main.go wire from.
func TestDefaultLoginTTL(t *testing.T) {
	if DefaultLoginTTL != 10*time.Minute {
		t.Errorf("DefaultLoginTTL = %v, want 10m", DefaultLoginTTL)
	}
}

// TestHealthz pins the liveness probe: 200, JSON, and the fixed body.
func TestHealthz(t *testing.T) {
	handler := New(config.Config{}, Deps{})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))

	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want %q", got, "application/json")
	}
	if got := rec.Body.String(); got != `{"ok":true}` {
		t.Errorf("body = %q, want %q", got, `{"ok":true}`)
	}
}

// TestRouterServesJWKS pins the collaboration server's key source:
// the route exists, answers JSON, and publishes exactly the issuer's
// key under its key ID.
func TestRouterServesJWKS(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/.well-known/jwks.json")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	var jwks struct {
		Keys []struct {
			Kty string `json:"kty"`
			Crv string `json:"crv"`
			Alg string `json:"alg"`
			Use string `json:"use"`
			Kid string `json:"kid"`
			X   string `json:"x"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &jwks); err != nil {
		t.Fatalf("decode jwks error = %v, want nil; body = %q", err, rec.Body.String())
	}
	if len(jwks.Keys) != 1 {
		t.Fatalf("keys = %d, want 1", len(jwks.Keys))
	}
	key := jwks.Keys[0]
	if key.Kid != f.issuer.KeyID() {
		t.Errorf("kid = %q, want the issuer's %q", key.Kid, f.issuer.KeyID())
	}
	if key.Kty != "OKP" || key.Crv != "Ed25519" || key.Alg != "EdDSA" || key.Use != "sig" {
		t.Errorf("key = %+v, want an Ed25519 signing key", key)
	}
	if key.X == "" {
		t.Error("x = empty, want the base64url public point")
	}
}

// TestRouterServesBFFConfig pins the SPA's boot configuration: where
// the collaboration server listens and which bucket the demo grants.
func TestRouterServesBFFConfig(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/bff/config")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
	}
	var body struct {
		CollabURL  string `json:"collabUrl"`
		Bucket     string `json:"bucket"`
		PDFEnabled bool   `json:"pdfEnabled"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode config error = %v, want nil; body = %q", err, rec.Body.String())
	}
	if body.CollabURL != "wss://collab.example/ws" {
		t.Errorf("collabUrl = %q, want wss://collab.example/ws", body.CollabURL)
	}
	if body.Bucket != "default" {
		t.Errorf("bucket = %q, want default", body.Bucket)
	}
	if body.PDFEnabled {
		t.Error("pdfEnabled = true, want false by default")
	}

	enabled := httptest.NewRecorder()
	New(config.Config{PDFEnabled: true}, Deps{}).ServeHTTP(
		enabled, httptest.NewRequest(http.MethodGet, "/bff/config", nil),
	)
	if err := json.Unmarshal(enabled.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode enabled config error = %v, want nil; body = %q", err, enabled.Body.String())
	}
	if !body.PDFEnabled {
		t.Error("pdfEnabled = false, want true when BFF_PDF_ENABLED is enabled")
	}
}

// TestRouterSessionUnauthenticated pins the session question: a
// browser with no cookie is a normal answer — 200 and authenticated
// false — because the endpoint answers a question, it does not guard
// a resource.
func TestRouterSessionUnauthenticated(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/bff/session")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := rec.Body.String(); got != `{"authenticated":false}` {
		t.Errorf("body = %q, want %q", got, `{"authenticated":false}`)
	}
}

// TestRouterMountsTheAuthRoutes pins that the four login endpoints and
// the collaboration-token endpoint are mounted at their documented
// paths, each answering its handler's own contract.
func TestRouterMountsTheAuthRoutes(t *testing.T) {
	f := newRouterFixture(t)

	// The login redirect: a fresh transaction is stored, the browser
	// gets the login cookie, and is sent to the provider.
	rec := f.do(http.MethodGet, "/bff/login")
	if rec.Code != http.StatusSeeOther {
		t.Errorf("GET /bff/login: status = %d, want %d", rec.Code, http.StatusSeeOther)
	}
	if location := rec.Header().Get("Location"); !strings.HasPrefix(location, "https://dex.test/auth?state=") {
		t.Errorf("GET /bff/login: Location = %q, want the provider's authorization URL", location)
	}
	if cookie := rec.Header().Get("Set-Cookie"); !strings.Contains(cookie, "flowdoc_login=") {
		t.Errorf("GET /bff/login: Set-Cookie = %q, want the flowdoc_login cookie", cookie)
	}

	// A callback nothing backs: the transaction's 400.
	rec = f.do(http.MethodGet, "/bff/callback")
	if rec.Code != http.StatusBadRequest {
		t.Errorf("GET /bff/callback: status = %d, want %d", rec.Code, http.StatusBadRequest)
	}

	// The idempotent logout: 204 with the cookie cleared.
	rec = f.do(http.MethodPost, "/bff/logout")
	if rec.Code != http.StatusNoContent {
		t.Errorf("POST /bff/logout: status = %d, want %d", rec.Code, http.StatusNoContent)
	}

	// The collaboration token endpoint answers its own 401 for an
	// anonymous browser.
	rec = f.do(http.MethodGet, "/bff/collab-token?documentId="+testDocumentID)
	if rec.Code != http.StatusUnauthorized {
		t.Errorf("GET /bff/collab-token: status = %d, want %d", rec.Code, http.StatusUnauthorized)
	}
}

// TestRouterMountsAppRoutes pins the app store handlers to their public
// paths and proves missing app wiring refuses the request visibly.
func TestRouterMountsAppRoutes(t *testing.T) {
	sessions := handlerSessionStore{sess: session.Session{
		ID: "session-1",
		Identity: token.Identity{
			ID: "user-1", Name: "Ada Lovelace", Email: "ada@example.com",
		},
		ExpiresAt: time.Now().Add(time.Hour),
	}}
	store := &routerAppStore{}
	store.searchResult = []appdb.Person{{ID: "ada@example.com", Label: "Ada Lovelace", Detail: "Legal"}}
	store.commandsResult = []appdb.Command{{ID: "insert-date", Label: "Insert date", Template: "{{today}}"}}
	checker := &accessChecker{}
	handler := New(config.Config{}, Deps{
		Sessions: sessions,
		Checker:  checker,
		AppStore: store,
		APITokens: func(context.Context, *http.Request) (string, error) {
			return "api-token", nil
		},
	})
	do := func(method, target string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, target, nil)
		r.AddCookie(&http.Cookie{Name: defaultSessionCookieName, Value: "session-1"})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		return rec
	}

	t.Run("people", func(t *testing.T) {
		rec := do(http.MethodGet, "/bff/people")
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Content-Type"); got != "application/json" {
			t.Errorf("Content-Type = %q, want application/json", got)
		}
		wantBody := `{"people":[{"id":"ada@example.com","label":"Ada Lovelace","detail":"Legal"}]}`
		if got := rec.Body.String(); got != wantBody {
			t.Errorf("body = %q, want %q", got, wantBody)
		}
	})

	t.Run("commands", func(t *testing.T) {
		rec := do(http.MethodGet, "/bff/commands")
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
		}
		var body struct {
			Commands []commandResponse `json:"commands"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode commands error = %v, want nil; body = %q", err, rec.Body.String())
		}
		if len(body.Commands) != 1 || body.Commands[0].ID != "insert-date" {
			t.Errorf("commands = %+v, want the fake store's command", body.Commands)
		}
	})

	t.Run("bootstrap", func(t *testing.T) {
		rec := do(http.MethodPost, "/bff/documents/"+accessTestDocumentID+"/members/bootstrap")
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200; body = %q", rec.Code, rec.Body.String())
		}
		if store.bootstrapCalls != 1 || store.gotDocumentID != accessTestDocumentID {
			t.Errorf("bootstrap calls/document = %d/%q, want 1/%q", store.bootstrapCalls, store.gotDocumentID, accessTestDocumentID)
		}
		if checker.gotToken != "api-token" || checker.gotDoc != accessTestDocumentID {
			t.Errorf("checker token/document = %q/%q, want api-token/%q", checker.gotToken, checker.gotDoc, accessTestDocumentID)
		}
	})

	t.Run("nil app store", func(t *testing.T) {
		rec := httptest.NewRecorder()
		New(config.Config{}, Deps{Sessions: sessions}).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/bff/people", nil))
		if rec.Code != http.StatusServiceUnavailable {
			t.Errorf("status = %d, want 503; body = %q", rec.Code, rec.Body.String())
		}
	})
}

// TestRouterProxiesAPIUnauthenticated pins the anonymous proxy path
// end to end: no session cookie means 401 from the BFF, and the
// upstream — here a live server that would count any forwarded call —
// is never contacted.
func TestRouterProxiesAPIUnauthenticated(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/api/nope")

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusUnauthorized, rec.Body.String())
	}
	if body := rec.Body.String(); body != "session required\n" {
		t.Errorf("body = %q, want %q", body, "session required\n")
	}
	if calls := f.upstream.count(); calls != 0 {
		t.Errorf("upstream calls = %d, want 0: an anonymous request must never become an API request", calls)
	}
}

// TestRouterServesTheSPA pins the SPA through the router: a
// client-side route reaches the webassets handler and answers the app
// shell, which is what boots the client router in the browser.
func TestRouterServesTheSPA(t *testing.T) {
	f := newRouterFixture(t)

	rec := f.do(http.MethodGet, "/doc/123")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", rec.Code, http.StatusOK, rec.Body.String())
	}
	if got := rec.Body.String(); got != routerIndexHTML {
		t.Errorf("body = %q, want the index.html app shell", got)
	}

	// A build file is served as itself.
	rec = f.do(http.MethodGet, "/assets/app.js")
	if rec.Code != http.StatusOK {
		t.Fatalf("assets: status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := rec.Body.String(); got != "console.log('router test')" {
		t.Errorf("assets: body = %q, want the app.js content", got)
	}
}

// TestRouterReservedPrefixesNeverReachTheSPA pins the router's own
// path families through the mounted mux. A path under /api, /bff, or
// /.well-known that no route claims falls through to the SPA handler,
// which must answer 404 — never the app shell — so a routing gap is
// visible, not masked. The one exception is the mux's own canonical
// redirect: /api (no trailing slash) is redirected to the registered
// /api/ subtree before any handler sees it, and the browser it sends
// on is the proxy's to answer.
func TestRouterReservedPrefixesNeverReachTheSPA(t *testing.T) {
	f := newRouterFixture(t)

	t.Run("/api redirects to the subtree root", func(t *testing.T) {
		rec := f.do(http.MethodGet, "/api")

		if rec.Code != http.StatusTemporaryRedirect {
			t.Fatalf("status = %d, want %d", rec.Code, http.StatusTemporaryRedirect)
		}
		if location := rec.Header().Get("Location"); location != "/api/" {
			t.Errorf("Location = %q, want /api/", location)
		}
	})

	for _, target := range []string{
		"/bff", // only exact /bff/... routes exist
		"/bff/nope",
		"/.well-known/other",
	} {
		t.Run(target, func(t *testing.T) {
			rec := f.do(http.MethodGet, target)

			if rec.Code != http.StatusNotFound {
				t.Errorf("status = %d, want %d", rec.Code, http.StatusNotFound)
			}
			if got := rec.Body.String(); got == routerIndexHTML {
				t.Error("the router served the app shell under a reserved prefix, want 404")
			}
		})
	}
}

// TestRouterWithoutWiredDepsAnswers503 pins the constructor's promise:
// a Deps that leaves the proxy or the SPA nil gets a visible 503 on
// the routes they own, never a panic — an incompletely wired server
// refuses requests, it does not crash on them.
func TestRouterWithoutWiredDepsAnswers503(t *testing.T) {
	handler := New(config.Config{}, Deps{})

	for _, target := range []string{"/api/documents", "/", "/doc/123", "/.well-known/jwks.json"} {
		t.Run(target, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))

			if rec.Code != http.StatusServiceUnavailable {
				t.Errorf("status = %d, want %d; body = %q", rec.Code, http.StatusServiceUnavailable, rec.Body.String())
			}
		})
	}
}
