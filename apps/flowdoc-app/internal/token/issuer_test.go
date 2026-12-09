package token

import (
	"crypto/ed25519"
	"crypto/rand"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const testTTL = 5 * time.Minute

// newTestIssuer returns an issuer with a fresh key plus the matching public
// key, so tests can verify signed tokens exactly like the Node server does.
func newTestIssuer(t *testing.T) (*Issuer, ed25519.PublicKey) {
	t.Helper()
	publicKey, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ed25519.GenerateKey error = %v, want nil", err)
	}
	issuer, err := NewIssuer(privateKey, "https://flowdoc.test", "flowdoc", testTTL)
	if err != nil {
		t.Fatalf("NewIssuer error = %v, want nil", err)
	}
	return issuer, publicKey
}

func TestSignAndVerify(t *testing.T) {
	issuer, publicKey := newTestIssuer(t)

	// One second of grace at the window start: NumericDate floors claims to
	// whole seconds, so a claim can sit up to one second before sign time.
	before := time.Now().Add(-time.Second)
	signed, expiresAt, err := issuer.Sign(
		Identity{ID: "u1", Name: "Ada", Color: "#2563eb"},
		Scope{Bucket: "default", Prefix: "", Role: RoleEditor, DocumentID: "doc-1"},
	)
	after := time.Now()
	if err != nil {
		t.Fatalf("Sign error = %v, want nil", err)
	}
	if signed == "" {
		t.Fatal("Sign returned an empty token")
	}

	// The returned expiry is the token's exp, within NumericDate's second.
	if expiresAt.Before(before.Add(testTTL)) || expiresAt.After(after.Add(testTTL)) {
		t.Errorf("Sign expiry = %v, want within [%v, %v]", expiresAt, before.Add(testTTL), after.Add(testTTL))
	}

	// Verify like the collaboration server does: EdDSA only, fixed issuer
	// and audience, and required registered claims.
	claims := &Claims{}
	parsed, err := jwt.ParseWithClaims(
		signed,
		claims,
		func(*jwt.Token) (any, error) { return publicKey, nil },
		jwt.WithValidMethods([]string{"EdDSA"}),
		jwt.WithIssuer("https://flowdoc.test"),
		jwt.WithAudience("flowdoc"),
		jwt.WithExpirationRequired(),
		jwt.WithNotBeforeRequired(),
		jwt.WithIssuedAt(),
	)
	if err != nil {
		t.Fatalf("ParseWithClaims error = %v, want nil", err)
	}
	if !parsed.Valid {
		t.Fatal("parsed token is invalid")
	}

	// The header must carry a non-empty kid matching the JWKS entry.
	kid, ok := parsed.Header["kid"].(string)
	if !ok || kid == "" {
		t.Fatalf("token header kid = %v, want a non-empty string", parsed.Header["kid"])
	}
	if kid != issuer.KeyID() {
		t.Errorf("token header kid = %q, want %q", kid, issuer.KeyID())
	}

	// Identity and scope claims, exactly as auth-jwt.ts reads them.
	if claims.Subject != "u1" {
		t.Errorf("sub = %q, want %q", claims.Subject, "u1")
	}
	if claims.Name != "Ada" {
		t.Errorf("name = %q, want %q", claims.Name, "Ada")
	}
	if claims.Color != "#2563eb" {
		t.Errorf("color = %q, want %q", claims.Color, "#2563eb")
	}
	if claims.Bucket != "default" {
		t.Errorf("bucket = %q, want %q", claims.Bucket, "default")
	}
	// prefix is signed even when empty: the server requires the claim.
	if claims.Prefix != "" {
		t.Errorf("prefix = %q, want %q", claims.Prefix, "")
	}
	if claims.Role != RoleEditor {
		t.Errorf("role = %q, want %q", claims.Role, RoleEditor)
	}
	if claims.Doc != "doc-1" {
		t.Errorf("doc = %q, want %q", claims.Doc, "doc-1")
	}

	// Registered claims. jose validates iss and aud; assert them anyway so
	// the payload contract is pinned by this test alone.
	if claims.Issuer != "https://flowdoc.test" {
		t.Errorf("iss = %q, want %q", claims.Issuer, "https://flowdoc.test")
	}
	if len(claims.Audience) != 1 || claims.Audience[0] != "flowdoc" {
		t.Errorf("aud = %v, want [flowdoc]", claims.Audience)
	}

	// iat and nbf are the signing instant; exp is one TTL later.
	if claims.IssuedAt == nil {
		t.Fatal("iat claim is missing")
	}
	if claims.NotBefore == nil {
		t.Fatal("nbf claim is missing")
	}
	if !claims.IssuedAt.Time.Equal(claims.NotBefore.Time) {
		t.Errorf("iat = %v, nbf = %v, want equal", claims.IssuedAt.Time, claims.NotBefore.Time)
	}
	if issued := claims.IssuedAt.Time; issued.Before(before) || issued.After(after) {
		t.Errorf("iat = %v, want within [%v, %v]", issued, before, after)
	}
	if claims.ExpiresAt == nil {
		t.Fatal("exp claim is missing")
	}
	if d := claims.ExpiresAt.Sub(claims.IssuedAt.Time); d < testTTL-time.Second || d > testTTL+time.Second {
		t.Errorf("exp - iat = %v, want ≈ %v", d, testTTL)
	}
	if d := expiresAt.Sub(claims.ExpiresAt.Time); d < -time.Second || d > time.Second {
		t.Errorf("Sign expiry vs exp claim differ by %v, want < 1s", d)
	}
}

func TestSignRejectsEmptyIdentity(t *testing.T) {
	issuer, _ := newTestIssuer(t)

	identities := map[string]Identity{
		"missing id":          {Name: "Ada"},
		"missing name":        {ID: "u1"},
		"blank id":            {ID: "   ", Name: "Ada"},
		"blank name":          {ID: "u1", Name: "  "},
		"id over 200 bytes":   {ID: strings.Repeat("u", 201), Name: "Ada"},
		"name over 200 bytes": {ID: "u1", Name: strings.Repeat("n", 201)},
		// JavaScript trim() strips U+FEFF, so a BOM-only identity is empty
		// to the verifier even though strings.TrimSpace keeps it.
		"only BOM id":                   {ID: "\uFEFF", Name: "Ada"},
		"only BOM name":                 {ID: "u1", Name: "\uFEFF"},
		"only JavaScript whitespace id": {ID: "\uFEFF\u00A0\u2028", Name: "Ada"},
	}
	for name, identity := range identities {
		t.Run(name, func(t *testing.T) {
			signed, expiresAt, err := issuer.Sign(identity, Scope{Bucket: "default", Role: RoleEditor})
			if err == nil {
				t.Error("Sign error = nil, want an error")
			}
			if signed != "" {
				t.Errorf("Sign returned a token alongside the error")
			}
			if !expiresAt.IsZero() {
				t.Errorf("Sign returned an expiry alongside the error")
			}
		})
	}
}

func TestSignTrimsIdentityLikeJavaScript(t *testing.T) {
	issuer, publicKey := newTestIssuer(t)

	cases := []struct {
		name     string
		identity Identity
		wantID   string
		wantName string
	}{
		{
			name:     "space padding",
			identity: Identity{ID: " u1 ", Name: " Ada "},
			wantID:   "u1",
			wantName: "Ada",
		},
		{
			name:     "no-break space padding",
			identity: Identity{ID: "\u00A0u1\u00A0", Name: "\u00A0Ada\u00A0"},
			wantID:   "u1",
			wantName: "Ada",
		},
		{
			name:     "byte order mark padding",
			identity: Identity{ID: "\uFEFFu1\uFEFF", Name: "\uFEFFAda\uFEFF"},
			wantID:   "u1",
			wantName: "Ada",
		},
		{
			name:     "mixed JavaScript whitespace padding",
			identity: Identity{ID: "\uFEFF\u00A0\u3000u1\u2028\u2003", Name: "\u1680Ada\u205F\u2029"},
			wantID:   "u1",
			wantName: "Ada",
		},
		{
			// U+0085 is whitespace to Go's strings.TrimSpace but not to
			// JavaScript trim(): the verifier keeps it, so it is signed
			// as-is rather than stripped here.
			name:     "next line padding is kept",
			identity: Identity{ID: "\u0085u1\u0085", Name: "\u0085Ada\u0085"},
			wantID:   "\u0085u1\u0085",
			wantName: "\u0085Ada\u0085",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			signed, _, err := issuer.Sign(tc.identity, Scope{Bucket: "default", Role: RoleEditor})
			if err != nil {
				t.Fatalf("Sign error = %v, want nil", err)
			}

			claims := &Claims{}
			parsed, err := jwt.ParseWithClaims(
				signed,
				claims,
				func(*jwt.Token) (any, error) { return publicKey, nil },
				jwt.WithValidMethods([]string{"EdDSA"}),
			)
			if err != nil {
				t.Fatalf("ParseWithClaims error = %v, want nil", err)
			}
			if !parsed.Valid {
				t.Fatal("parsed token is invalid")
			}
			if claims.Subject != tc.wantID {
				t.Errorf("sub = %q, want %q", claims.Subject, tc.wantID)
			}
			if claims.Name != tc.wantName {
				t.Errorf("name = %q, want %q", claims.Name, tc.wantName)
			}
		})
	}
}

func TestSignRejectsInvalidUTF8(t *testing.T) {
	issuer, _ := newTestIssuer(t)

	// A lone 0xff byte is never valid UTF-8. The long prefix is 1023 raw
	// bytes, so it passes every pre-existing check, but encoding/json
	// replaces each bad byte with the 3-byte U+FFFD: the claim the server
	// decodes is 1027 bytes, past the 1024-byte limit Node enforces after
	// normalization, so the token would be rejected there.
	invalid := "\xff"
	expandingPrefix := strings.Repeat("a", 1019) + "/" + invalid + invalid + "/"

	cases := []struct {
		name     string
		identity Identity
		scope    Scope
	}{
		{"id", Identity{ID: "u" + invalid + "1", Name: "Ada"}, Scope{Bucket: "default", Role: RoleEditor}},
		{"name", Identity{ID: "u1", Name: "Ada" + invalid}, Scope{Bucket: "default", Role: RoleEditor}},
		{"color", Identity{ID: "u1", Name: "Ada", Color: "#2563eb" + invalid}, Scope{Bucket: "default", Role: RoleEditor}},
		{"prefix", Identity{ID: "u1", Name: "Ada"}, Scope{Bucket: "default", Role: RoleEditor, Prefix: "contracts" + invalid + "/"}},
		{"document id", Identity{ID: "u1", Name: "Ada"}, Scope{Bucket: "default", Role: RoleEditor, DocumentID: "doc-1" + invalid}},
		{"prefix that would expand past the byte limit", Identity{ID: "u1", Name: "Ada"}, Scope{Bucket: "default", Role: RoleEditor, Prefix: expandingPrefix}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			signed, expiresAt, err := issuer.Sign(tc.identity, tc.scope)
			if err == nil {
				t.Error("Sign error = nil, want an error")
			}
			if signed != "" {
				t.Error("Sign returned a token alongside the error")
			}
			if !expiresAt.IsZero() {
				t.Error("Sign returned an expiry alongside the error")
			}
		})
	}
}

func TestSignRejectsInvalidScope(t *testing.T) {
	issuer, _ := newTestIssuer(t)

	scopes := map[string]Scope{
		"empty bucket":                  {Role: RoleEditor},
		"malformed bucket":              {Bucket: "Not Valid", Role: RoleEditor},
		"bucket too short":              {Bucket: "ab", Role: RoleEditor},
		"missing role":                  {Bucket: "default"},
		"invalid role":                  {Bucket: "default", Role: "root"},
		"prefix without trailing slash": {Bucket: "default", Role: RoleEditor, Prefix: "contracts"},
		"prefix with leading slash":     {Bucket: "default", Role: RoleEditor, Prefix: "/contracts/"},
		"prefix with empty segment":     {Bucket: "default", Role: RoleEditor, Prefix: "contracts//v2/"},
		"prefix with dot segment":       {Bucket: "default", Role: RoleEditor, Prefix: "contracts/../secret/"},
		"document id over 200 bytes":    {Bucket: "default", Role: RoleEditor, DocumentID: strings.Repeat("d", 201)},
	}
	for name, scope := range scopes {
		t.Run(name, func(t *testing.T) {
			signed, expiresAt, err := issuer.Sign(Identity{ID: "u1", Name: "Ada"}, scope)
			if err == nil {
				t.Error("Sign error = nil, want an error")
			}
			if signed != "" {
				t.Errorf("Sign returned a token alongside the error")
			}
			if !expiresAt.IsZero() {
				t.Errorf("Sign returned an expiry alongside the error")
			}
		})
	}
}

func TestSignOmitsOptionalClaims(t *testing.T) {
	issuer, publicKey := newTestIssuer(t)

	// A bucket-wide API scope: no prefix, document, or color. Every omitted
	// optional claim must be absent, not an empty string: the server rejects
	// doc === "" and includes color in the actor only when present.
	signed, _, err := issuer.Sign(
		Identity{ID: "u1", Name: "Ada"},
		Scope{Bucket: "default", Prefix: "contracts/", Role: RoleViewer},
	)
	if err != nil {
		t.Fatalf("Sign error = %v, want nil", err)
	}

	claims := &Claims{}
	parsed, err := jwt.ParseWithClaims(
		signed,
		claims,
		func(*jwt.Token) (any, error) { return publicKey, nil },
		jwt.WithValidMethods([]string{"EdDSA"}),
	)
	if err != nil {
		t.Fatalf("ParseWithClaims error = %v, want nil", err)
	}
	if !parsed.Valid {
		t.Fatal("parsed token is invalid")
	}
	if claims.Doc != "" {
		t.Errorf("doc = %q, want omitted", claims.Doc)
	}
	if claims.Color != "" {
		t.Errorf("color = %q, want omitted", claims.Color)
	}
	if claims.Prefix != "contracts/" {
		t.Errorf("prefix = %q, want %q", claims.Prefix, "contracts/")
	}

	// The raw payload must not contain the omitted claim names at all.
	parts := strings.Split(signed, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d parts, want 3", len(parts))
	}
	payload, err := (&jwt.Parser{}).DecodeSegment(parts[1])
	if err != nil {
		t.Fatalf("decode payload error = %v, want nil", err)
	}
	for _, claim := range []string{`"doc"`, `"color"`, `"treeGrants"`} {
		if strings.Contains(string(payload), claim) {
			t.Errorf("token payload contains %s, want it omitted", claim)
		}
	}
}

func TestSignCarriesCanonicalTreeGrants(t *testing.T) {
	issuer, publicKey := newTestIssuer(t)
	treeID := "123e4567-e89b-42d3-a456-426614174000"

	signed, _, err := issuer.Sign(
		Identity{ID: "u1", Name: "Ada"},
		Scope{
			Bucket: "default", Prefix: "", Role: RoleOwner, DocumentID: treeID,
			TreeGrants: []TreeGrant{{
				TreeID: treeID, Bucket: "default", Prefix: "", Role: RoleOwner,
			}},
		},
	)
	if err != nil {
		t.Fatalf("Sign error = %v, want nil", err)
	}

	claims := &Claims{}
	parsed, err := jwt.ParseWithClaims(
		signed,
		claims,
		func(*jwt.Token) (any, error) { return publicKey, nil },
		jwt.WithValidMethods([]string{"EdDSA"}),
	)
	if err != nil {
		t.Fatalf("ParseWithClaims error = %v, want nil", err)
	}
	if !parsed.Valid {
		t.Fatal("parsed token is invalid")
	}
	if len(claims.TreeGrants) != 1 {
		t.Fatalf("treeGrants = %+v, want one grant", claims.TreeGrants)
	}
	grant := claims.TreeGrants[0]
	want := TreeGrant{TreeID: treeID, Bucket: "default", Prefix: "", Role: RoleOwner}
	if grant != want {
		t.Errorf("treeGrants[0] = %+v, want %+v", grant, want)
	}

	// The wire payload uses the canonical camelCase keys and never
	// carries the removed templateRoles claim.
	parts := strings.Split(signed, ".")
	payload, err := (&jwt.Parser{}).DecodeSegment(parts[1])
	if err != nil {
		t.Fatalf("decode payload error = %v, want nil", err)
	}
	for _, wantKey := range []string{`"treeGrants"`, `"treeId"`, `"bucket"`, `"prefix"`, `"role"`} {
		if !strings.Contains(string(payload), wantKey) {
			t.Errorf("payload = %s, want %s", payload, wantKey)
		}
	}
	if strings.Contains(string(payload), "templateRoles") {
		t.Errorf("payload = %s, want templateRoles gone", payload)
	}
}

func TestSignRejectsInvalidTreeGrants(t *testing.T) {
	issuer, _ := newTestIssuer(t)
	treeID := "123e4567-e89b-42d3-a456-426614174000"
	for name, grant := range map[string]TreeGrant{
		"malformed tree id": {TreeID: "doc-1", Bucket: "default", Prefix: "", Role: RoleEditor},
		"malformed bucket":  {TreeID: treeID, Bucket: "Default", Prefix: "", Role: RoleEditor},
		"bad prefix":        {TreeID: treeID, Bucket: "default", Prefix: "trees", Role: RoleEditor},
		"invalid role":      {TreeID: treeID, Bucket: "default", Prefix: "", Role: "root"},
	} {
		t.Run(name, func(t *testing.T) {
			signed, expiresAt, err := issuer.Sign(
				Identity{ID: "u1", Name: "Ada"},
				Scope{Bucket: "default", Role: RoleEditor, TreeGrants: []TreeGrant{grant}},
			)
			if err == nil {
				t.Error("Sign error = nil, want an error")
			}
			if signed != "" || !expiresAt.IsZero() {
				t.Error("Sign returned a token or expiry alongside the error")
			}
		})
	}
}
