// The collaboration-token endpoint: the SPA's ticket into a live
// editing session. The browser presents its session cookie and the
// document it wants to open; the BFF asks the FlowDoc API what that
// document resolves to, refuses anything that is not a tree in the
// session's scope, and only then mints a short-lived token carrying the
// canonical tree grant. The grant is never derived from client input:
// the tree id, bucket, and key come from the verified metadata.

package httpserver

import (
	"encoding/json"
	"errors"
	"fmt"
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
// documentId=<uuid> and passes the returned short-lived, tree-scoped
// token to the collaboration server. cookieName is the session cookie
// the endpoint reads (empty means the flowdoc_sid default); now is the
// endpoint's clock (nil means time.Now).
//
// metadataScope is the bucket/prefix the endpoint uses for the
// short-lived viewer token it presents to the metadata API. The
// endpoint forces the role to viewer and strips any tree grants, so a
// wiring mistake cannot widen the metadata check. The final token's
// grant comes from the authorizer, never from this scope.
func NewCollabTokenHandler(sessions session.Store, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, metadataScope token.Scope, cookieName string, now func() time.Time) http.Handler {
	return collabHandler{
		sessions:      sessions,
		issuer:        issuer,
		checker:       checker,
		authorizer:    authorizer,
		metadataScope: metadataScope,
		cookieName:    cookieName,
		now:           now,
	}
}

// collabHandler serves one mint per request and holds no per-request
// state, so a single value serves every request.
type collabHandler struct {
	sessions      session.Store
	issuer        *token.Issuer
	checker       flowdoc.TreeMetadataChecker
	authorizer    auth.TreeAuthorizer
	metadataScope token.Scope
	cookieName    string
	now           func() time.Time
}

// Compile-time proof that the constructor's answer satisfies the
// interface the router mounts.
var _ http.Handler = collabHandler{}

// ServeHTTP answers GET /bff/collab-token?documentId=<uuid> with
// {"token":"...","expiresAt":"RFC3339"} for a live session whose
// document the FlowDoc API resolves to a tree in scope. The optional
// scope=tree selects the page-level token: no document binding, and a
// top-level prefix covering the tree's content documents. The flow,
// with the status each failure answers:
//
//   - any method but GET: 405 — the endpoint only reads state, it
//     mints nothing the browser could carry back.
//   - a missing or malformed documentId: 400, before the cookie or the
//     session is looked at — the request names no document the API
//     would accept, so no session needs proving.
//   - a scope other than empty or "tree": 400, for the same reason.
//   - a missing session cookie, an unknown or expired session, or a
//     session the endpoint's own clock considers past ExpiresAt: 401.
//     All three answer identically, so the browser learns nothing about
//     which sessions exist.
//   - a metadata token that cannot be signed, or a final token that
//     cannot be signed: 500 — the session is live and the grant
//     verified, so only a bug in the identity or key material explains
//     it.
//   - the metadata API saying the document is missing or not readable:
//     404 or 403. A resolved non-tree, or an authorizer that refuses
//     the verified metadata (different bucket, out-of-prefix key,
//     scoped owner), is 403. Any other metadata failure is 502 — the
//     API spoke, but not in a verdict the BFF can translate.
//
// The browser only ever receives the final token, which is signed with
// the verified tree grant and, in the default document scope, the
// requested document's id (tree or section content document). A
// tree-scoped token intentionally has no document binding. Tokens never
// appear in error bodies or logs: the endpoint writes static phrases and
// logs nothing, and the flowdoc client echoes no header values.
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

	// The scope selects the token's shape. Empty keeps the per-document
	// token; "tree" mints the page-level token for a whole tree. An
	// unknown scope is a malformed request and is refused before the
	// session or the API is touched.
	scope := r.URL.Query().Get("scope")
	if scope != "" && scope != "tree" {
		http.Error(w, "invalid scope", http.StatusBadRequest)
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

	// Prove the document is a tree with the same credential the browser
	// could receive: a viewer token with no tree grant, narrowed to the
	// requested document. The metadata API authenticates the token and
	// resolves a section content document to its tree.
	metadataToken, _, err := h.issuer.Sign(sess.Identity, h.metadataTokenScope(documentID))
	if err != nil {
		http.Error(w, "token signing failed", http.StatusInternalServerError)
		return
	}
	metadata, err := h.checker.Metadata(r.Context(), metadataToken, documentID)
	if err != nil {
		switch {
		case errors.Is(err, flowdoc.ErrNotFound):
			http.Error(w, "document not found", http.StatusNotFound)
		case errors.Is(err, flowdoc.ErrForbidden), errors.Is(err, flowdoc.ErrNotTree):
			http.Error(w, "document not readable", http.StatusForbidden)
		default:
			http.Error(w, "document metadata check failed", http.StatusBadGateway)
		}
		return
	}

	// The authorizer turns the verified metadata into the canonical
	// tree-wide grant. Its refusal is an authorization decision.
	grant, err := h.authorizer.TreeGrant(r.Context(), sess.Identity, metadata)
	if err != nil {
		http.Error(w, "not authorized for this tree", http.StatusForbidden)
		return
	}

	// The final token names the requested document (tree or content) and
	// carries the verified grant. The top-level bucket/prefix/role mirror
	// the grant; tree authority comes only from treeGrants.
	//
	// A tree-scoped token drops the document binding and narrows its
	// top-level prefix to the tree's content namespace, so one token can
	// open several section content documents in the same tree. The
	// grant's own prefix is bucket-wide (often ""), so it must never
	// become the top-level scope: a no-doc token would then admit
	// unrelated rooms.
	documentBinding := documentID
	topLevelPrefix := grant.Prefix
	if scope == "tree" {
		documentBinding = ""
		topLevelPrefix = fmt.Sprintf(".flowdoc-tree/%s/", metadata.ID)
	}
	minted, expiresAt, err := h.issuer.Sign(sess.Identity, token.Scope{
		Bucket:     grant.Bucket,
		Prefix:     topLevelPrefix,
		Role:       grant.Role,
		DocumentID: documentBinding,
		TreeGrants: []token.TreeGrant{grant},
	})
	if err != nil {
		http.Error(w, "token signing failed", http.StatusInternalServerError)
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

// metadataTokenScope builds the viewer token used for the metadata
// check. It forces viewer and clears tree grants, so the scope that
// reaches the API is exactly a read credential for the requested
// document.
func (h collabHandler) metadataTokenScope(documentID string) token.Scope {
	scope := h.metadataScope
	scope.Role = token.RoleViewer
	scope.DocumentID = documentID
	scope.TreeGrants = nil
	return scope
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
