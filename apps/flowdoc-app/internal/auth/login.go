// Package auth implements the BFF's login machinery. This file owns the
// OIDC login transactions: the state, nonce, and PKCE verifier tied to
// one in-flight login, kept server-side between the redirect to Dex and
// the callback. The OIDC provider lives in oidc.go, the identity mapping
// in identity.go, and the /bff handlers in handlers.go.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// randomBytes is the entropy behind the state, nonce, and verifier:
// 32 bytes, base64url-encoded to 43 characters.
const randomBytes = 32

// maxReturnToBytes keeps a hostile returnTo from pinning memory for a
// full login TTL. The longest legitimate returnTo is a document path,
// far below this bound.
const maxReturnToBytes = 2048

// ErrNotFound is returned by LoginStore.Consume for a state that was
// never stored, has expired, or was already consumed. It is
// deliberately distinct from session.ErrNotFound: the auth handlers
// hold both stores, and a distinct sentinel lets a caller tell which
// lookup failed without matching error strings.
var ErrNotFound = errors.New("auth: login transaction not found")

// LoginTransaction is one in-flight login: the state, nonce, and PKCE
// verifier sent to Dex, the path the browser is returned to afterwards,
// and the moment the transaction expires. NewLoginTransaction leaves
// ExpiresAt zero; LoginStore.Create stamps it with the store's TTL.
type LoginTransaction struct {
	State     string
	Nonce     string
	Verifier  string
	ReturnTo  string
	ExpiresAt time.Time
}

// NewLoginTransaction returns a login transaction for returnTo with a
// fresh 32-byte state, nonce, and PKCE verifier. returnTo must be empty
// (the handler redirects home) or a site-relative path, so the post-login
// redirect can never leave this origin. The only other errors are
// crypto/rand failures.
func NewLoginTransaction(returnTo string) (*LoginTransaction, error) {
	if err := validateReturnTo(returnTo); err != nil {
		return nil, err
	}
	state, err := randomToken()
	if err != nil {
		return nil, fmt.Errorf("login: generate state: %w", err)
	}
	nonce, err := randomToken()
	if err != nil {
		return nil, fmt.Errorf("login: generate nonce: %w", err)
	}
	verifier, err := randomToken()
	if err != nil {
		return nil, fmt.Errorf("login: generate verifier: %w", err)
	}
	return &LoginTransaction{
		State:    state,
		Nonce:    nonce,
		Verifier: verifier,
		ReturnTo: returnTo,
	}, nil
}

// CodeChallenge returns the S256 PKCE challenge for verifier:
// base64url(sha256(verifier)) without padding, exactly as the OIDC
// provider expects it in the authorization request.
func CodeChallenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// validateReturnTo keeps the post-login redirect on this origin. The
// empty string means "the handler default" and is always fine. Anything
// else must be a site-relative path: absolute and protocol-relative URLs
// would send the browser elsewhere, and a backslash is refused because
// browsers rewrite it to "/", turning "/\host" into "//host". Control
// characters are refused to keep returnTo out of the response header.
func validateReturnTo(returnTo string) error {
	if returnTo == "" {
		return nil
	}
	if !strings.HasPrefix(returnTo, "/") || strings.HasPrefix(returnTo, "//") {
		return errors.New("login: returnTo must be empty or a path starting with a single /")
	}
	if strings.ContainsRune(returnTo, '\\') {
		return errors.New("login: returnTo must not contain a backslash")
	}
	if len(returnTo) > maxReturnToBytes {
		return errors.New("login: returnTo exceeds 2048 bytes")
	}
	for _, r := range returnTo {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) {
			return errors.New("login: returnTo must not contain control characters")
		}
	}
	return nil
}

// LoginStore keeps the login transactions between the redirect to Dex
// and the callback. Create is called once per login; Consume is called
// once per callback — a state is single-use, so a replayed or forged
// callback cannot reuse a login.
type LoginStore interface {
	// Create stamps ExpiresAt (now + the store's TTL) onto tx and
	// stores a copy of it. The state must not be empty.
	Create(tx *LoginTransaction) error
	// Consume removes the transaction stored under state and returns a
	// copy of it. Unknown, expired, and already-consumed states return
	// ErrNotFound.
	Consume(state string) (*LoginTransaction, error)
}

// MemoryLoginStore is the in-memory LoginStore for the single-instance
// showcase BFF. Transactions expire on access; there is no background
// janitor.
type MemoryLoginStore struct {
	mu           sync.Mutex
	transactions map[string]LoginTransaction
	ttl          time.Duration
	now          func() time.Time
}

// NewMemoryLoginStore returns an in-memory login store whose
// transactions live for ttl. A non-positive ttl expires every
// transaction the moment it is created; the configuration owns
// validating the TTL. Tests in this package swap the unexported now
// function for a frozen clock instead of sleeping.
func NewMemoryLoginStore(ttl time.Duration) *MemoryLoginStore {
	return &MemoryLoginStore{
		transactions: make(map[string]LoginTransaction),
		ttl:          ttl,
		now:          time.Now,
	}
}

// Compile-time proof that the memory store satisfies the interface the
// login handler depends on.
var _ LoginStore = (*MemoryLoginStore)(nil)

// Create stores a copy of tx stamped with the store's TTL. The only
// errors are unusable transactions: nil, or an empty state, which would
// let a malformed callback consume the entry.
func (s *MemoryLoginStore) Create(tx *LoginTransaction) error {
	if tx == nil {
		return errors.New("login: transaction must not be nil")
	}
	if tx.State == "" {
		return errors.New("login: transaction state must not be empty")
	}
	now := s.now()
	tx.ExpiresAt = now.Add(s.ttl)
	// The map gets its own copy, so the caller cannot reach into the
	// store through the transaction it passed. A colliding state — 256
	// random bits, so effectively never — simply overwrites the older
	// login.
	s.mu.Lock()
	s.transactions[tx.State] = *tx
	s.mu.Unlock()
	return nil
}

// Consume removes the transaction stored under state and returns a copy
// of it. Unknown, expired, and already-consumed states return
// ErrNotFound; an expired entry is still removed, so the map does not
// grow without a janitor.
func (s *MemoryLoginStore) Consume(state string) (*LoginTransaction, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, ok := s.transactions[state]
	if !ok {
		return nil, ErrNotFound
	}
	// Single use: the entry is removed whether it is live or not, so an
	// expired transaction cannot be retried either.
	delete(s.transactions, state)
	if !s.now().Before(stored.ExpiresAt) {
		return nil, ErrNotFound
	}
	return &stored, nil
}

// randomToken returns randomBytes random bytes from crypto/rand,
// base64url-encoded without padding, for the state, nonce, and verifier.
func randomToken() (string, error) {
	var buf [randomBytes]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf[:]), nil
}
