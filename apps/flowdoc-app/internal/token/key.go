// Package token loads the FlowDoc signing key, issues the short-lived
// Ed25519 access tokens that the collaboration server verifies, and
// publishes the matching JWKS.
//
// The token payload is a wire contract with the existing Node server (see
// packages/server/src/auth-jwt.ts): top-level `sub`, `name`, `bucket`,
// `prefix`, `role`, optional `color`, `doc`, and `templateRoles`, plus the
// registered `iss`, `aud`, `iat`, `nbf`, and `exp` claims. The server fails
// closed on anything malformed, so this package validates before signing
// and never emits an empty optional claim.
package token

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// LoadOrCreateSigningKey returns the Ed25519 private key stored as a PKCS#8
// PEM file at path. When the file does not exist and allowCreate is true, a
// new key is generated and written with 0600 permissions, creating parent
// directories as needed; otherwise a missing file is an error. A file that
// exists but does not hold an Ed25519 key is always an error, even with
// allowCreate, so a corrupt or foreign key is never silently replaced.
func LoadOrCreateSigningKey(path string, allowCreate bool) (ed25519.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		return parseSigningKey(path, data)
	}
	if !allowCreate || !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("read signing key %s: %w", path, err)
	}
	return createSigningKey(path)
}

// createSigningKey generates a fresh Ed25519 key and persists it at path.
func createSigningKey(path string) (ed25519.PrivateKey, error) {
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate signing key: %w", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("encode signing key: %w", err)
	}
	if dir := filepath.Dir(path); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("create signing key directory %s: %w", dir, err)
		}
	}
	// 0600: the file holds the private key every issued token trusts.
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		return nil, fmt.Errorf("write signing key %s: %w", path, err)
	}
	return key, nil
}

// parseSigningKey decodes a PKCS#8 PEM block and requires an Ed25519 key.
func parseSigningKey(path string, data []byte) (ed25519.PrivateKey, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("signing key %s: no PEM block found", path)
	}
	if block.Type != "PRIVATE KEY" {
		return nil, fmt.Errorf("signing key %s: PEM type %q, want %q", path, block.Type, "PRIVATE KEY")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("signing key %s: %w", path, err)
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, fmt.Errorf("signing key %s: unsupported key type %T, want an Ed25519 key", path, parsed)
	}
	return key, nil
}
