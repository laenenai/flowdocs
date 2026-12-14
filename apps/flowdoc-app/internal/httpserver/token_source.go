// The API proxy's token source: the bridge between the browser's
// session cookie and the server-minted FlowDoc token the upstream
// accepts. The cookie names a server-side session; the session caches
// the last token minted for it, so most requests reuse a token that is
// still fresh and only the ones near expiry pay for a signature.
//
// A request that names one document is different: standalone PDF paths first
// consult app-DB membership, and all other document IDs resolve through the
// API's metadata endpoint. Trees receive their canonical tree-wide grant;
// standalone members receive the least document-narrowed role for the method
// and path: viewer, commenter, or editor only for asset writes.
// Neither grant is read from the request.

package httpserver

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb"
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

// documentAPIPath matches the SPA's document-addressed API calls. The
// captured segment is validated as a UUID before any upstream call.
var documentAPIPath = regexp.MustCompile(`^/api/documents/([^/]+)(?:/|$)`)

// standalonePdfAPIPath is the only non-tree subtree whose authorization is
// backed by the app DB. Collections, document roots, moves, and tree routes
// never enter this fallback.
var standalonePdfAPIPath = regexp.MustCompile(`^/api/documents/([^/]+)/(?:assets|comments|annotations)(?:/|$)`)

var standaloneAssetsAPIPath = regexp.MustCompile(`^/api/documents/[^/]+/assets(?:/|$)`)
var standaloneAssetAnnotationsAPIPath = regexp.MustCompile(`^/api/documents/[^/]+/assets/[^/]+/annotations(?:/|$)`)

// commentsEventsPath matches the comments SSE stream — the one
// document-addressed read that needs no verified tree, because the
// stream carries only change signals and the server's own document
// access check decides the rest. The captured segment is validated as
// a UUID before anything is signed.
var commentsEventsPath = regexp.MustCompile(`^/api/documents/([^/]+)/comments/events$`)

// maxEventTreeDocuments mirrors the server's eight-grant limit. A tab stream
// names every subscription in one request, so the BFF verifies each document
// and mints one independent grant per tree; more than eight would be rejected
// when signing anyway, but refusing before the metadata calls keeps a hostile
// tab from fanning out.
const maxEventTreeDocuments = 8

// maxContentEventDocuments matches the server's per-stream document cap for
// preview wake-ups. Sections of one FlowDoc may exceed the grant cap; grants
// dedupe by tree, so the signed token still carries one grant for the tree.
const maxContentEventDocuments = 50

// NewSessionTokenSource returns the API proxy's TokenSource. For each
// request it reads the session cookie named cookieName (empty means
// the flowdoc_sid default), then answers with a server-minted FlowDoc
// token.
//
// The token rules:
//
//   - an asset/comment/annotation path first looks up its document and the
//     session person's membership in the app DB. An existing standalone PDF
//     mints locally: GET/HEAD carries viewer, comment/annotation mutations
//     commenter, and other asset mutations editor (the least write role).
//     A non-member gets 404 without an upstream metadata call. A local
//     store outage answers 502. A missing PDF row falls through to tree
//     metadata, so trees and tree content documents keep their grants and
//     unknown IDs keep their 404 behavior.
//   - every other document-addressed path is checked against the metadata
//     API and minted only for a verified, authorized tree. A refused grant
//     answers 403 and an outage 502. Document-addressed tokens are never
//     cached because their grant is resource-specific.
//   - a tab stream (/api/events?documents=<uuid>,...) or the preview
//     wake-up stream (/api/content-events?documents=<uuid>,...) verifies
//     every named document the same way and mints one token carrying an
//     independent tree-wide grant per resolved tree, up to eight for the
//     tab stream and fifty for preview wake-ups. Any bad document refuses
//     the whole stream. These tokens are never cached.
//   - the comments stream (/api/documents/<uuid>/comments/events) checks
//     standalone membership locally before any mint: members get viewer and
//     non-members 404. Without a PDF row it keeps the legacy behavior and
//     skips tree verification, minting a viewer narrowed to the document.
//     Like other document-addressed tokens it is never cached.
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
func NewSessionTokenSource(sessions session.Store, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, pdfStore appdb.PdfDocumentStore, cookieName, bucket, role string, now func() time.Time) proxy.TokenSource {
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

		if r.URL.Path == "/api/events" || r.URL.Path == "/api/content-events" {
			if documentIDs, requested := eventDocumentIDs(r); requested {
				limit := maxEventTreeDocuments
				if r.URL.Path == "/api/content-events" {
					limit = maxContentEventDocuments
				}
				return mintEventToken(ctx, issuer, checker, authorizer, sess.Identity, bucket, role, documentIDs, limit)
			}
		}

		// The comments stream keeps its legacy no-tree-verification path
		// for non-PDF documents, but an existing PDF first requires the
		// same local membership as every other standalone comment path.
		if documentID := commentsEventsDocumentID(r.URL.Path); documentID != "" {
			access, err := localPdfDocumentAccess(ctx, pdfStore, sess.Identity, documentID)
			if err != nil {
				return "", err
			}
			if access.DocumentExists {
				return mintStandalonePdfToken(issuer, sess.Identity, bucket, documentID, r.URL.Path, http.MethodGet, access.Member)
			}
			return mintCommentsEventsToken(issuer, sess.Identity, bucket, documentID)
		}

		if documentID := standalonePdfDocumentID(r.URL.Path); documentID != "" {
			access, err := localPdfDocumentAccess(ctx, pdfStore, sess.Identity, documentID)
			if err != nil {
				return "", err
			}
			if access.DocumentExists {
				return mintStandalonePdfToken(issuer, sess.Identity, bucket, documentID, r.URL.Path, r.Method, access.Member)
			}
		}

		if documentID := documentAPIID(r.URL.Path); documentID != "" {
			return mintDocumentToken(ctx, issuer, checker, authorizer, sess.Identity, bucket, documentID)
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

// standalonePdfDocumentID returns a valid document id only for the standalone
// asset/comment/annotation subtrees eligible for app-DB authorization.
func standalonePdfDocumentID(path string) string {
	match := standalonePdfAPIPath.FindStringSubmatch(path)
	if len(match) != 2 || !flowdoc.ValidDocumentID(match[1]) {
		return ""
	}
	return match[1]
}

// commentsEventsDocumentID returns the UUID of a comments stream path,
// or "" for every other path. A malformed segment is treated like
// documentAPIID treats it: no special case, so the ordinary token lets
// the upstream answer its own 404.
func commentsEventsDocumentID(path string) string {
	match := commentsEventsPath.FindStringSubmatch(path)
	if len(match) != 2 || !flowdoc.ValidDocumentID(match[1]) {
		return ""
	}
	return match[1]
}

// eventDocumentIDs returns the unique document ids named by an events
// subscription. requested is false when the request has no documents
// parameter at all (the ordinary token still lets the upstream reject it);
// a present but malformed parameter fails closed with requested true.
func eventDocumentIDs(r *http.Request) (documentIDs []string, requested bool) {
	values, ok := r.URL.Query()["documents"]
	if !ok {
		return nil, false
	}
	seen := make(map[string]bool)
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			documentID := strings.TrimSpace(part)
			if documentID == "" {
				continue
			}
			if !flowdoc.ValidDocumentID(documentID) {
				return nil, true
			}
			if seen[documentID] {
				continue
			}
			seen[documentID] = true
			documentIDs = append(documentIDs, documentID)
		}
	}
	return documentIDs, true
}

// mintEventToken verifies every requested document and mints one token with
// independent tree-wide grants. Each check uses a viewer credential narrowed
// to that document, and each grant comes only from the verified metadata and
// the authorizer; the request cannot supply or widen a grant. Any failure
// returns no token: a tab stream is all-or-nothing so it cannot quietly miss
// one document's events. Event tokens are never cached because their grants
// are per requested tree set.
func mintEventToken(ctx context.Context, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, identity token.Identity, bucket, role string, documentIDs []string, limit int) (string, error) {
	if len(documentIDs) == 0 {
		return "", fmt.Errorf("events: no requested documents: %w", proxy.ErrForbidden)
	}
	if len(documentIDs) > limit {
		return "", fmt.Errorf("events: too many requested documents: %w", proxy.ErrForbidden)
	}
	grants := make([]token.TreeGrant, 0, len(documentIDs))
	seenTrees := make(map[string]bool, len(documentIDs))
	for _, documentID := range documentIDs {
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
		if err != nil {
			switch {
			case errors.Is(err, flowdoc.ErrNotFound):
				return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrNotFound, err)
			case errors.Is(err, flowdoc.ErrForbidden), errors.Is(err, flowdoc.ErrNotTree):
				return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrForbidden, err)
			default:
				return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrUpstream, err)
			}
		}
		grant, err := authorizer.TreeGrant(ctx, identity, metadata)
		if err != nil {
			return "", fmt.Errorf("authorize tree: %w: %w", proxy.ErrForbidden, err)
		}
		if seenTrees[grant.TreeID] {
			continue
		}
		seenTrees[grant.TreeID] = true
		grants = append(grants, grant)
	}
	if len(grants) == 0 {
		return "", fmt.Errorf("events: no tree grants: %w", proxy.ErrForbidden)
	}
	minted, _, err := issuer.Sign(identity, token.Scope{
		Bucket:     bucket,
		Prefix:     "",
		Role:       role,
		TreeGrants: grants,
	})
	if err != nil {
		return "", fmt.Errorf("mint events api token: %w", err)
	}
	return minted, nil
}

// localPdfDocumentAccess distinguishes an absent PDF row (which may be a
// tree/content document) from an existing PDF without the caller's membership.
func localPdfDocumentAccess(ctx context.Context, store appdb.PdfDocumentStore, identity token.Identity, documentID string) (appdb.PdfDocumentAccess, error) {
	if store == nil {
		return appdb.PdfDocumentAccess{}, nil
	}
	access, err := store.GetPdfDocumentAccess(ctx, documentID, personFromSession(session.Session{Identity: identity}).ID)
	if err != nil {
		return appdb.PdfDocumentAccess{}, fmt.Errorf("lookup standalone pdf document access: %w: %w", proxy.ErrUpstream, err)
	}
	return access, nil
}

// mintStandalonePdfToken narrows the token to this document and the least role
// its method and path need. Existing PDFs hidden from non-members use the
// same 404 as unknown documents, so the local membership check is not an oracle.
func mintStandalonePdfToken(issuer *token.Issuer, identity token.Identity, bucket, documentID, path, method string, member bool) (string, error) {
	if !member {
		return "", fmt.Errorf("standalone pdf document: %w", proxy.ErrNotFound)
	}
	var role string
	switch method {
	case http.MethodGet, http.MethodHead:
		role = token.RoleViewer
	case http.MethodPost, http.MethodPatch, http.MethodDelete:
		switch {
		case standaloneAssetAnnotationsAPIPath.MatchString(path):
			role = token.RoleCommenter
		case standaloneAssetsAPIPath.MatchString(path):
			// Editor is the least role carrying the Node API's write
			// capability, required for asset upload and deletion.
			role = token.RoleEditor
		default:
			role = token.RoleCommenter
		}
	default:
		return "", fmt.Errorf("standalone pdf document method: %w", proxy.ErrForbidden)
	}
	minted, _, err := issuer.Sign(identity, token.Scope{
		Bucket: bucket, Prefix: "", Role: role, DocumentID: documentID,
	})
	if err != nil {
		return "", fmt.Errorf("mint standalone pdf api token: %w", err)
	}
	return minted, nil
}

// mintCommentsEventsToken mints the comments stream's read credential:
// the configured bucket, no prefix boundary, the viewer role — the
// least role the server accepts for the stream's read check — narrowed
// to the one document whose comment changes the stream reports. No
// tree is verified and no grant is carried: the token reaches no
// document but its own, and the stream itself never carries comment
// bodies. Like every document-addressed token it is never cached.
func mintCommentsEventsToken(issuer *token.Issuer, identity token.Identity, bucket, documentID string) (string, error) {
	minted, _, err := issuer.Sign(identity, token.Scope{
		Bucket:     bucket,
		Prefix:     "",
		Role:       token.RoleViewer,
		DocumentID: documentID,
	})
	if err != nil {
		return "", fmt.Errorf("mint comments api token: %w", err)
	}
	return minted, nil
}

// mintDocumentToken verifies the requested document and mints its token.
// The metadata check uses a viewer credential with no tree grant; the
// final grant comes only from the verified metadata and the authorizer.
// Every failure is fail-closed: no token is returned, and the wrapped
// proxy sentinel tells the proxy whether the verdict was 403, 404, or a
// 502 metadata outage. The proxy never falls back to an ordinary bucket
// token for a document-addressed request.
func mintDocumentToken(ctx context.Context, issuer *token.Issuer, checker flowdoc.TreeMetadataChecker, authorizer auth.TreeAuthorizer, identity token.Identity, bucket, documentID string) (string, error) {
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
	if err != nil {
		switch {
		case errors.Is(err, flowdoc.ErrNotFound):
			return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrNotFound, err)
		case errors.Is(err, flowdoc.ErrForbidden), errors.Is(err, flowdoc.ErrNotTree):
			return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrForbidden, err)
		default:
			return "", fmt.Errorf("document metadata: %w: %w", proxy.ErrUpstream, err)
		}
	}

	grant, err := authorizer.TreeGrant(ctx, identity, metadata)
	if err != nil {
		return "", fmt.Errorf("authorize tree: %w: %w", proxy.ErrForbidden, err)
	}
	minted, _, err := issuer.Sign(identity, token.Scope{
		Bucket:     grant.Bucket,
		Prefix:     grant.Prefix,
		Role:       grant.Role,
		DocumentID: documentID,
		TreeGrants: []token.TreeGrant{grant},
	})
	if err != nil {
		return "", fmt.Errorf("mint tree api token: %w", err)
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
