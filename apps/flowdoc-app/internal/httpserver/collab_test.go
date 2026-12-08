package httpserver

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// testSessionTTL is the design's session TTL (8 hours): the fixture's
// sessions live as long as the real ones.
const testSessionTTL = 8 * time.Hour

// testCollabTTL is the design's collaboration-token TTL (5 minutes).
const testCollabTTL = 5 * time.Minute

// testDocumentID is a version-4 UUID the FlowDoc API accepts.
const testDocumentID = "123e4567-e89b-42d3-a456-426614174000"

// documentQuery is the query the SPA sends for the test document.
func documentQuery() string {
	return "documentId=" + url.QueryEscape(testDocumentID)
}

// newTestIssuer returns an issuer with a fresh key plus the matching
// public key, so the tests verify signed tokens exactly like the
// collaboration server does.
func newTestIssuer(t *testing.T) (*token.Issuer, ed25519.PublicKey) {
	t.Helper()
	publicKey, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey error = %v, want nil", err)
	}
	issuer, err := token.NewIssuer(privateKey, "https://flowdoc.test", "flowdoc", testCollabTTL)
	if err != nil {
		t.Fatalf("token.NewIssuer error = %v, want nil", err)
	}
	return issuer, publicKey
}

// fakeChecker records what the endpoint minted and answers a canned
// verdict, so the tests run without a network.
type fakeChecker struct {
	err error
	// What the endpoint sent, filled in by Check.
	calls    int
	gotToken string
	gotDoc   string
}

func (f *fakeChecker) Check(_ context.Context, token, documentID string) error {
	f.calls++
	f.gotToken = token
	f.gotDoc = documentID
	return f.err
}

// Compile-time proof that the fake satisfies the interface the endpoint
// depends on.
var _ flowdoc.DocumentChecker = (*fakeChecker)(nil)

// refusingAuthorizer grants no scope at all, so a test can pin the 403.
type refusingAuthorizer struct{}

func (refusingAuthorizer) ScopeFor(context.Context, token.Identity, string) (token.Scope, error) {
	return token.Scope{}, errors.New("authorizer: no scope for this document")
}

// Compile-time proof that the fake satisfies the interface the endpoint
// depends on.
var _ auth.Authorizer = refusingAuthorizer{}

// collabFixture wires the endpoint the way Task 8 will: the real session
// store, the real issuer, and the real demo authorizer. Only the
// document checker is a fake, so the tests need no API.
type collabFixture struct {
	sessions   *session.MemoryStore
	issuer     *token.Issuer
	publicKey  ed25519.PublicKey
	authorizer auth.Authorizer
	checker    *fakeChecker
	handler    http.Handler
	session    session.Session
}

func newCollabFixture(t *testing.T, checker *fakeChecker) *collabFixture {
	t.Helper()
	issuer, publicKey := newTestIssuer(t)
	authorizer, err := auth.NewDemoAuthorizer("default", token.RoleOwner)
	if err != nil {
		t.Fatalf("auth.NewDemoAuthorizer error = %v, want nil", err)
	}
	sessions := session.NewMemoryStore(testSessionTTL)
	created, err := sessions.Create(session.Session{
		Identity: token.Identity{
			ID:    "u1",
			Name:  "Ada",
			Email: "ada@example.com",
			Color: "#2563eb",
		},
	})
	if err != nil {
		t.Fatalf("sessions.Create error = %v, want nil", err)
	}
	return &collabFixture{
		sessions:   sessions,
		issuer:     issuer,
		publicKey:  publicKey,
		authorizer: authorizer,
		checker:    checker,
		handler:    NewCollabTokenHandler(sessions, issuer, checker, authorizer, "", nil),
		session:    created,
	}
}

// sessionCookie returns the fixture session's flowdoc_sid cookie.
func (f *collabFixture) sessionCookie() *http.Cookie {
	return &http.Cookie{Name: "flowdoc_sid", Value: f.session.ID}
}

// do runs one request against the fixture's handler and returns the
// recorded response.
func (f *collabFixture) do(r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, r)
	return w
}

// collabRequest builds the endpoint's request: a method, the raw query,
// and an optional session cookie.
func collabRequest(method, query string, cookie *http.Cookie) *http.Request {
	target := "/bff/collab-token"
	if query != "" {
		target += "?" + query
	}
	r := httptest.NewRequest(method, target, nil)
	if cookie != nil {
		r.AddCookie(cookie)
	}
	return r
}

// assertNoToken fails when the response body carries a token: every
// refusal must hand out nothing. A signed FlowDoc token starts with
// "eyJ" (the base64url of a JSON header), and the success body is the
// only place the "token" key may ever appear.
func assertNoToken(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	if body := w.Body.String(); strings.Contains(body, `"token"`) || strings.Contains(body, "eyJ") {
		t.Errorf("response body %q carries a token, want none", body)
	}
}

func TestCollabTokenMintsDocumentScopedToken(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	before := time.Now()
	w := f.do(collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))
	after := time.Now()

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", w.Code, http.StatusOK, w.Body.String())
	}
	if got := w.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	if got := w.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store: the response is a credential", got)
	}

	var response struct {
		Token     string `json:"token"`
		ExpiresAt string `json:"expiresAt"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response error = %v, want nil; body = %q", err, w.Body.String())
	}
	if response.Token == "" {
		t.Fatal("the response carries no token")
	}

	// The API was asked about exactly the token the browser received:
	// what was checked is what was handed out.
	if f.checker.calls != 1 {
		t.Errorf("checker called %d times, want 1", f.checker.calls)
	}
	if f.checker.gotToken != response.Token {
		t.Error("the checker saw a different token than the response carries")
	}
	if f.checker.gotDoc != testDocumentID {
		t.Errorf("the checker saw document %q, want %q", f.checker.gotDoc, testDocumentID)
	}

	// Verify like the collaboration server does: EdDSA only, pinned
	// issuer and audience, required registered claims.
	claims := &token.Claims{}
	parsed, err := jwt.ParseWithClaims(
		response.Token,
		claims,
		func(*jwt.Token) (any, error) { return f.publicKey, nil },
		jwt.WithValidMethods([]string{"EdDSA"}),
		jwt.WithIssuer("https://flowdoc.test"),
		jwt.WithAudience("flowdoc"),
		jwt.WithExpirationRequired(),
		jwt.WithNotBeforeRequired(),
		jwt.WithIssuedAt(),
	)
	if err != nil {
		t.Fatalf("ParseWithClaims error = %v, want nil", err)
	}
	if !parsed.Valid {
		t.Fatal("the response token does not verify against the issuer's public key")
	}

	// Identity and scope claims, exactly as the collaboration server
	// reads them.
	if claims.Subject != "u1" {
		t.Errorf("sub = %q, want u1", claims.Subject)
	}
	if claims.Name != "Ada" {
		t.Errorf("name = %q, want Ada", claims.Name)
	}
	if claims.Color != "#2563eb" {
		t.Errorf("color = %q, want the session's color", claims.Color)
	}
	if claims.Bucket != "default" {
		t.Errorf("bucket = %q, want default", claims.Bucket)
	}
	if claims.Prefix != "" {
		t.Errorf("prefix = %q, want the whole bucket", claims.Prefix)
	}
	if claims.Role != token.RoleOwner {
		t.Errorf("role = %q, want owner", claims.Role)
	}
	if claims.Doc != testDocumentID {
		t.Errorf("doc = %q, want the requested document", claims.Doc)
	}

	// exp: one token TTL after signing. The response's expiresAt is the
	// same moment; both truncate to whole seconds, so they may differ by
	// at most one.
	if claims.ExpiresAt == nil {
		t.Fatal("exp claim is missing")
	}
	if exp := claims.ExpiresAt.Time; exp.Before(before.Add(testCollabTTL-time.Second)) || exp.After(after.Add(testCollabTTL)) {
		t.Errorf("exp = %v, want about signing time + %v", exp, testCollabTTL)
	}
	expiresAt, err := time.Parse(time.RFC3339, response.ExpiresAt)
	if err != nil {
		t.Fatalf("expiresAt %q does not parse as RFC3339: %v", response.ExpiresAt, err)
	}
	if d := expiresAt.Sub(claims.ExpiresAt.Time); d < -time.Second || d > time.Second {
		t.Errorf("expiresAt = %v, want the token's exp %v", expiresAt, claims.ExpiresAt.Time)
	}
}

func TestCollabTokenRequiresGet(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		t.Run(method, func(t *testing.T) {
			w := f.do(collabRequest(method, documentQuery(), f.sessionCookie()))

			if w.Code != http.StatusMethodNotAllowed {
				t.Errorf("status = %d, want %d", w.Code, http.StatusMethodNotAllowed)
			}
			if allow := w.Header().Get("Allow"); allow != http.MethodGet {
				t.Errorf("Allow = %q, want GET", allow)
			}
			if f.checker.calls != 0 {
				t.Errorf("checker called %d times, want 0", f.checker.calls)
			}
			assertNoToken(t, w)
		})
	}
}

func TestCollabTokenRequiresADocumentID(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	for name, query := range map[string]string{
		"missing parameter":      "",
		"empty parameter":        "documentId=",
		"a slug, not a UUID":     "documentId=doc-1",
		"wrong version nibble":   "documentId=123e4567-e89b-62d3-a456-426614174000",
		"wrong variant nibble":   "documentId=123e4567-e89b-42d3-c456-426614174000",
		"parameter with padding": "documentId=" + url.QueryEscape(" "+testDocumentID+" "),
	} {
		t.Run(name, func(t *testing.T) {
			// With a live session and without one: a request that names
			// no document the API would accept is refused before
			// anything is looked up, so the answer is 400 either way.
			for _, cookie := range []*http.Cookie{f.sessionCookie(), nil} {
				w := f.do(collabRequest(http.MethodGet, query, cookie))
				if w.Code != http.StatusBadRequest {
					t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
				}
				assertNoToken(t, w)
			}
		})
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0", f.checker.calls)
	}
}

func TestCollabTokenRequiresALiveSession(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	for name, cookie := range map[string]*http.Cookie{
		"no cookie":          nil,
		"unknown session":    {Name: "flowdoc_sid", Value: "no-such-session"},
		"empty cookie value": {Name: "flowdoc_sid", Value: ""},
		"wrong cookie name":  {Name: "flowdoc_login", Value: f.session.ID},
	} {
		t.Run(name, func(t *testing.T) {
			w := f.do(collabRequest(http.MethodGet, documentQuery(), cookie))

			if w.Code != http.StatusUnauthorized {
				t.Errorf("status = %d, want %d", w.Code, http.StatusUnauthorized)
			}
			if f.checker.calls != 0 {
				t.Errorf("checker called %d times, want 0", f.checker.calls)
			}
			assertNoToken(t, w)
		})
	}
}

func TestCollabTokenTreatsExpiredSessionAsUnauthenticated(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	// The store still hands out the session (its clock is real), but the
	// endpoint's own clock is past ExpiresAt — a store with a different
	// janitor policy still answers unauthenticated here.
	handler := NewCollabTokenHandler(f.sessions, f.issuer, f.checker, f.authorizer, "",
		func() time.Time { return time.Now().Add(testSessionTTL + time.Minute) })
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))

	if w.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want %d", w.Code, http.StatusUnauthorized)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0", f.checker.calls)
	}
	assertNoToken(t, w)
}

func TestCollabTokenMapsTheAPIVerdict(t *testing.T) {
	for name, tc := range map[string]struct {
		err  error
		want int
	}{
		"a document the API does not know":    {flowdoc.ErrNotFound, http.StatusNotFound},
		"a document the token may not read":   {flowdoc.ErrForbidden, http.StatusForbidden},
		"an API that answered nothing usable": {errors.New("connection reset by peer"), http.StatusBadGateway},
	} {
		t.Run(name, func(t *testing.T) {
			f := newCollabFixture(t, &fakeChecker{err: tc.err})
			w := f.do(collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))

			if w.Code != tc.want {
				t.Fatalf("status = %d, want %d", w.Code, tc.want)
			}
			// The API was asked — with the token that would have been
			// handed out — and its refusal means the browser gets no
			// token at all.
			if f.checker.calls != 1 {
				t.Errorf("checker called %d times, want 1", f.checker.calls)
			}
			assertNoToken(t, w)
		})
	}
}

func TestCollabTokenAnswersAnAuthorizerRefusalWithForbidden(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	handler := NewCollabTokenHandler(f.sessions, f.issuer, f.checker, refusingAuthorizer{}, "", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))

	if w.Code != http.StatusForbidden {
		t.Errorf("status = %d, want %d", w.Code, http.StatusForbidden)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0: no scope, no token, no check", f.checker.calls)
	}
	assertNoToken(t, w)
}

func TestCollabTokenAnswersASigningFailureWithServerError(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	// A session whose identity cannot be signed. The OIDC callback
	// refuses to create one without a subject, but the store accepts
	// anything — and the endpoint must fail closed instead of handing
	// out a broken token.
	broken, err := f.sessions.Create(session.Session{Identity: token.Identity{ID: "", Name: "Ada"}})
	if err != nil {
		t.Fatalf("sessions.Create error = %v, want nil", err)
	}

	r := collabRequest(http.MethodGet, documentQuery(), &http.Cookie{Name: "flowdoc_sid", Value: broken.ID})
	w := f.do(r)

	if w.Code != http.StatusInternalServerError {
		t.Errorf("status = %d, want %d", w.Code, http.StatusInternalServerError)
	}
	if f.checker.calls != 0 {
		t.Errorf("checker called %d times, want 0: an unsigned token is never offered to the API", f.checker.calls)
	}
	assertNoToken(t, w)
}

func TestCollabTokenIgnoresUnknownQueryParameters(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	// The first documentId wins (net/http's Query().Get), so the token
	// is scoped to the requested document, not the trailing decoy.
	query := documentQuery() + "&foo=bar&refresh=1&documentId=" + url.QueryEscape("doc-1")
	w := f.do(collabRequest(http.MethodGet, query, f.sessionCookie()))

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d; body = %q", w.Code, http.StatusOK, w.Body.String())
	}
	var response struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
		t.Fatalf("decode response error = %v, want nil", err)
	}
	if response.Token == "" {
		t.Error("the response carries no token")
	}
	if f.checker.gotDoc != testDocumentID {
		t.Errorf("the checker saw document %q, want %q", f.checker.gotDoc, testDocumentID)
	}
}

func TestCollabTokenHonorsTheConfiguredCookieName(t *testing.T) {
	f := newCollabFixture(t, &fakeChecker{})

	// A configured name: the default cookie no longer opens the
	// endpoint.
	handler := NewCollabTokenHandler(f.sessions, f.issuer, f.checker, f.authorizer, "custom_sid", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))
	if w.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want %d for the default cookie under a custom name", w.Code, http.StatusUnauthorized)
	}

	w = httptest.NewRecorder()
	handler.ServeHTTP(w, collabRequest(http.MethodGet, documentQuery(), &http.Cookie{Name: "custom_sid", Value: f.session.ID}))
	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want %d for the configured cookie", w.Code, http.StatusOK)
	}

	// An empty name falls back to the documented default, so a wiring
	// slip cannot silently disable session lookup.
	w = httptest.NewRecorder()
	f.handler.ServeHTTP(w, collabRequest(http.MethodGet, documentQuery(), f.sessionCookie()))
	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want %d for the default cookie name", w.Code, http.StatusOK)
	}
}
