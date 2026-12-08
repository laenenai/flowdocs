// The collaboration-token endpoint: the SPA's ticket into a live
// editing session. The browser presents its session cookie and the
// document it wants to open; the BFF proves — with the very token it is
// about to hand out — that the FlowDoc API considers the document
// readable, and returns the token only when the API agrees. Task 8
// mounts this handler at GET /bff/collab-token; until then it stands
// alone behind its constructor.

package httpserver

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// defaultSessionCookieName backs the session cookie when the caller
// leaves cookieName empty — the same default the configuration and the
// auth handlers own, so a wiring slip cannot silently disable session
// lookup on this endpoint.
const defaultSessionCookieName = "flowdoc_sid"

// NewCollabTokenHandler returns the collaboration-token endpoint. The
// SPA calls it with its session cookie as GET /bff/collab-token?
// documentId=<uuid> and passes the returned short-lived, document-scoped
// token to the collaboration server. cookieName is the session cookie
// the endpoint reads (empty means the flowdoc_sid default); now is the
// endpoint's clock (nil means time.Now).
//
// The endpoint never touches the session's cached API token: the proxy
// that fills it lands later, and the document check runs with the very
// token the browser would receive, so what is checked is what is handed
// out.
func NewCollabTokenHandler(sessions session.Store, issuer *token.Issuer, checker flowdoc.DocumentChecker, authorizer auth.Authorizer, cookieName string, now func() time.Time) http.Handler {
	return collabHandler{
		sessions:   sessions,
		issuer:     issuer,
		checker:    checker,
		authorizer: authorizer,
		cookieName: cookieName,
		now:        now,
	}
}

// collabHandler serves one mint per request and holds no per-request
// state, so a single value serves every request.
type collabHandler struct {
	sessions   session.Store
	issuer     *token.Issuer
	checker    flowdoc.DocumentChecker
	authorizer auth.Authorizer
	cookieName string
	now        func() time.Time
}

// Compile-time proof that the constructor's answer satisfies the
// interface the router mounts.
var _ http.Handler = collabHandler{}

// ServeHTTP answers GET /bff/collab-token?documentId=<uuid> with
// {"token":"...","expiresAt":"RFC3339"} for a live session whose
// document the FlowDoc API confirms readable. The flow, with the status
// each failure answers:
//
//   - any method but GET: 405 — the endpoint only reads state, it
//     mints nothing the browser could carry back.
//   - a missing or malformed documentId: 400, before the cookie or the
//     session is looked at — the request names no document the API
//     would accept, so no session needs proving.
//   - a missing session cookie, an unknown or expired session, or a
//     session the endpoint's own clock considers past ExpiresAt: 401.
//     All three answer identically, so the browser learns nothing about
//     which sessions exist.
//   - an authorizer that grants no scope for this identity and
//     document: 403 — its refusal is an authorization decision, answered
//     like the API's own refusal below. (The demo authorizer only
//     refuses a non-UUID document ID, which the 400 above already
//     catches; the 403 is the honest answer for any other Authorizer
//     that refuses a scope.)
//   - a signing failure: 500 — the session is live and the scope
//     granted, so only a bug in the identity or the key material
//     explains it, and the browser cannot retry its way out.
//   - the API rejecting the minted token: 404 for a document it does
//     not know, 403 for one it refuses this token, 502 for any other
//     answer — the API spoke, but not in a verdict the BFF can
//     translate, and the browser cannot fix that by retrying.
//
// The minted token travels to the API's document endpoint and, only when
// that succeeds, to the browser — so the token the SPA presents to the
// collaboration server is exactly the token the API vouched for. Tokens
// never appear in error bodies or logs: the endpoint writes static
// phrases and logs nothing, and the flowdoc client echoes no header
// values.
func (h collabHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}

	// The document ID is validated first, with the API's own UUID shape:
	// a malformed ID never reaches the session store, let alone the
	// API. Query parameters the endpoint does not know are ignored; a
	// duplicated documentId is answered by the first value.
	documentID := r.URL.Query().Get("documentId")
	if !flowdoc.ValidDocumentID(documentID) {
		http.Error(w, "invalid documentId", http.StatusBadRequest)
		return
	}

	cookie, err := r.Cookie(h.sessionCookieName())
	if err != nil {
		http.Error(w, "session required", http.StatusUnauthorized)
		return
	}
	sess, err := h.sessions.Get(cookie.Value)
	if err != nil {
		http.Error(w, "session required", http.StatusUnauthorized)
		return
	}
	// The store expires on access, but the endpoint keeps its own
	// counsel about the clock: a store whose janitor policy ever hands
	// out a session past ExpiresAt still answers unauthenticated here.
	if !h.clock().Before(sess.ExpiresAt) {
		http.Error(w, "session required", http.StatusUnauthorized)
		return
	}

	// The authorizer turns the live identity and the document into the
	// scope the token will carry.
	scope, err := h.authorizer.ScopeFor(r.Context(), sess.Identity, documentID)
	if err != nil {
		http.Error(w, "not authorized for this document", http.StatusForbidden)
		return
	}

	// Sign first, check second: the token the API is asked to accept is
	// the token the browser would receive, so the check proves exactly
	// what is handed out. A signing failure this late is unexpected —
	// the session is live and the scope granted — so it answers 500.
	minted, expiresAt, err := h.issuer.Sign(sess.Identity, scope)
	if err != nil {
		http.Error(w, "token signing failed", http.StatusInternalServerError)
		return
	}

	// The minted token is the check's credential; only the API's verdict
	// decides whether it ever reaches the browser.
	if err := h.checker.Check(r.Context(), minted, documentID); err != nil {
		switch {
		case errors.Is(err, flowdoc.ErrNotFound):
			http.Error(w, "document not found", http.StatusNotFound)
		case errors.Is(err, flowdoc.ErrForbidden):
			http.Error(w, "document not readable", http.StatusForbidden)
		default:
			http.Error(w, "document check failed", http.StatusBadGateway)
		}
		return
	}

	// Marshal before the first byte is written, so even a marshal
	// failure could still answer 500. A struct of two strings cannot
	// fail; if it ever did, no token would be readable, so 500 is
	// honest.
	payload, err := json.Marshal(collabTokenResponse{
		Token:     minted,
		ExpiresAt: expiresAt.Format(time.RFC3339),
	})
	if err != nil {
		http.Error(w, "collab response failed", http.StatusInternalServerError)
		return
	}
	// no-store: the body is a bearer credential, so no shared cache may
	// keep it.
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(payload)
}

// collabTokenResponse is the endpoint's wire shape: the signed token the
// SPA hands to the collaboration server, and the moment it expires, so
// the SPA can schedule its refresh before the server rejects it.
type collabTokenResponse struct {
	Token     string `json:"token"`
	ExpiresAt string `json:"expiresAt"`
}

// clock returns the endpoint's clock, defaulting to time.Now when now
// was left nil.
func (h collabHandler) clock() time.Time {
	if h.now != nil {
		return h.now()
	}
	return time.Now()
}

// sessionCookieName returns the configured session cookie name,
// defaulting to the BFF's documented flowdoc_sid so an empty
// configuration cannot disable session lookup.
func (h collabHandler) sessionCookieName() string {
	if h.cookieName != "" {
		return h.cookieName
	}
	return defaultSessionCookieName
}
