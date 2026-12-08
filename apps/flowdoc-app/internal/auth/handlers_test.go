package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// testSessionTTL is the design's session TTL (8 hours); the tests assert
// the handlers carry it into the session cookie as Max-Age. The login TTL
// (10 minutes) is already pinned as testLoginTTL in login_test.go.
const testSessionTTL = 8 * time.Hour

// fakeProvider records what the handlers pass to Provider and returns
// canned answers, so the handler tests run without a network or a key.
type fakeProvider struct {
	authCodeURL string
	tokens      *TokenSet
	identity    *Identity
	exchangeErr error
	verifyErr   error

	// What the handlers sent.
	authCodeState    string
	authCodeNonce    string
	authCodeVerifier string
	exchangeCode     string
	exchangeVerifier string
	verifiedToken    string
	verifiedNonce    string
	exchangeCalls    int
	verifyCalls      int
}

func (f *fakeProvider) AuthCodeURL(state, nonce, codeVerifier string) string {
	f.authCodeState, f.authCodeNonce, f.authCodeVerifier = state, nonce, codeVerifier
	return f.authCodeURL
}

func (f *fakeProvider) Exchange(_ context.Context, code, codeVerifier string) (*TokenSet, error) {
	f.exchangeCalls++
	f.exchangeCode, f.exchangeVerifier = code, codeVerifier
	if f.exchangeErr != nil {
		return nil, f.exchangeErr
	}
	return f.tokens, nil
}

func (f *fakeProvider) VerifyIDToken(_ context.Context, rawIDToken, expectedNonce string) (*Identity, error) {
	f.verifyCalls++
	f.verifiedToken, f.verifiedNonce = rawIDToken, expectedNonce
	if f.verifyErr != nil {
		return nil, f.verifyErr
	}
	return f.identity, nil
}

// Compile-time proof that the fake satisfies the interface the handlers take.
var _ Provider = (*fakeProvider)(nil)

// handlerFixture wires Handlers against the real in-memory stores and a
// fake provider, with the design's TTLs and secure cookies on.
type handlerFixture struct {
	provider *fakeProvider
	h        Handlers
	sessions *session.MemoryStore
	logins   *MemoryLoginStore
}

func newHandlerFixture(provider *fakeProvider, secureCookies bool) handlerFixture {
	sessions := session.NewMemoryStore(testSessionTTL)
	logins := NewMemoryLoginStore(testLoginTTL)
	return handlerFixture{
		provider: provider,
		sessions: sessions,
		logins:   logins,
		h: Handlers{
			Provider:      provider,
			Sessions:      sessions,
			Logins:        logins,
			CookieName:    "flowdoc_sid",
			SecureCookies: secureCookies,
			SessionTTL:    testSessionTTL,
			LoginTTL:      testLoginTTL,
		},
	}
}

// newLoginTransaction fails the test instead of returning the error; the
// only failure is crypto/rand, which no test can work around.
func newLoginTransaction(t *testing.T, returnTo string) *LoginTransaction {
	t.Helper()
	tx, err := NewLoginTransaction(returnTo)
	if err != nil {
		t.Fatalf("NewLoginTransaction(%q) error = %v, want nil", returnTo, err)
	}
	return tx
}

// responseCookie returns the cookie the response set under name, or nil
// when it set none.
func responseCookie(t *testing.T, w *httptest.ResponseRecorder, name string) *http.Cookie {
	t.Helper()
	for _, cookie := range w.Result().Cookies() {
		if cookie.Name == name {
			return cookie
		}
	}
	return nil
}

// storedLogin peeks the login store for the transaction under state. The
// tests live in this package, so they can look without consuming.
func storedLogin(t *testing.T, logins *MemoryLoginStore, state string) LoginTransaction {
	t.Helper()
	logins.mu.Lock()
	defer logins.mu.Unlock()
	tx, ok := logins.transactions[state]
	if !ok {
		t.Fatal("no login transaction stored under the state the handler sent")
	}
	return tx
}

// doCallback runs the callback request for tx with the matching login
// cookie and returns the recorded response.
func doCallback(h Handlers, tx *LoginTransaction, code string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, "/bff/callback?code="+url.QueryEscape(code)+"&state="+url.QueryEscape(tx.State), nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_login", Value: tx.State})
	w := httptest.NewRecorder()
	h.Callback(w, r)
	return w
}

// unauthenticatedBody is the answer every not-logged-in browser must get
// from /bff/session.
const unauthenticatedBody = `{"authenticated":false}`

func TestLoginRedirectsAndSetsLoginCookie(t *testing.T) {
	provider := &fakeProvider{authCodeURL: "https://dex.test/auth"}
	f := newHandlerFixture(provider, true)

	r := httptest.NewRequest(http.MethodGet, "/bff/login", nil)
	w := httptest.NewRecorder()
	f.h.Login(w, r)

	if w.Code != http.StatusSeeOther {
		t.Fatalf("Login status = %d, want %d See Other", w.Code, http.StatusSeeOther)
	}
	if location := w.Header().Get("Location"); location != "https://dex.test/auth" {
		t.Errorf("Location = %q, want the provider's authorization URL", location)
	}

	cookie := responseCookie(t, w, "flowdoc_login")
	if cookie == nil {
		t.Fatal("Login set no flowdoc_login cookie")
	}
	if !cookie.HttpOnly {
		t.Error("flowdoc_login cookie is not HttpOnly")
	}
	if cookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("flowdoc_login SameSite = %v, want Lax", cookie.SameSite)
	}
	if cookie.Path != "/" {
		t.Errorf("flowdoc_login Path = %q, want \"/\"", cookie.Path)
	}
	if !cookie.Secure {
		t.Error("flowdoc_login cookie is not Secure although SecureCookies is on")
	}
	if want := int(testLoginTTL / time.Second); cookie.MaxAge != want {
		t.Errorf("flowdoc_login MaxAge = %d, want %d, the login TTL in seconds", cookie.MaxAge, want)
	}

	// The cookie, the stored transaction, and the authorization URL all
	// carry one login's state, nonce, and verifier.
	tx := storedLogin(t, f.logins, provider.authCodeState)
	if cookie.Value != tx.State {
		t.Error("flowdoc_login cookie does not hold the transaction's state")
	}
	if provider.authCodeNonce != tx.Nonce {
		t.Error("AuthCodeURL did not receive the transaction's nonce")
	}
	if provider.authCodeVerifier != tx.Verifier {
		t.Error("AuthCodeURL did not receive the transaction's PKCE verifier")
	}

	// Secure follows the configuration, because the dev stack serves the
	// BFF over plain HTTP.
	insecure := newHandlerFixture(&fakeProvider{authCodeURL: "https://dex.test/auth"}, false)
	w = httptest.NewRecorder()
	insecure.h.Login(w, httptest.NewRequest(http.MethodGet, "/bff/login", nil))
	if cookie := responseCookie(t, w, "flowdoc_login"); cookie == nil || cookie.Secure {
		t.Error("flowdoc_login cookie is Secure although SecureCookies is off")
	}
}

func TestLoginHonorsReturnTo(t *testing.T) {
	provider := &fakeProvider{authCodeURL: "https://dex.test/auth"}
	f := newHandlerFixture(provider, true)

	r := httptest.NewRequest(http.MethodGet, "/bff/login?returnTo="+url.QueryEscape("/doc/1234?draft=1"), nil)
	w := httptest.NewRecorder()
	f.h.Login(w, r)

	if w.Code != http.StatusSeeOther {
		t.Fatalf("Login status = %d, want %d", w.Code, http.StatusSeeOther)
	}
	tx := storedLogin(t, f.logins, provider.authCodeState)
	if tx.ReturnTo != "/doc/1234?draft=1" {
		t.Errorf("ReturnTo = %q, want the query parameter carried through", tx.ReturnTo)
	}
}

func TestLoginRejectsInvalidReturnTo(t *testing.T) {
	provider := &fakeProvider{authCodeURL: "https://dex.test/auth"}
	f := newHandlerFixture(provider, true)

	r := httptest.NewRequest(http.MethodGet, "/bff/login?returnTo="+url.QueryEscape("https://evil.example"), nil)
	w := httptest.NewRecorder()
	f.h.Login(w, r)

	if w.Code != http.StatusBadRequest {
		t.Fatalf("Login status = %d, want %d for an invalid returnTo", w.Code, http.StatusBadRequest)
	}
	if got := len(f.logins.transactions); got != 0 {
		t.Errorf("Login stored %d transactions for an invalid returnTo, want 0", got)
	}
	if got := len(w.Result().Cookies()); got != 0 {
		t.Errorf("Login set %d cookies for an invalid returnTo, want 0", got)
	}
	if provider.authCodeState != "" {
		t.Error("Login built an authorization URL despite the invalid returnTo")
	}
}

func TestCallbackRejectsWrongState(t *testing.T) {
	provider := &fakeProvider{
		tokens:   &TokenSet{IDToken: "id-token"},
		identity: &Identity{Subject: "u1"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "/doc/1")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	loginCookieFor := func(state string) *http.Cookie {
		return &http.Cookie{Name: "flowdoc_login", Value: state}
	}
	callback := func(query string, cookie *http.Cookie) *http.Request {
		r := httptest.NewRequest(http.MethodGet, query, nil)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		return r
	}

	cases := []struct {
		name string
		r    *http.Request
	}{
		{"no cookie", callback("/bff/callback?code=c&state="+url.QueryEscape(tx.State), nil)},
		{"no state parameter", callback("/bff/callback?code=c", loginCookieFor(tx.State))},
		{"cookie does not match the state", callback("/bff/callback?code=c&state=someone-elses-state", loginCookieFor(tx.State))},
		{"forged cookie and state", callback("/bff/callback?code=c&state=forged", loginCookieFor("forged"))},
		{"no code", callback("/bff/callback?state="+url.QueryEscape(tx.State), loginCookieFor(tx.State))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			f.h.Callback(w, tc.r)

			if w.Code != http.StatusBadRequest {
				t.Errorf("status = %d, want %d", w.Code, http.StatusBadRequest)
			}
			if provider.exchangeCalls != 0 {
				t.Errorf("provider Exchange called %d times, want 0", provider.exchangeCalls)
			}
			if responseCookie(t, w, "flowdoc_sid") != nil {
				t.Error("Callback set a session cookie without a valid login")
			}
		})
	}

	// None of the rejected requests consumed the live transaction: the
	// real login can still complete.
	stored, err := f.logins.Consume(tx.State)
	if err != nil {
		t.Fatalf("Consume after rejected callbacks error = %v, want nil", err)
	}
	if stored.ReturnTo != "/doc/1" {
		t.Errorf("Consume returned returnTo %q, want \"/doc/1\"", stored.ReturnTo)
	}
}

func TestCallbackConsumesStateOnce(t *testing.T) {
	provider := &fakeProvider{
		tokens:   &TokenSet{IDToken: "id-token", AccessToken: "dex-access"},
		identity: &Identity{Subject: "u1"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "/")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	// The first callback — the one Dex redirects after authentication —
	// succeeds.
	w := doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusSeeOther {
		t.Fatalf("first callback status = %d, want %d", w.Code, http.StatusSeeOther)
	}

	// Replaying the same URL must fail: the state is single-use, so a
	// replayed or forged callback cannot mint a second session.
	w = doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusBadRequest {
		t.Errorf("replayed callback status = %d, want %d", w.Code, http.StatusBadRequest)
	}
	if provider.exchangeCalls != 1 {
		t.Errorf("provider Exchange called %d times, want 1: the replay never reached the provider", provider.exchangeCalls)
	}
	if responseCookie(t, w, "flowdoc_sid") != nil {
		t.Error("the replayed callback set a session cookie")
	}
}

func TestCallbackCreatesSession(t *testing.T) {
	expiry := time.Date(2026, 12, 8, 13, 0, 0, 0, time.UTC)
	provider := &fakeProvider{
		tokens: &TokenSet{
			IDToken:      "id-token",
			AccessToken:  "dex-access",
			RefreshToken: "dex-refresh",
			Expiry:       expiry,
		},
		identity: &Identity{Subject: "u1", Name: "  Ada Lovelace  ", Email: "ada@example.com"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "/doc/1234")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	w := doCallback(f.h, tx, "fake-code")

	if w.Code != http.StatusSeeOther {
		t.Fatalf("callback status = %d, want %d", w.Code, http.StatusSeeOther)
	}
	if location := w.Header().Get("Location"); location != "/doc/1234" {
		t.Errorf("Location = %q, want the transaction's returnTo \"/doc/1234\"", location)
	}

	// The code and verifier travel to Exchange together, and the ID token
	// and nonce to VerifyIDToken: PKCE and the nonce check are wired
	// through the handler.
	if provider.exchangeCode != "fake-code" {
		t.Errorf("Exchange received code %q, want the query code", provider.exchangeCode)
	}
	if provider.exchangeVerifier != tx.Verifier {
		t.Error("Exchange did not receive the transaction's PKCE verifier")
	}
	if provider.verifiedToken != "id-token" {
		t.Errorf("VerifyIDToken received %q, want the ID token from the exchange", provider.verifiedToken)
	}
	if provider.verifiedNonce != tx.Nonce {
		t.Error("VerifyIDToken did not receive the transaction's nonce")
	}

	sidCookie := responseCookie(t, w, "flowdoc_sid")
	if sidCookie == nil {
		t.Fatal("Callback set no flowdoc_sid cookie")
	}
	if !sidCookie.HttpOnly {
		t.Error("flowdoc_sid cookie is not HttpOnly")
	}
	if sidCookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("flowdoc_sid SameSite = %v, want Lax", sidCookie.SameSite)
	}
	if sidCookie.Path != "/" {
		t.Errorf("flowdoc_sid Path = %q, want \"/\"", sidCookie.Path)
	}
	if !sidCookie.Secure {
		t.Error("flowdoc_sid cookie is not Secure although SecureCookies is on")
	}
	if want := int(testSessionTTL / time.Second); sidCookie.MaxAge != want {
		t.Errorf("flowdoc_sid MaxAge = %d, want %d, the session TTL in seconds", sidCookie.MaxAge, want)
	}

	// The login cookie is cleared: the browser carries exactly one
	// auth-purpose cookie after login, the session cookie.
	if loginCookie := responseCookie(t, w, "flowdoc_login"); loginCookie == nil || loginCookie.MaxAge != -1 {
		t.Error("Callback did not clear the flowdoc_login cookie")
	}

	sess, err := f.sessions.Get(sidCookie.Value)
	if err != nil {
		t.Fatalf("Sessions.Get after the callback error = %v, want nil", err)
	}
	wantIdentity := token.Identity{
		ID:    "u1",
		Name:  "Ada Lovelace",
		Email: "ada@example.com",
		Color: ColorFor("u1"),
	}
	if sess.Identity != wantIdentity {
		t.Errorf("session identity = %+v, want %+v", sess.Identity, wantIdentity)
	}
	if sess.DexAccessToken != "dex-access" {
		t.Error("the session does not hold the Dex access token from the exchange")
	}
	if sess.DexRefreshToken != "dex-refresh" {
		t.Error("the session does not hold the Dex refresh token from the exchange")
	}
	if !sess.DexExpiry.Equal(expiry) {
		t.Errorf("DexExpiry = %v, want the token set's expiry %v", sess.DexExpiry, expiry)
	}

	// The login transaction is gone: the callback consumed it.
	if got := len(f.logins.transactions); got != 0 {
		t.Errorf("login store holds %d transactions after the callback, want 0", got)
	}
}

func TestCallbackDefaultsToHome(t *testing.T) {
	provider := &fakeProvider{
		tokens:   &TokenSet{IDToken: "id-token"},
		identity: &Identity{Subject: "u1"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	w := doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusSeeOther {
		t.Fatalf("callback status = %d, want %d", w.Code, http.StatusSeeOther)
	}
	if location := w.Header().Get("Location"); location != "/" {
		t.Errorf("Location = %q, want \"/\" for an empty returnTo", location)
	}
}

func TestCallbackReportsProviderFailures(t *testing.T) {
	// Exchange fails: the identity provider could not turn the code into
	// tokens. The state was already consumed, so this login cannot be
	// retried with the same URL.
	provider := &fakeProvider{
		exchangeErr: errors.New("token endpoint down"),
		tokens:      &TokenSet{IDToken: "id-token"},
		identity:    &Identity{Subject: "u1"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "/")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	w := doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusBadGateway {
		t.Errorf("callback status after a failed exchange = %d, want %d", w.Code, http.StatusBadGateway)
	}
	if responseCookie(t, w, "flowdoc_sid") != nil {
		t.Error("Callback set a session cookie although the exchange failed")
	}

	// Verify fails: the ID token does not check out (wrong nonce or
	// audience, bad signature), so nothing in it is trusted.
	provider = &fakeProvider{
		tokens:    &TokenSet{IDToken: "id-token"},
		verifyErr: errors.New("nonce mismatch"),
		identity:  &Identity{Subject: "u1"},
	}
	f = newHandlerFixture(provider, true)
	tx = newLoginTransaction(t, "/")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	w = doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusUnauthorized {
		t.Errorf("callback status after a failed verification = %d, want %d", w.Code, http.StatusUnauthorized)
	}
	if responseCookie(t, w, "flowdoc_sid") != nil {
		t.Error("Callback set a session cookie although verification failed")
	}
}

func TestCallbackRejectsSubjectlessIdentity(t *testing.T) {
	// The provider contract requires a verified identity with a subject,
	// but the handler still refuses to mint a session without one: the
	// subject becomes the session's token.Identity.ID, and no downstream
	// FlowDoc token can be signed for an empty ID, so such a session
	// would be authenticated yet unusable.
	for name, identity := range map[string]*Identity{
		"empty subject":                  {Subject: ""},
		"blank subject":                  {Subject: "   "},
		"JavaScript-whitespace-only sub": {Subject: "\uFEFF"},
		"absent identity":                nil,
	} {
		t.Run(name, func(t *testing.T) {
			provider := &fakeProvider{
				tokens:   &TokenSet{IDToken: "id-token"},
				identity: identity,
			}
			f := newHandlerFixture(provider, true)
			tx := newLoginTransaction(t, "/")
			if err := f.logins.Create(tx); err != nil {
				t.Fatalf("Create error = %v, want nil", err)
			}

			w := doCallback(f.h, tx, "code-1")
			if w.Code != http.StatusUnauthorized {
				t.Errorf("status = %d, want %d like any other verification failure", w.Code, http.StatusUnauthorized)
			}
			if responseCookie(t, w, "flowdoc_sid") != nil {
				t.Error("Callback set a session cookie for a subjectless identity")
			}
		})
	}
}

func TestCallbackAcceptsNextLineSubjectAndSessionCanSign(t *testing.T) {
	provider := &fakeProvider{
		tokens:   &TokenSet{IDToken: "id-token"},
		identity: &Identity{Subject: "\u0085"},
	}
	f := newHandlerFixture(provider, true)
	tx := newLoginTransaction(t, "/")
	if err := f.logins.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	w := doCallback(f.h, tx, "code-1")
	if w.Code != http.StatusSeeOther {
		t.Fatalf("callback status = %d, want %d", w.Code, http.StatusSeeOther)
	}
	sidCookie := responseCookie(t, w, "flowdoc_sid")
	if sidCookie == nil {
		t.Fatal("Callback set no flowdoc_sid cookie")
	}
	sess, err := f.sessions.Get(sidCookie.Value)
	if err != nil {
		t.Fatalf("Sessions.Get after callback error = %v, want nil", err)
	}
	if sess.Identity.ID != "\u0085" {
		t.Errorf("session subject = %q, want U+0085", sess.Identity.ID)
	}

	_, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey error = %v, want nil", err)
	}
	issuer, err := token.NewIssuer(privateKey, "https://flowdoc.test", "flowdoc", 5*time.Minute)
	if err != nil {
		t.Fatalf("token.NewIssuer error = %v, want nil", err)
	}
	if _, _, err := issuer.Sign(sess.Identity, token.Scope{Bucket: "default", Role: "owner"}); err != nil {
		t.Errorf("session identity cannot sign a FlowDoc token: %v", err)
	}
}

func TestSessionReturnsUser(t *testing.T) {
	f := newHandlerFixture(&fakeProvider{}, true)

	// Nobody is logged in: no cookie at all, or a cookie for an unknown
	// session. Both answer the same body, so the SPA never learns whether
	// a session existed.
	for name, cookie := range map[string]*http.Cookie{
		"no cookie":        nil,
		"unknown session":  {Name: "flowdoc_sid", Value: "no-such-session"},
		"malformed cookie": {Name: "flowdoc_sid", Value: ""},
	} {
		t.Run(name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/bff/session", nil)
			if cookie != nil {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			f.h.Session(w, r)

			if w.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", w.Code, http.StatusOK)
			}
			if got := w.Header().Get("Content-Type"); got != "application/json" {
				t.Errorf("Content-Type = %q, want application/json", got)
			}
			if body := strings.TrimSpace(w.Body.String()); body != unauthenticatedBody {
				t.Errorf("body = %s, want %s", body, unauthenticatedBody)
			}
		})
	}

	// A live session: the SPA sees exactly the identity the callback
	// mapped, nothing more.
	created, err := f.sessions.Create(session.Session{
		Identity: token.Identity{
			ID:    "u1",
			Name:  "Ada",
			Email: "ada@example.com",
			Color: ColorFor("u1"),
		},
	})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	r := httptest.NewRequest(http.MethodGet, "/bff/session", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: created.ID})
	w := httptest.NewRecorder()
	f.h.Session(w, r)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", w.Code, http.StatusOK)
	}
	want := `{"authenticated":true,"user":{"id":"u1","name":"Ada","email":"ada@example.com","color":"` + ColorFor("u1") + `"}}`
	if body := strings.TrimSpace(w.Body.String()); body != want {
		t.Errorf("body = %s, want %s", body, want)
	}
}

func TestSessionTreatsExpiredSessionAsUnauthenticated(t *testing.T) {
	// The store expires on access, but the handler double-checks with its
	// own clock, so a session that outlived the handler's Now — for
	// instance a store with a different janitor policy — still answers
	// unauthenticated.
	f := newHandlerFixture(&fakeProvider{}, true)
	created, err := f.sessions.Create(session.Session{
		Identity: token.Identity{ID: "u1", Name: "Ada"},
	})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	f.h.Now = func() time.Time { return time.Now().Add(testSessionTTL + time.Minute) }

	r := httptest.NewRequest(http.MethodGet, "/bff/session", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: created.ID})
	w := httptest.NewRecorder()
	f.h.Session(w, r)

	if body := strings.TrimSpace(w.Body.String()); body != unauthenticatedBody {
		t.Errorf("body = %s, want %s", body, unauthenticatedBody)
	}
}

func TestLogoutDeletesSession(t *testing.T) {
	f := newHandlerFixture(&fakeProvider{}, true)
	created, err := f.sessions.Create(session.Session{
		Identity: token.Identity{ID: "u1", Name: "Ada"},
	})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	// Logging out without a cookie still succeeds: logout is idempotent,
	// so a stale page or a double click cannot fail it.
	w := httptest.NewRecorder()
	f.h.Logout(w, httptest.NewRequest(http.MethodPost, "/bff/logout", nil))
	if w.Code != http.StatusNoContent {
		t.Fatalf("logout without a cookie status = %d, want %d", w.Code, http.StatusNoContent)
	}

	r := httptest.NewRequest(http.MethodPost, "/bff/logout", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: created.ID})
	w = httptest.NewRecorder()
	f.h.Logout(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("logout status = %d, want %d", w.Code, http.StatusNoContent)
	}

	// The session is gone from the store...
	if _, err := f.sessions.Get(created.ID); !errors.Is(err, session.ErrNotFound) {
		t.Errorf("Sessions.Get after logout error = %v, want ErrNotFound", err)
	}
	// ...the browser cookie is cleared...
	if cookie := responseCookie(t, w, "flowdoc_sid"); cookie == nil || cookie.MaxAge != -1 {
		t.Error("Logout did not clear the flowdoc_sid cookie")
	}
	// ...and a session request with the stale cookie says so.
	r = httptest.NewRequest(http.MethodGet, "/bff/session", nil)
	r.AddCookie(&http.Cookie{Name: "flowdoc_sid", Value: created.ID})
	w = httptest.NewRecorder()
	f.h.Session(w, r)
	if body := strings.TrimSpace(w.Body.String()); body != unauthenticatedBody {
		t.Errorf("body after logout = %s, want %s", body, unauthenticatedBody)
	}
}
