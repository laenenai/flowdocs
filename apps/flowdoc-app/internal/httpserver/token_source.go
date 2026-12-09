// The API proxy's token source: the bridge between the browser's
// session cookie and the server-minted FlowDoc token the upstream
// accepts. The cookie names a server-side session; the session caches
// the last token minted for it, so most requests reuse a token that is
// still fresh and only the ones near expiry pay for a signature.
//
// A request that names one document is different: the source verifies
// what that document resolves to with the API's metadata endpoint and,
// when it is a tree, signs a token carrying the canonical tree-wide
// grant. The grant is never read from the request.

package httpserver

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/auth"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// apiTokenReuseWindow is how much life a cached token must still have
// before the source reuses it: a request answered inside the token's
// last minute may reach the upstream after the token expired, so that
// minute does not count as life.
const apiTokenReuseWindow = 60 * time.Second

// documentAPIPath matches the SPA's document-addressed API calls, the
// only ones that need a tree grant. The captured segment is validated
// as a UUID before any upstream call.
var documentAPIPath = regexp.MustCompile(`^/api/documents/([^/]+)(?:/|$)`)

// NewSessionTokenSource returns the API proxy's TokenSource. For each
// request it reads the session cookie named cookieName (empty means
// the flowdoc_sid default), then answers with a server-minted FlowDoc
// token.
//
// The token rules:
//
//   - a request whose path addresses one document (/api/documents/<uuid>
//     or a descendant) is checked against the metadata API first. When
//     the document resolves to a tree, the token carries a tree-wide
//     grant for that tree; the token's doc remains the requested
//     document, so a section content id works. When it does not (a
//     non-tree, or a metadata verdict the BFF cannot use), the token is
//     the ordinary bucket-wide token and tree authority is denied: the
//     API still enforces its own read check. Document-addressed tokens
//     are not cached, because their grant is per tree.
//   - every other request reuses the session's cached token while it
//     outlives the reuse window; otherwise it signs a bucket-wide token
//     — the configured demo bucket, no prefix boundary, the configured
//     role — for the session's identity, caches it, and returns it.
//
// The errors, in the order the source decides them:
//
//   - no cookie, an unknown or expired session, or a session that
//     expires between the read and the write (the store refuses the
//     Update) answers proxy.ErrUnauthenticated, possibly wrapped: the
//     proxy answers 401 and the upstream is never contacted.
//   - a signing failure is returned as-is — the browser is not
//     anonymous, so the proxy answers 500 instead.
func NewSessionTokenSource(sessions session.Store, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, cookieName, bucket, role string, now func() time.Time) proxy.TokenSource {
	// The same default the configuration and the collaboration
	// endpoint own: an empty name must not silently disable session
	// lookup. Resolved here, exactly once, before the closure exists:
	// the closure serves concurrent requests, so it must never write
	// a captured variable — normalizing per request is a data race.
	if cookieName == "" {
		cookieName = defaultSessionCookieName
	}
	return func(ctx context.Context, r *http.Request) (string, error) {
		cookie, err := r.Cookie(cookieName)
		if err != nil {
			return "", proxy.ErrUnauthenticated
		}
		sess, err := sessions.Get(cookie.Value)
		if err != nil {
			return "", proxy.ErrUnauthenticated
		}

		if documentID := documentAPIID(r.URL.Path); documentID != "" {
			return mintDocumentToken(ctx, issuer, checker, authorizer, sess.Identity, bucket, role, documentID)
		}

		// A cached token with more than the reuse window left is
		// served as-is: no signature, no store write, no race window.
		if sess.APIToken != "" && sess.APIExpiry.After(clock(now).Add(apiTokenReuseWindow)) {
			return sess.APIToken, nil
		}

		minted, expiresAt, err := issuer.Sign(sess.Identity, token.Scope{
			Bucket: bucket,
			Prefix: "",
			Role:   role,
		})
		if err != nil {
			return "", fmt.Errorf("mint api token: %w", err)
		}

		// Only the cache fields move. Update replaces the whole stored
		// record, so the copy from Get must carry its own ExpiresAt
		// and CreatedAt back unchanged — anything else would reset the
		// session's lifetime.
		sess.APIToken = minted
		sess.APIExpiry = expiresAt
		if err := sessions.Update(sess); err != nil {
			// The session ended between the Get and the Update — the
			// store refuses what already expired — so the browser is
			// unauthenticated, not the server broken.
			return "", fmt.Errorf("session ended while minting: %w: %w", proxy.ErrUnauthenticated, err)
		}
		return minted, nil
	}
}

// documentAPIID returns the UUID of a document-addressed API path, or
// "" for every other path. A malformed segment is treated as no
// document: the ordinary token lets the upstream answer its own 404.
func documentAPIID(path string) string {
	match := documentAPIPath.FindStringSubmatch(path)
	if len(match) != 2 || !flowdoc.ValidDocumentID(match[1]) {
		return ""
	}
	return match[1]
}

// mintDocumentToken verifies the requested document and mints its token.
// The metadata check uses a viewer credential with no tree grant; the
// final grant comes only from the verified metadata and the authorizer.
// A metadata verdict that is not a usable tree falls back to the
// ordinary bucket-wide token, which never carries tree authority.
func mintDocumentToken(ctx context.Context, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, identity token.Identity, bucket, role, documentID string) (string, error) {
	metadataToken, _, err := issuer.Sign(identity, token.Scope{
		Bucket:     bucket,
		Prefix:     "",
		Role:       token.RoleViewer,
		DocumentID: documentID,
	})
	if err != nil {
		return "", fmt.Errorf("mint metadata token: %w", err)
	}
	metadata, err := checker.Metadata(ctx, metadataToken, documentID)
	if err == nil {
		grant, grantErr := authorizer.TreeGrant(ctx, identity, metadata)
		if grantErr == nil {
			minted, _, signErr := issuer.Sign(identity, token.Scope{
				Bucket:     grant.Bucket,
				Prefix:     grant.Prefix,
				Role:       grant.Role,
				DocumentID: documentID,
				TreeGrants: []token.TreeGrant{grant},
			})
			if signErr != nil {
				return "", fmt.Errorf("mint tree api token: %w", signErr)
			}
			return minted, nil
		}
	}

	// Not a tree, or no usable metadata: the ordinary token still serves
	// non-tree document reads, while tree authority stays absent.
	minted, _, err := issuer.Sign(identity, token.Scope{
		Bucket:     bucket,
		Prefix:     "",
		Role:       role,
		DocumentID: documentID,
	})
	if err != nil {
		return "", fmt.Errorf("mint api token: %w", err)
	}
	return minted, nil
}

// clock returns now, defaulting to time.Now when it was left nil.
func clock(now func() time.Time) time.Time {
	if now != nil {
		return now()
	}
	return time.Now()
}
