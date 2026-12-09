package token

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// keyIDLength is the number of sha256 bytes (base64url-encoded) that identify
// the signing key in the token header and JWKS. Eight bytes give collision
// resistance far beyond any realistic key rotation while staying short.
const keyIDLength = 8

// Issuer signs short-lived FlowDoc access tokens with an Ed25519 key and
// publishes the matching JWKS. The private key never leaves the process;
// only the public key is exposed through the JWKS.
type Issuer struct {
	privateKey ed25519.PrivateKey
	publicKey  ed25519.PublicKey
	issuer     string
	audience   string
	ttl        time.Duration
	keyID      string
	now        func() time.Time
}

// NewIssuer returns an issuer that signs tokens as issuer for audience,
// expiring after ttl. The key must be an Ed25519 private key; issuer and
// audience must be non-empty because the server's verifier pins both.
func NewIssuer(privateKey ed25519.PrivateKey, issuer, audience string, ttl time.Duration) (*Issuer, error) {
	if len(privateKey) != ed25519.PrivateKeySize {
		return nil, errors.New("issuer: signing key must be an Ed25519 private key")
	}
	issuer = strings.TrimSpace(issuer)
	if issuer == "" {
		return nil, errors.New("issuer: issuer must not be empty")
	}
	audience = strings.TrimSpace(audience)
	if audience == "" {
		return nil, errors.New("issuer: audience must not be empty")
	}
	if ttl <= 0 {
		return nil, errors.New("issuer: ttl must be positive")
	}
	publicKey, ok := privateKey.Public().(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("issuer: signing key has no Ed25519 public key")
	}
	return &Issuer{
		privateKey: privateKey,
		publicKey:  publicKey,
		issuer:     issuer,
		audience:   audience,
		ttl:        ttl,
		keyID:      keyID(publicKey),
		now:        time.Now,
	}, nil
}

// Sign returns a signed access token for identity and scope, together with
// its expiry. The token always carries iss, aud, sub, name, bucket, prefix,
// role, iat, nbf, and exp, plus color and doc when set, and its header
// carries the kid of the JWKS entry a verifier needs. Identity and scope are
// validated first: anything the collaboration server would reject fails
// here, so no token is ever signed that cannot be verified.
func (i *Issuer) Sign(identity Identity, scope Scope) (string, time.Time, error) {
	identity, err := validateIdentity(identity)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("sign: %w", err)
	}
	scope, err = validateScope(scope)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("sign: %w", err)
	}

	issuedAt := i.now()
	expiresAt := issuedAt.Add(i.ttl)
	claims := Claims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    i.issuer,
			Subject:   identity.ID,
			Audience:  jwt.ClaimStrings{i.audience},
			ExpiresAt: jwt.NewNumericDate(expiresAt),
			NotBefore: jwt.NewNumericDate(issuedAt),
			IssuedAt:  jwt.NewNumericDate(issuedAt),
		},
		Name:       identity.Name,
		Color:      identity.Color,
		Bucket:     scope.Bucket,
		Prefix:     scope.Prefix,
		Role:       scope.Role,
		Doc:        scope.DocumentID,
		TreeGrants: scope.TreeGrants,
	}

	token := jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims)
	token.Header["kid"] = i.keyID
	signed, err := token.SignedString(i.privateKey)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("sign: %w", err)
	}
	return signed, expiresAt, nil
}

// KeyID returns the identifier of the signing key: the base64url encoding of
// the first 8 bytes of sha256(publicKey). It appears in the token header and
// the JWKS so a verifier can pick the right key during rotation.
func (i *Issuer) KeyID() string { return i.keyID }

func keyID(publicKey ed25519.PublicKey) string {
	sum := sha256.Sum256(publicKey)
	return base64.RawURLEncoding.EncodeToString(sum[:keyIDLength])
}
