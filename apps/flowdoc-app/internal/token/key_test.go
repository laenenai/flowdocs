package token

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"os"
	"path/filepath"
	"testing"
)

func TestLoadOrCreateSigningKey(t *testing.T) {
	// The parent directory does not exist yet: the first call has to create
	// it on the way to creating the key file.
	path := filepath.Join(t.TempDir(), "keys", "signing.pem")

	first, err := LoadOrCreateSigningKey(path, true)
	if err != nil {
		t.Fatalf("LoadOrCreateSigningKey(create) error = %v, want nil", err)
	}
	if len(first) != ed25519.PrivateKeySize {
		t.Errorf("created key size = %d bytes, want %d", len(first), ed25519.PrivateKeySize)
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("os.Stat(%s) error = %v, want nil", path, err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Errorf("key file mode = %o, want 600", got)
	}

	// The stored key is a PKCS#8 "PRIVATE KEY" PEM block, so standard
	// tooling (and a future key rotation) can read it back.
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("os.ReadFile(%s) error = %v, want nil", path, err)
	}
	block, _ := pem.Decode(data)
	if block == nil {
		t.Fatalf("stored key is not a PEM block")
	}
	if block.Type != "PRIVATE KEY" {
		t.Errorf("stored PEM type = %q, want %q", block.Type, "PRIVATE KEY")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatalf("stored key is not PKCS#8: %v", err)
	}
	if stored, ok := parsed.(ed25519.PrivateKey); !ok || !bytes.Equal(stored, first) {
		t.Errorf("stored key does not round-trip to the created key (type %T)", parsed)
	}

	// Reloading must return the same key rather than generating a new one.
	second, err := LoadOrCreateSigningKey(path, false)
	if err != nil {
		t.Fatalf("LoadOrCreateSigningKey(reload) error = %v, want nil", err)
	}
	firstPub, ok := first.Public().(ed25519.PublicKey)
	if !ok {
		t.Fatalf("created key public part has type %T, want ed25519.PublicKey", first.Public())
	}
	secondPub, ok := second.Public().(ed25519.PublicKey)
	if !ok {
		t.Fatalf("reloaded key public part has type %T, want ed25519.PublicKey", second.Public())
	}
	if !bytes.Equal(firstPub, secondPub) {
		t.Error("reloaded key public part differs from the created key")
	}
}

func TestLoadSigningKeyMissing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "absent.pem")

	if key, err := LoadOrCreateSigningKey(path, false); err == nil {
		t.Error("LoadOrCreateSigningKey(allowCreate=false) error = nil, want an error")
	} else if len(key) != 0 {
		t.Errorf("LoadOrCreateSigningKey(allowCreate=false) returned a key alongside the error")
	}
}

func TestLoadSigningKeyRejectsInvalidExistingFiles(t *testing.T) {
	ecdsaKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("ecdsa.GenerateKey error = %v, want nil", err)
	}
	ecdsaDER, err := x509.MarshalPKCS8PrivateKey(ecdsaKey)
	if err != nil {
		t.Fatalf("x509.MarshalPKCS8PrivateKey error = %v, want nil", err)
	}

	// allowCreate is true for every case: an existing unreadable file must be
	// an error, never silently replaced with a fresh key.
	files := map[string][]byte{
		"empty file":            {},
		"malformed pem":         []byte("this is not a pem block"),
		"wrong pem type":        pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: ecdsaDER}),
		"non ed25519 pkcs8 key": pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: ecdsaDER}),
	}
	for name, data := range files {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "signing.pem")
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatalf("os.WriteFile error = %v, want nil", err)
			}

			if _, err := LoadOrCreateSigningKey(path, true); err == nil {
				t.Error("LoadOrCreateSigningKey error = nil, want an error for an invalid existing key file")
			}
		})
	}
}
