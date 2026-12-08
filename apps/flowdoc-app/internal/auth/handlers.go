package auth

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// loginCookieName is the cookie that carries the login state between the
// redirect to Dex and the callback. It is a separate cookie (not the
// session cookie) on purpose: the session must only ever exist after a
// verified login, and the login must not survive as a session artifact.
const loginCookieName = "flowdoc_login"

// defaultSessionCookieName backs the session cookie when Handlers.CookieName
// is left empty — the same default the configuration owns, so a wiring
// slip cannot silently disable session lookup.
const defaultSessionCookieName = "flowdoc_sid"

// Handlers implements the four /bff auth endpoints from the provider, the
// two server-side stores, and the cookie configuration. Task 8 mounts the
// methods on the router; the handlers themselves are method-agnostic
// because the router owns the method routing (Go 1.22 patterns like
// "GET /bff/login").
//
// The handlers never log anything, so tokens, verifiers, and session IDs
// cannot leak through them; the error paths answer with generic phrases
// for the same reason.
type Handlers struct {
	// Provider builds authorization URLs and verifies the OIDC responses.
	Provider Provider
	// Sessions holds the logged-in browsers.
	Sessions session.Store
	// Logins holds the in-flight login transactions.
	Logins LoginStore
	// CookieName is the session cookie name (configuration-owned).
	CookieName string
	// SecureCookies sets the cookies' Secure attribute; off in the dev
	// stack, which serves the BFF over plain HTTP.
	SecureCookies bool
	// SessionTTL and LoginTTL bound the two cookies' Max-Age, so a
	// cookie never meaningfully outlives its server-side state.
	SessionTTL time.Duration
	LoginTTL   time.Duration
	// Now is the handlers' clock; it may be nil, which means time.Now.
	Now func() time.Time
}

// Login starts the OIDC flow (GET /bff/login?returnTo=...): it creates a
// login transaction for the validated returnTo, stores it, tells the
// browser which state to echo back via the login cookie, and redirects
// to the provider's authorization URL. An invalid returnTo is refused
// before anything is stored, so nothing is left to expire.
func (h Handlers) Login(w http.ResponseWriter, r *http.Request) {
	tx, err := NewLoginTransaction(r.URL.Query().Get("returnTo"))
	if err != nil {
		http.Error(w, "invalid returnTo", http.StatusBadRequest)
		return
	}
	if err := h.Logins.Create(tx); err != nil {
		http.Error(w, "login store unavailable", http.StatusInternalServerError)
		return
	}
	http.SetCookie(w, h.loginCookie(tx.State))
	http.Redirect(w, r, h.Provider.AuthCodeURL(tx.State, tx.Nonce, tx.Verifier), http.StatusSeeOther)
}

// Callback finishes the OIDC flow (GET /bff/callback?code=...&state=...):
// it requires the state echoed in the query to match the login cookie,
// consumes the single-use transaction, exchanges the code with the PKCE
// verifier, verifies the ID token against the transaction's nonce, and
// creates the server-side session — setting the session cookie, clearing
// the login cookie, and redirecting to the transaction's returnTo or /.
// Every failure before the exchange is a 400: no login this browser
// started is in play. The transaction is consumed before the network
// calls, so a code can never be replayed through a second attempt.
func (h Handlers) Callback(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	code := r.URL.Query().Get("code")
	cookie, err := r.Cookie(loginCookieName)
	// The state must be echoed by both the query and the cookie: the
	// query alone proves nothing, and the cookie alone means a malformed
	// redirect. A missing code cannot complete any login either.
	if err != nil || cookie.Value == "" || state == "" || state != cookie.Value || code == "" {
		h.rejectLogin(w)
		return
	}
	tx, err := h.Logins.Consume(state)
	if err != nil {
		// Unknown, expired, or already consumed — replayed or forged.
		h.rejectLogin(w)
		return
	}

	tokens, err := h.Provider.Exchange(r.Context(), code, tx.Verifier)
	if err != nil {
		// The identity provider could not service the exchange. The
		// transaction is gone, so the browser must start a fresh login.
		http.Error(w, "the identity provider could not complete the login", http.StatusBadGateway)
		return
	}
	identity, err := h.Provider.VerifyIDToken(r.Context(), tokens.IDToken, tx.Nonce)
	if err != nil {
		// The ID token does not check out, so nothing in it is trusted.
		http.Error(w, "the login could not be verified", http.StatusUnauthorized)
		return
	}
	// The provider contract promises a verified identity with a subject;
	// the handler enforces it anyway, so a different Provider
	// implementation cannot mint a session no downstream FlowDoc token
	// could ever be signed for. The same 401 answers it: which check
	// failed is not the browser's business.
	if identity == nil {
		http.Error(w, "the login could not be verified", http.StatusUnauthorized)
		return
	}
	subject := token.TrimJavaScript(identity.Subject)
	if subject == "" {
		http.Error(w, "the login could not be verified", http.StatusUnauthorized)
		return
	}

	created, err := h.Sessions.Create(session.Session{
		// The session identity is the BFF's view of the user: the Dex
		// subject as the ID, the display name and email the UI shows,
		// and a color derived from the subject. The Dex tokens stay
		// server-side; the API token fields are left empty for the
		// proxy and collab tasks to fill.
		Identity: token.Identity{
			ID:    subject,
			Name:  DisplayName(*identity),
			Email: identity.Email,
			Color: ColorFor(subject),
		},
		DexAccessToken:  tokens.AccessToken,
		DexRefreshToken: tokens.RefreshToken,
		DexExpiry:       tokens.Expiry,
	})
	if err != nil {
		http.Error(w, "session store unavailable", http.StatusInternalServerError)
		return
	}

	http.SetCookie(w, h.sessionCookie(created.ID))
	http.SetCookie(w, h.expiredCookie(loginCookieName))
	returnTo := tx.ReturnTo
	if returnTo == "" {
		returnTo = "/"
	}
	http.Redirect(w, r, returnTo, http.StatusSeeOther)
}

// Session reports who the browser is (GET /bff/session). A missing,
// unknown, or expired session answers 200 with authenticated:false — the
// endpoint answers a question, it does not guard a resource, so an
// unauthenticated browser is a normal answer, not an error.
func (h Handlers) Session(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	cookie, err := r.Cookie(h.sessionCookieName())
	if err != nil {
		writeSession(w, false, token.Identity{})
		return
	}
	sess, err := h.Sessions.Get(cookie.Value)
	if err != nil {
		writeSession(w, false, token.Identity{})
		return
	}
	// The store expires on access, but the handler keeps its own counsel
	// about the clock: a store whose janitor policy ever hands out a
	// session past ExpiresAt still answers unauthenticated here.
	if !h.now().Before(sess.ExpiresAt) {
		writeSession(w, false, token.Identity{})
		return
	}
	writeSession(w, true, sess.Identity)
}

// Logout ends the session (POST /bff/logout). It is idempotent: a missing
// cookie or an unknown session is still a 204, because the outcome the
// caller wants — no session, no cookie — already holds.
func (h Handlers) Logout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(h.sessionCookieName()); err == nil && cookie.Value != "" {
		if err := h.Sessions.Delete(cookie.Value); err != nil && !errors.Is(err, session.ErrNotFound) {
			http.Error(w, "session store unavailable", http.StatusInternalServerError)
			return
		}
	}
	http.SetCookie(w, h.expiredCookie(h.sessionCookieName()))
	w.WriteHeader(http.StatusNoContent)
}

// rejectLogin answers a callback no live login backs. The login cookie is
// deliberately left alone: two tabs can log in at once, and clearing the
// cookie here would kill the other tab's pending login.
func (h Handlers) rejectLogin(w http.ResponseWriter) {
	http.Error(w, "no login in progress", http.StatusBadRequest)
}

// sessionResponse is the /bff/session wire shape: authenticated plus the
// user for a live session, and authenticated alone otherwise.
type sessionResponse struct {
	Authenticated bool         `json:"authenticated"`
	User          *sessionUser `json:"user,omitempty"`
}

// sessionUser is the user the SPA renders: the session identity fields
// under the keys the app expects.
type sessionUser struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email"`
	Color string `json:"color"`
}

// writeSession writes the /bff/session answer for identity: authenticated
// plus the user object for a live session, authenticated alone otherwise.
// The payload is marshaled before any byte is written so a marshal failure
// can still answer 500.
func writeSession(w http.ResponseWriter, authenticated bool, identity token.Identity) {
	response := sessionResponse{Authenticated: authenticated}
	if authenticated {
		response.User = &sessionUser{
			ID:    identity.ID,
			Name:  identity.Name,
			Email: identity.Email,
			Color: identity.Color,
		}
	}
	payload, err := json.Marshal(response)
	if err != nil {
		// A plain struct of strings cannot fail to marshal; if it ever
		// did, no session would be readable, so 500 is honest.
		http.Error(w, "session response failed", http.StatusInternalServerError)
		return
	}
	// The status line is already 200 and the type is set; a failed body
	// write means the browser is gone, which is not worth an answer.
	_, _ = w.Write(payload)
}

// now returns the handlers' clock, defaulting to time.Now when Now was
// left nil.
func (h Handlers) now() time.Time {
	if h.Now != nil {
		return h.Now()
	}
	return time.Now()
}

// sessionCookieName returns the configured session cookie name, defaulting
// to the BFF's documented flowdoc_sid so an empty configuration cannot
// disable session lookup.
func (h Handlers) sessionCookieName() string {
	if h.CookieName != "" {
		return h.CookieName
	}
	return defaultSessionCookieName
}

// loginCookie returns the cookie that carries the login state for one
// in-flight login. Its Max-Age is bounded by the login TTL, so the cookie
// cannot meaningfully outlive the transaction it names.
func (h Handlers) loginCookie(state string) *http.Cookie {
	return &http.Cookie{
		Name:     loginCookieName,
		Value:    state,
		Path:     "/",
		HttpOnly: true,
		Secure:   h.SecureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   cookieMaxAge(h.LoginTTL),
	}
}

// sessionCookie returns the cookie that carries the session ID. Its
// Max-Age is the session TTL, so the browser forgets the cookie as the
// session expires.
func (h Handlers) sessionCookie(id string) *http.Cookie {
	return &http.Cookie{
		Name:     h.sessionCookieName(),
		Value:    id,
		Path:     "/",
		HttpOnly: true,
		Secure:   h.SecureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   cookieMaxAge(h.SessionTTL),
	}
}

// expiredCookie returns the cookie shape that deletes the named cookie:
// the same name and path, with Max-Age in the past. A negative MaxAge is
// what net/http documents as "delete cookie now", and it serializes as
// Max-Age=0 on the wire.
func (h Handlers) expiredCookie(name string) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   h.SecureCookies,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	}
}

// cookieMaxAge converts a TTL into a cookie Max-Age. A non-positive TTL
// yields 0 — no Max-Age attribute, a session cookie — which is the safe
// failure: such a cookie disappears with the browser, so it cannot
// outlive server-side state. The configuration owns validating the TTLs.
func cookieMaxAge(ttl time.Duration) int {
	if ttl <= 0 {
		return 0
	}
	return int(ttl / time.Second)
}
