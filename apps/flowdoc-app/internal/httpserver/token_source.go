// The API proxy's token source: the bridge between the browser's
// session cookie and the server-minted FlowDoc token the upstream
// accepts. The cookie names a server-side session; the session caches
// the last token minted for it, so most requests reuse a token that is
// still fresh and only the ones near expiry pay for a signature.

package httpserver

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/proxy"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/session"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// apiTokenReuseWindow is how much life a cached token must still have
// before the source reuses it: a request answered inside the token's
// last minute may reach the upstream after the token expired, so that
// minute does not count as life.
const apiTokenReuseWindow = 60 * time.Second

// NewSessionTokenSource returns the API proxy's TokenSource. For each
// request it reads the session cookie named cookieName (empty means
// the flowdoc_sid default), then answers with the session's cached
// FlowDoc API token while it outlives the reuse window; otherwise it
// signs a bucket-wide token — the configured demo bucket, no prefix
// boundary, the configured role — for the session's identity, caches
// it in the session, and returns it.
//
// The errors, in the order the source decides them:
//
//   - no cookie, an unknown or expired session, or a session that
//     expires between the read and the write (the store refuses the
//     Update) answers proxy.ErrUnauthenticated, possibly wrapped: the
//     proxy answers 401 and the upstream is never contacted.
//   - a signing failure is returned as-is — the browser is not
//     anonymous, so the proxy answers 500 instead.
//
// The scope is bucket-wide on purpose: the proxy serves the SPA's REST
// calls for many documents, and the document-narrowed tokens belong
// to the collaboration endpoint, not to the API proxy.
func NewSessionTokenSource(sessions session.Store, issuer *token.Issuer, cookieName, bucket, role string, now func() time.Time) proxy.TokenSource {
	// The same default the configuration and the collaboration
	// endpoint own: an empty name must not silently disable session
	// lookup. Resolved here, exactly once, before the closure exists:
	// the closure serves concurrent requests, so it must never write
	// a captured variable — normalizing per request is a data race.
	if cookieName == "" {
		cookieName = defaultSessionCookieName
	}
	return func(_ context.Context, r *http.Request) (string, error) {
		cookie, err := r.Cookie(cookieName)
		if err != nil {
			return "", proxy.ErrUnauthenticated
		}
		sess, err := sessions.Get(cookie.Value)
		if err != nil {
			return "", proxy.ErrUnauthenticated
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

// clock returns now, defaulting to time.Now when it was left nil.
func clock(now func() time.Time) time.Time {
	if now != nil {
		return now()
	}
	return time.Now()
}
