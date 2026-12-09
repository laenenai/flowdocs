// The authorizer decides what a collaboration token may grant: given the
// session's identity and the tree metadata the API returned, it returns the
// canonical tree grant the token is signed with. This file owns the demo
// implementation for the showcase stack — every logged-in user gets the same
// configured bucket and role; a real deployment swaps in a host authorization
// service that answers per user and per tree.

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

// TreeAuthorizer decides the tree grant a FlowDoc token is minted for,
// once the API has verified what the requested document resolves to.
// The collaboration endpoint asks it only after a successful metadata
// check; an error means no token, which the endpoint answers as a
// refusal, not as a broken request.
type TreeAuthorizer interface {
	// TreeGrant returns the canonical tree-wide grant for metadata. A
	// non-tree, an out-of-scope tree, or an unusable tree id returns an
	// error: the token layer would reject an unusable grant anyway, so
	// the refusal happens before anything is signed.
	TreeGrant(ctx context.Context, identity token.Identity, metadata flowdoc.TreeMetadata) (token.TreeGrant, error)
}

// DemoTreeAuthorizer is the showcase's TreeAuthorizer. It has no
// per-document state and consults no external service — the point of
// the demo is the wiring, not the policy.
type DemoTreeAuthorizer struct {
	bucket string
	prefix string
	role   string
}

// Compile-time proof that the demo authorizer satisfies the interface
// the collaboration endpoint depends on.
var _ TreeAuthorizer = (*DemoTreeAuthorizer)(nil)

// NewDemoTreeAuthorizer returns a demo authorizer granting the
// configured bucket and role. Both are validated here, so an invalid
// combination fails at construction — the stack refuses to boot with a
// token configuration no signer would ever accept. The demo prefix is
// the whole bucket.
func NewDemoTreeAuthorizer(bucket, role string) (*DemoTreeAuthorizer, error) {
	bucket = strings.TrimSpace(bucket)
	if !bucketRegexp.MatchString(bucket) {
		return nil, errors.New("authorizer: bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric")
	}
	if !slices.Contains(validDemoRoles, role) {
		return nil, fmt.Errorf("authorizer: role must be one of %s", strings.Join(validDemoRoles, ", "))
	}
	return &DemoTreeAuthorizer{bucket: bucket, prefix: "", role: role}, nil
}

// TreeGrant returns the demo grant: the verified tree, the configured
// bucket, the whole-bucket prefix, and the configured role. The
// identity is accepted but ignored — the demo grants every
// authenticated user the same access; a real authorizer would decide
// per user and per tree.
func (a *DemoTreeAuthorizer) TreeGrant(_ context.Context, _ token.Identity, metadata flowdoc.TreeMetadata) (token.TreeGrant, error) {
	if metadata.Kind != "tree" {
		return token.TreeGrant{}, errors.New("authorizer: metadata is not a tree")
	}
	if !flowdoc.ValidDocumentID(metadata.ID) {
		return token.TreeGrant{}, errors.New("authorizer: tree id must be a UUID")
	}
	if metadata.Bucket != a.bucket {
		return token.TreeGrant{}, errors.New("authorizer: tree is outside the configured bucket")
	}
	if metadata.Key == "" || strings.HasPrefix(metadata.Key, "/") || !strings.HasPrefix(metadata.Key, a.prefix) {
		return token.TreeGrant{}, errors.New("authorizer: tree key is outside the configured prefix")
	}
	return token.TreeGrant{
		TreeID: metadata.ID,
		Bucket: metadata.Bucket,
		Prefix: a.prefix,
		Role:   a.role,
	}, nil
}
