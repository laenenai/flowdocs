// The authorizer decides what a collaboration token may grant: given
// the session's identity and the document the browser wants to open, it
// returns the scope the token is signed with. This file owns the demo
// implementation for the showcase stack — every logged-in user gets the
// same configured bucket and role; a real deployment swaps in a host
// authorization service that answers per user and per document.

package auth

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/flowdoc"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// bucketRegexp mirrors BUCKET_RE in packages/server/src/scope.ts, the
// same pattern internal/token enforces when signing: 3-63 lowercase
// letters, digits, or hyphens, starting and ending with an alphanumeric.
// It is validated at construction so a misconfigured bucket fails at
// startup instead of at the first signed token.
var bucketRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)

// validDemoRoles is the fixed role set the collaboration server accepts,
// mirroring DOCUMENT_ROLES in packages/server/src/auth-types.ts. The
// token package signs these same roles.
var validDemoRoles = []string{token.RoleViewer, token.RoleCommenter, token.RoleEditor, token.RoleReviewer, token.RoleOwner}

// Authorizer decides the scope a FlowDoc token is minted for. The
// collaboration endpoint asks it once a session is proven live, then
// signs whatever scope it returns; an error means no token, which the
// endpoint answers as a refusal, not as a broken request.
type Authorizer interface {
	// ScopeFor returns the scope a token for documentID is signed with,
	// for the identity of the live session. A missing or malformed
	// document ID returns an error: the token layer would reject an
	// unusable doc claim anyway, so the refusal happens before anything
	// is signed.
	ScopeFor(ctx context.Context, identity token.Identity, documentID string) (token.Scope, error)
}

// DemoAuthorizer is the showcase's Authorizer. It has no per-document
// state and consults no external service — the point of the demo is the
// wiring, not the policy.
type DemoAuthorizer struct {
	bucket string
	role   string
}

// Compile-time proof that the demo authorizer satisfies the interface
// the collaboration endpoint depends on.
var _ Authorizer = (*DemoAuthorizer)(nil)

// NewDemoAuthorizer returns a demo authorizer granting the configured
// bucket and role. Both are validated here, so an invalid combination
// fails at construction — the stack refuses to boot with a token
// configuration no signer would ever accept.
func NewDemoAuthorizer(bucket, role string) (*DemoAuthorizer, error) {
	bucket = strings.TrimSpace(bucket)
	if !bucketRegexp.MatchString(bucket) {
		return nil, errors.New("authorizer: bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric")
	}
	if !slices.Contains(validDemoRoles, role) {
		return nil, fmt.Errorf("authorizer: role must be one of %s", strings.Join(validDemoRoles, ", "))
	}
	return &DemoAuthorizer{bucket: bucket, role: role}, nil
}

// ScopeFor returns the demo scope: the configured bucket, no folder
// boundary, the configured role, and the document the token is narrowed
// to. The identity is accepted but ignored — the demo grants every
// authenticated user the same access; a real authorizer would decide per
// user. The document ID must be a UUID the FlowDoc API accepts, because
// the token's doc claim is exactly what the collaboration server
// compares against the document the browser tries to open.
func (a *DemoAuthorizer) ScopeFor(_ context.Context, _ token.Identity, documentID string) (token.Scope, error) {
	if !flowdoc.ValidDocumentID(documentID) {
		return token.Scope{}, errors.New("authorizer: document id must be a UUID")
	}
	return token.Scope{
		Bucket:     a.bucket,
		Prefix:     "",
		Role:       a.role,
		DocumentID: documentID,
	}, nil
}
