package token

import "encoding/base64"

// JWKS returns the JSON Web Key Set publishing this issuer's Ed25519 public
// key, in the shape the collaboration server's jose-based verifier expects
// from AUTH_JWKS_URL: {"keys":[{...}]}. The key is served with its kty, crv,
// alg, use, kid, and the base64url-encoded public point x; jose matches the
// token header's kid (or alg) against it to pick the verification key.
func (i *Issuer) JWKS() map[string]any {
	return map[string]any{
		"keys": []map[string]any{
			{
				"kty": "OKP",
				"crv": "Ed25519",
				"alg": "EdDSA",
				"use": "sig",
				"kid": i.keyID,
				"x":   base64.RawURLEncoding.EncodeToString(i.publicKey),
			},
		},
	}
}
