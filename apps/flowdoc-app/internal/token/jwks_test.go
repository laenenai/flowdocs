package token

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"testing"
)

func TestJWKSContainsEd25519Key(t *testing.T) {
	issuer, publicKey := newTestIssuer(t)

	jwks := issuer.JWKS()
	if len(jwks) != 1 {
		t.Errorf("JWKS has %d top-level fields, want only \"keys\"", len(jwks))
	}
	keys, ok := jwks["keys"].([]map[string]any)
	if !ok {
		t.Fatalf("jwks[\"keys\"] has type %T, want []map[string]any", jwks["keys"])
	}
	if len(keys) != 1 {
		t.Fatalf("JWKS holds %d keys, want 1", len(keys))
	}
	key := keys[0]

	for field, want := range map[string]string{
		"kty": "OKP",
		"crv": "Ed25519",
		"alg": "EdDSA",
		"use": "sig",
		"kid": issuer.KeyID(),
	} {
		if got := key[field]; got != want {
			t.Errorf("jwk %s = %v, want %q", field, got, want)
		}
	}

	// x is the base64url-encoded, unpadded public key.
	encoded, ok := key["x"].(string)
	if !ok {
		t.Fatalf("jwk x has type %T, want a string", key["x"])
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("jwk x is not base64url: %v", err)
	}
	if !bytes.Equal(raw, publicKey) {
		t.Errorf("jwk x decodes to %d bytes that do not match the %d-byte public key", len(raw), len(publicKey))
	}

	// The set must serialize: this exact value is served as JSON at
	// /.well-known/jwks.json and fetched by the Node server.
	encoded2, err := json.Marshal(jwks)
	if err != nil {
		t.Fatalf("json.Marshal(jwks) error = %v, want nil", err)
	}
	var roundTrip struct {
		Keys []struct {
			Kty string `json:"kty"`
			Crv string `json:"crv"`
			Alg string `json:"alg"`
			Use string `json:"use"`
			Kid string `json:"kid"`
			X   string `json:"x"`
		} `json:"keys"`
	}
	if err := json.Unmarshal(encoded2, &roundTrip); err != nil {
		t.Fatalf("json.Unmarshal(jwks) error = %v, want nil", err)
	}
	if len(roundTrip.Keys) != 1 {
		t.Fatalf("round-tripped JWKS holds %d keys, want 1", len(roundTrip.Keys))
	}
	jwk := roundTrip.Keys[0]
	if jwk.Kty != "OKP" || jwk.Crv != "Ed25519" || jwk.Alg != "EdDSA" || jwk.Use != "sig" {
		t.Errorf("round-tripped jwk = %+v, want kty OKP, crv Ed25519, alg EdDSA, use sig", jwk)
	}
	if jwk.Kid != issuer.KeyID() || jwk.X != encoded {
		t.Errorf("round-tripped jwk kid/x = %q/%q, want %q/%q", jwk.Kid, jwk.X, issuer.KeyID(), encoded)
	}
}
