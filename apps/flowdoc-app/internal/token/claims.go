package token

import (
	"errors"
	"regexp"
	"strings"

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
	maxIdentityLength    = 200 // sub and name
	maxDocumentIDLength  = 200 // doc
	maxColorLength       = 50  // color
	maxPrefixBytes       = 1024
	maxTemplateTemplates = 20
	maxTemplateRoles     = 32
)

var validRoles = []string{RoleViewer, RoleCommenter, RoleEditor, RoleReviewer, RoleOwner}

// bucketRegexp mirrors BUCKET_RE in packages/server/src/scope.ts.
var bucketRegexp = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)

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
// document in that scope, and an optional single document the token
// narrows to.
type Scope struct {
	Bucket     string
	Prefix     string
	Role       string
	DocumentID string
}

// Claims is the FlowDoc access-token payload. The field names and JSON keys
// are the wire contract enforced by packages/server/src/auth-jwt.ts; do not
// rename or repurpose them. Optional claims are omitted rather than signed
// empty: the server rejects an empty doc and treats an absent prefix
// boundary as absent, never as a wildcard.
type Claims struct {
	jwt.RegisteredClaims
	Name          string              `json:"name"`
	Color         string              `json:"color,omitempty"`
	Bucket        string              `json:"bucket"`
	Prefix        string              `json:"prefix"`
	Role          string              `json:"role"`
	Doc           string              `json:"doc,omitempty"`
	TemplateRoles map[string][]string `json:"templateRoles,omitempty"`
}

// validateIdentity normalizes the identity for signing: ID and Name are
// trimmed, because the server trims them too and the BFF's view must match
// the identity the server enforces. Anything the server would reject fails
// here instead, so a bug surfaces at signing time rather than as an opaque
// editor outage.
func validateIdentity(identity Identity) (Identity, error) {
	identity.ID = strings.TrimSpace(identity.ID)
	identity.Name = strings.TrimSpace(identity.Name)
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

// validateScope checks a scope against the same rules the server applies to
// the signed claims: validateBucketName and validateTokenPrefix in
// packages/server/src/scope.ts, the DOCUMENT_ROLES set, and the doc length
// limit. Prefixes come from this BFF's own authorizer and are ASCII paths,
// so the server's NFC normalization is not repeated here; the byte-length
// limit is at least as strict as the server's.
func validateScope(scope Scope) (Scope, error) {
	if !bucketRegexp.MatchString(scope.Bucket) {
		return Scope{}, errors.New("scope: bucket must be 3-63 lowercase letters, digits, or hyphens and start and end with an alphanumeric")
	}
	if !isValidRole(scope.Role) {
		return Scope{}, errors.New("scope: role must be one of viewer, commenter, editor, reviewer, owner")
	}
	if err := validatePrefix(scope.Prefix); err != nil {
		return Scope{}, err
	}
	if scope.DocumentID != "" && len(scope.DocumentID) > maxDocumentIDLength {
		return Scope{}, errors.New("scope: document id exceeds 200 bytes")
	}
	return scope, nil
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
