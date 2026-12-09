package token

import (
	"errors"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/golang-jwt/jwt/v5"
)

// Document roles a token may carry, ordered from least to most privileged.
// The set mirrors DOCUMENT_ROLES in packages/server/src/auth-types.ts; the
// server rejects any other role.
const (
	RoleViewer    = "viewer"
	RoleCommenter = "commenter"
	RoleEditor    = "editor"
	RoleReviewer  = "reviewer"
	RoleOwner     = "owner"
)

// Claim length limits, mirroring what auth-jwt.ts enforces on the verifier
// side. Lengths are in bytes, which is at least as strict as the server's
// UTF-16 code unit counts, so anything signed here passes verification.
const (
	maxIdentityLength   = 200 // sub and name
	maxDocumentIDLength = 200 // doc
	maxColorLength      = 50  // color
	maxPrefixBytes      = 1024
	// maxTreeGrants mirrors TREE_GRANT_LIMITS.grants in
	// packages/server/src/tree/claims.ts. The BFF mints at most one
	// tree-wide grant per token; the limit leaves room for host
	// deployments that add sibling grants.
	maxTreeGrants = 8
)

var validRoles = []string{RoleViewer, RoleCommenter, RoleEditor, RoleReviewer, RoleOwner}

// bucketRegexp mirrors BUCKET_RE in packages/server/src/scope.ts.
var bucketRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)

// treeIDRegexp mirrors the UUID shape the server's parseTreeGrants
// enforces for treeId: the 8-4-4-4-12 layout with an RFC 4122 version
// in [1-5] and variant in [89ab], case-insensitively.
var treeIDRegexp = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

// TreeGrant is one canonical tree access grant. The BFF only mints
// tree-wide grants: no nodeId or documentId binding is present, so the
// grant applies to the whole tree. The server's parser rejects a
// scoped owner, and there is deliberately no field here to express a
// section binding.
type TreeGrant struct {
	TreeID string `json:"treeId"`
	Bucket string `json:"bucket"`
	Prefix string `json:"prefix"`
	Role   string `json:"role"`
}

// Identity is the authenticated user a token is issued for. Email rides
// along for the BFF's own use; only ID, Name, and Color are signed.
type Identity struct {
	ID    string
	Name  string
	Email string
	Color string
}

// Scope is the access a token grants: one bucket, an optional folder
// boundary prefix ("" means the whole bucket), a role that applies to every
// document in that scope, an optional single document the token narrows
// to, and optional canonical tree grants. Tree access comes only from
// TreeGrants; the top-level Role is never inherited by a tree.
type Scope struct {
	Bucket     string
	Prefix     string
	Role       string
	DocumentID string
	TreeGrants []TreeGrant
}

// Claims is the FlowDoc access-token payload. The field names and JSON keys
// are the wire contract enforced by packages/server/src/auth-jwt.ts; do not
// rename or repurpose them. Optional claims are omitted rather than signed
// empty: the server rejects an empty doc and treats an absent prefix
// boundary as absent, never as a wildcard.
type Claims struct {
	jwt.RegisteredClaims
	Name       string      `json:"name"`
	Color      string      `json:"color,omitempty"`
	Bucket     string      `json:"bucket"`
	Prefix     string      `json:"prefix"`
	Role       string      `json:"role"`
	Doc        string      `json:"doc,omitempty"`
	TreeGrants []TreeGrant `json:"treeGrants,omitempty"`
}

// validateIdentity normalizes the identity for signing: ID and Name are
// trimmed exactly like the verifier's String.prototype.trim(), because the
// BFF's view must match the identity the server enforces. Anything the
// server would reject fails here instead, so a bug surfaces at signing time
// rather than as an opaque editor outage.
func validateIdentity(identity Identity) (Identity, error) {
	// Invalid UTF-8 is refused before anything else: encoding/json would
	// replace each bad byte with U+FFFD, so the claim the server decodes
	// could differ from what was validated here and slip past the length
	// limits checked below.
	if !utf8.ValidString(identity.ID) {
		return Identity{}, errors.New("identity: id must be valid UTF-8")
	}
	if !utf8.ValidString(identity.Name) {
		return Identity{}, errors.New("identity: name must be valid UTF-8")
	}
	if identity.Color != "" && !utf8.ValidString(identity.Color) {
		return Identity{}, errors.New("identity: color must be valid UTF-8")
	}
	identity.ID = TrimJavaScript(identity.ID)
	identity.Name = TrimJavaScript(identity.Name)
	switch {
	case identity.ID == "":
		return Identity{}, errors.New("identity: id must not be empty")
	case len(identity.ID) > maxIdentityLength:
		return Identity{}, errors.New("identity: id exceeds 200 bytes")
	case identity.Name == "":
		return Identity{}, errors.New("identity: name must not be empty")
	case len(identity.Name) > maxIdentityLength:
		return Identity{}, errors.New("identity: name exceeds 200 bytes")
	case len(identity.Color) > maxColorLength:
		return Identity{}, errors.New("identity: color exceeds 50 bytes")
	}
	return identity, nil
}

// isJavaScriptWhitespace reports whether r is removed by JavaScript's
// String.prototype.trim(): the union of the ECMAScript WhiteSpace and
// LineTerminator sets, which is what auth-jwt.ts applies to sub and name.
// It deliberately differs from Go's unicode.IsSpace: that strips U+0085
// (NEXT LINE), which JavaScript keeps, and does not strip U+FEFF (ZERO WIDTH
// NO-BREAK SPACE), which JavaScript removes.
func isJavaScriptWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ',
		'\u00A0', '\u1680', '\u2028', '\u2029', '\u202F', '\u205F', '\u3000', '\uFEFF':
		return true
	default:
		return r >= '\u2000' && r <= '\u200A'
	}
}

// TrimJavaScript trims s the way String.prototype.trim() does, so the login
// checks and signed identity agree with the server: auth-jwt.ts trims sub and
// name the same way and rejects an empty result.
func TrimJavaScript(s string) string {
	return strings.TrimFunc(s, isJavaScriptWhitespace)
}

// validateScope checks a scope against the same rules the server applies to
// the signed claims: validateBucketName and validateTokenPrefix in
// packages/server/src/scope.ts, the DOCUMENT_ROLES set, and the doc length
// limit. Prefixes come from this BFF's own authorizer and are ASCII paths,
// so the server's NFC normalization is not repeated here; the byte-length
// limit is at least as strict as the server's. The bucket regexp is
// ASCII-only and the role must match a fixed set, so neither can smuggle
// invalid UTF-8 into a claim.
func validateScope(scope Scope) (Scope, error) {
	if !bucketRegexp.MatchString(scope.Bucket) {
		return Scope{}, errors.New("scope: bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric")
	}
	if !isValidRole(scope.Role) {
		return Scope{}, errors.New("scope: role must be one of viewer, commenter, editor, reviewer, owner")
	}
	// Invalid UTF-8 is refused before the byte-length check inside
	// validatePrefix: encoding/json would expand each bad byte to the
	// 3-byte U+FFFD, so a prefix that fits 1024 bytes here could decode
	// past the server's limit and be rejected.
	if !utf8.ValidString(scope.Prefix) {
		return Scope{}, errors.New("scope: prefix must be valid UTF-8")
	}
	if err := validatePrefix(scope.Prefix); err != nil {
		return Scope{}, err
	}
	if scope.DocumentID != "" {
		if !utf8.ValidString(scope.DocumentID) {
			return Scope{}, errors.New("scope: document id must be valid UTF-8")
		}
		if len(scope.DocumentID) > maxDocumentIDLength {
			return Scope{}, errors.New("scope: document id exceeds 200 bytes")
		}
	}
	if err := validateTreeGrants(scope.TreeGrants); err != nil {
		return Scope{}, err
	}
	return scope, nil
}

// validateTreeGrants mirrors the tree-wide subset of parseTreeGrants in
// packages/server/src/tree/claims.ts: at most eight grants, distinct
// UUID tree ids, a valid bucket and folder-boundary prefix, and a known
// document role. The BFF has no field for nodeId/documentId, so it can
// never mint a section binding or a scoped owner; the server would
// reject either, and the type makes both unrepresentable here.
func validateTreeGrants(grants []TreeGrant) error {
	if len(grants) > maxTreeGrants {
		return errors.New("scope: treeGrants must contain at most 8 grants")
	}
	seen := make(map[string]struct{}, len(grants))
	for _, grant := range grants {
		if !treeIDRegexp.MatchString(grant.TreeID) {
			return errors.New("scope: tree grant treeId must be a UUID")
		}
		if !bucketRegexp.MatchString(grant.Bucket) {
			return errors.New("scope: tree grant bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric")
		}
		if !isValidRole(grant.Role) {
			return errors.New("scope: tree grant role must be one of viewer, commenter, editor, reviewer, owner")
		}
		if !utf8.ValidString(grant.Prefix) {
			return errors.New("scope: tree grant prefix must be valid UTF-8")
		}
		if err := validatePrefix(grant.Prefix); err != nil {
			return err
		}
		if _, duplicate := seen[grant.TreeID]; duplicate {
			return errors.New("scope: tree grants must name distinct trees")
		}
		seen[grant.TreeID] = struct{}{}
	}
	return nil
}

// validatePrefix enforces that a prefix is a folder boundary: either the
// whole bucket (""), or a path that ends in "/" with no leading "/", no
// control characters, and no empty, ".", or ".." segments.
func validatePrefix(prefix string) error {
	if prefix == "" {
		return nil
	}
	if strings.HasPrefix(prefix, "/") {
		return errors.New("scope: prefix must not start with /")
	}
	if !strings.HasSuffix(prefix, "/") {
		return errors.New("scope: prefix must end in /")
	}
	if len(prefix) > maxPrefixBytes {
		return errors.New("scope: prefix exceeds 1024 bytes")
	}
	if containsControlCharacter(prefix) {
		return errors.New("scope: prefix must not contain control characters")
	}
	for _, segment := range strings.Split(strings.TrimSuffix(prefix, "/"), "/") {
		switch segment {
		case "", ".", "..":
			return errors.New("scope: prefix must not contain empty, '.', or '..' segments")
		}
	}
	return nil
}

// containsControlCharacter reports whether s holds any C0, DEL, or C1
// control character, mirroring the CONTROL_RE check in
// packages/server/src/scope.ts. It decodes runes rather than bytes so
// multi-byte characters with control-looking continuation bytes are not
// misjudged; invalid UTF-8 is left alone because encoding/json replaces it
// with U+FFFD on both sides of the wire.
func containsControlCharacter(s string) bool {
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return true
		}
	}
	return false
}

func isValidRole(role string) bool {
	for _, valid := range validRoles {
		if role == valid {
			return true
		}
	}
	return false
}
