// Package session keeps the server-side login state of the flowdoc BFF:
// one Session per authenticated browser, holding the Dex tokens and the
// cached FlowDoc API token. The browser only ever holds the opaque
// session cookie. v1 keeps everything in memory behind the Store
// interface, so a Redis or Postgres backend can drop in later.
package session

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// idBytes is the amount of entropy in a session ID: 32 random bytes,
// base64url-encoded to 43 characters.
const idBytes = 32

// ErrNotFound is returned by every Store method that is asked for a
// session that does not exist or has expired.
var ErrNotFound = errors.New("session: not found")

// Session is one authenticated browser. The Dex tokens never leave the
// BFF. APIToken and APIExpiry cache the last FlowDoc token minted for
// the session, so the API proxy and the collab-token endpoint can reuse
// it while it is fresh instead of signing on every request.
type Session struct {
	ID              string
	Identity        token.Identity
	DexAccessToken  string
	DexRefreshToken string
	DexExpiry       time.Time
	APIToken        string
	APIExpiry       time.Time
	CreatedAt       time.Time
	ExpiresAt       time.Time
}

// Store is the server-side session state the BFF keeps between requests.
// All methods take and return values, and the store copies at every
// boundary: a Session that has crossed the interface never aliases the
// store's internal record.
type Store interface {
	// Create stores a copy of session, assigns it a fresh random ID and
	// the timestamps now and now+TTL (whatever the caller supplied is
	// replaced), and returns the stored copy.
	Create(session Session) (Session, error)
	// Get returns a copy of the live session with the given ID.
	Get(id string) (Session, error)
	// Update replaces the stored record with a copy of session. The ID
	// must belong to a live session; everything else — including the
	// timestamps — is stored as given, so the TTL applies at Create
	// only.
	Update(session Session) error
	// Delete removes the session with the given ID. The ID must belong
	// to a live session; an unknown or expired ID returns ErrNotFound
	// (Delete is not idempotent, so a logout handler must ignore
	// ErrNotFound to answer a stale cookie with 204).
	Delete(id string) error
}

// MemoryStore is the in-memory Store implementation for the
// single-instance showcase BFF. Sessions expire on access; there is no
// background janitor, so an idle map only ever holds sessions that were
// never accessed again. Stored records are immutable: Create and Update
// install fresh copies rather than mutate, so a record read under the
// read lock cannot change while it is being copied out.
type MemoryStore struct {
	mu       sync.RWMutex
	sessions map[string]*Session
	ttl      time.Duration
	now      func() time.Time
}

// NewMemoryStore returns an in-memory session store whose sessions live
// for ttl. A non-positive ttl makes every session expire the moment it
// is created; the configuration owns validating the TTL. Tests in this
// package swap the unexported now function for a frozen clock instead
// of sleeping.
func NewMemoryStore(ttl time.Duration) *MemoryStore {
	return &MemoryStore{
		sessions: make(map[string]*Session),
		ttl:      ttl,
		now:      time.Now,
	}
}

// Compile-time proof that the memory store satisfies the interface the
// handlers depend on.
var _ Store = (*MemoryStore)(nil)

// Create stores the session under a fresh unguessable ID and returns
// the stored copy. The only error is a crypto/rand failure.
func (s *MemoryStore) Create(session Session) (Session, error) {
	id, err := newSessionID()
	if err != nil {
		return Session{}, fmt.Errorf("session: generate id: %w", err)
	}
	now := s.now()
	session.ID = id
	session.CreatedAt = now
	session.ExpiresAt = now.Add(s.ttl)
	// The map gets its own copy; the returned value is copied again on
	// the way out, so neither the caller nor the map alias each other.
	s.mu.Lock()
	s.sessions[id] = &session
	s.mu.Unlock()
	return session, nil
}

// Get returns a copy of the live session with the given ID, or
// ErrNotFound. Expired entries are removed on access.
func (s *MemoryStore) Get(id string) (Session, error) {
	s.mu.RLock()
	stored, ok := s.sessions[id]
	if !ok {
		s.mu.RUnlock()
		return Session{}, ErrNotFound
	}
	if s.now().Before(stored.ExpiresAt) {
		// Stored records are immutable, so copying after unlocking is
		// safe: whatever happens next cannot change *stored.
		session := *stored
		s.mu.RUnlock()
		return session, nil
	}
	s.mu.RUnlock()

	// Expired. Take the write lock to drop the entry so the map does
	// not grow without a janitor. Expired sessions never come back to
	// life (Update refuses them and IDs are never reused), so there is
	// no second lookup; delete is a no-op if another reader got there
	// first.
	s.mu.Lock()
	delete(s.sessions, id)
	s.mu.Unlock()
	return Session{}, ErrNotFound
}

// Update replaces the stored record with a copy of session. Unknown and
// expired IDs return ErrNotFound and nothing is written.
func (s *MemoryStore) Update(session Session) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, ok := s.sessions[session.ID]
	if !ok {
		return ErrNotFound
	}
	if !s.now().Before(stored.ExpiresAt) {
		// An expired session cannot be revived, so drop it.
		delete(s.sessions, session.ID)
		return ErrNotFound
	}
	// A fresh record is installed rather than the old one mutated, which
	// keeps every stored record immutable.
	record := session
	s.sessions[session.ID] = &record
	return nil
}

// Delete removes the session with the given ID. A live session is
// deleted and returns nil; an unknown or expired ID returns
// ErrNotFound, and an expired entry is still removed.
func (s *MemoryStore) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	stored, ok := s.sessions[id]
	if !ok {
		return ErrNotFound
	}
	live := s.now().Before(stored.ExpiresAt)
	// The entry goes either way; an expired session is reported like a
	// missing one because Get and Update already refuse it.
	delete(s.sessions, id)
	if !live {
		return ErrNotFound
	}
	return nil
}

// newSessionID returns a fresh session ID: idBytes random bytes from
// crypto/rand, base64url-encoded without padding. The randomness comes
// from the operating system, so IDs are unguessable even though they
// ride in a cookie.
func newSessionID() (string, error) {
	var buf [idBytes]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf[:]), nil
}
