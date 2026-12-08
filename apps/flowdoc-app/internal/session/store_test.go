package session

import (
	"encoding/base64"
	"errors"
	"testing"
	"time"

	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/token"
)

// testTTL is long enough that nothing expires unless the clock moves.
const testTTL = time.Hour

// frozen returns a now function pinned to t. Expiry is tested by moving
// the injected clock instead of sleeping, so the tests are fast and
// deterministic even for sub-nanosecond edge cases.
func frozen(t time.Time) func() time.Time {
	return func() time.Time { return t }
}

func TestCreateGetUpdateDelete(t *testing.T) {
	store := NewMemoryStore(testTTL)
	before := time.Now()
	created, err := store.Create(Session{
		Identity:        token.Identity{ID: "u1", Name: "Ada", Email: "ada@example.com", Color: "#2563eb"},
		DexAccessToken:  "dex-access-token",
		DexRefreshToken: "dex-refresh-token",
		DexExpiry:       before.Add(time.Hour),
	})
	after := time.Now()
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	// Create assigns the session ID: 32 random bytes, base64url without
	// padding, so it is unguessable even though it rides in a cookie.
	decoded, err := base64.RawURLEncoding.DecodeString(created.ID)
	if err != nil {
		t.Fatalf("session ID is not unpadded base64url: %v", err)
	}
	if len(decoded) != 32 {
		t.Errorf("session ID decodes to %d bytes, want 32", len(decoded))
	}

	// Create also assigns the timestamps: the creation instant and one
	// TTL later.
	if created.CreatedAt.Before(before) || created.CreatedAt.After(after) {
		t.Errorf("CreatedAt = %v, want within [%v, %v]", created.CreatedAt, before, after)
	}
	if d := created.ExpiresAt.Sub(created.CreatedAt); d != testTTL {
		t.Errorf("ExpiresAt - CreatedAt = %v, want %v", d, testTTL)
	}

	// Get returns the session as stored, including the Dex tokens the
	// SPA must never see.
	got, err := store.Get(created.ID)
	if err != nil {
		t.Fatalf("Get error = %v, want nil", err)
	}
	if got != created {
		t.Errorf("Get returned %+v, want %+v", got, created)
	}

	// Update persists changed fields; the collab token endpoint and the
	// API proxy rely on this to cache the FlowDoc token in the session.
	got.APIToken = "flowdoc-api-token"
	got.APIExpiry = after.Add(5 * time.Minute)
	if err := store.Update(got); err != nil {
		t.Fatalf("Update error = %v, want nil", err)
	}
	again, err := store.Get(created.ID)
	if err != nil {
		t.Fatalf("Get after Update error = %v, want nil", err)
	}
	if again.APIToken != "flowdoc-api-token" {
		t.Errorf("APIToken after Update = %q, want %q", again.APIToken, "flowdoc-api-token")
	}
	if !again.APIExpiry.Equal(got.APIExpiry) {
		t.Errorf("APIExpiry after Update = %v, want %v", again.APIExpiry, got.APIExpiry)
	}

	// Delete removes the session for good.
	if err := store.Delete(created.ID); err != nil {
		t.Fatalf("Delete error = %v, want nil", err)
	}
	if _, err := store.Get(created.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get after Delete error = %v, want ErrNotFound", err)
	}
	// Deleting again reports the missing session instead of succeeding
	// silently: the store has no idempotent Delete (documented contract).
	if err := store.Delete(created.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("second Delete error = %v, want ErrNotFound", err)
	}
}

func TestExpiredSessionIsNotFound(t *testing.T) {
	start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	store := NewMemoryStore(testTTL)
	store.now = frozen(start)

	first, err := store.Create(Session{Identity: token.Identity{ID: "u1", Name: "Ada"}})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	second, err := store.Create(Session{Identity: token.Identity{ID: "u2", Name: "Grace"}})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	// Move the clock past both expiries; no sleeping anywhere.
	store.now = frozen(start.Add(testTTL + time.Second))

	if _, err := store.Get(first.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get on expired session error = %v, want ErrNotFound", err)
	}
	// Expiry is checked on access and expired entries are removed, so
	// the map does not grow without a background janitor.
	if len(store.sessions) != 1 {
		t.Errorf("store holds %d sessions after an expired Get, want 1", len(store.sessions))
	}

	// Update and Delete treat an expired session like a missing one.
	if err := store.Update(second); !errors.Is(err, ErrNotFound) {
		t.Errorf("Update on expired session error = %v, want ErrNotFound", err)
	}
	if err := store.Delete(second.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("Delete on expired session error = %v, want ErrNotFound", err)
	}
	if len(store.sessions) != 0 {
		t.Errorf("store holds %d sessions after expired access, want 0", len(store.sessions))
	}
}

func TestUnknownSessionIsNotFound(t *testing.T) {
	store := NewMemoryStore(testTTL)

	if _, err := store.Get("no-such-session"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Get on unknown session error = %v, want ErrNotFound", err)
	}
	if err := store.Update(Session{ID: "no-such-session", APIToken: "x"}); !errors.Is(err, ErrNotFound) {
		t.Errorf("Update on unknown session error = %v, want ErrNotFound", err)
	}
	if err := store.Delete("no-such-session"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Delete on unknown session error = %v, want ErrNotFound", err)
	}
}

func TestCreateOverwritesCallerSuppliedIDAndTimestamps(t *testing.T) {
	start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	store := NewMemoryStore(testTTL)
	store.now = frozen(start)

	// The store owns the identity of a session: caller-supplied IDs and
	// timestamps are replaced, so a session can never be stored under a
	// chosen key or with a chosen expiry.
	created, err := store.Create(Session{
		ID:        "attacker-chosen-id",
		CreatedAt: start.Add(-time.Hour),
		ExpiresAt: start.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	if created.ID == "attacker-chosen-id" {
		t.Error("Create kept the caller-supplied ID")
	}
	if !created.CreatedAt.Equal(start) {
		t.Errorf("CreatedAt = %v, want %v", created.CreatedAt, start)
	}
	if !created.ExpiresAt.Equal(start.Add(testTTL)) {
		t.Errorf("ExpiresAt = %v, want %v", created.ExpiresAt, start.Add(testTTL))
	}

	// Every Create mints a fresh ID; two sessions never collide.
	other, err := store.Create(Session{ID: "attacker-chosen-id"})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	if other.ID == created.ID {
		t.Error("Create reused the previous session ID")
	}
}

func TestStoreReturnsCopies(t *testing.T) {
	store := NewMemoryStore(testTTL)
	created, err := store.Create(Session{Identity: token.Identity{ID: "u1", Name: "Ada"}})
	if err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	// Mutating the session Create handed back does not reach the store.
	created.APIToken = "mutated"
	created.Identity.Name = "Mallory"
	got, err := store.Get(created.ID)
	if err != nil {
		t.Fatalf("Get error = %v, want nil", err)
	}
	if got.APIToken != "" {
		t.Errorf("APIToken = %q, want empty", got.APIToken)
	}
	if got.Identity.Name != "Ada" {
		t.Errorf("Identity.Name = %q, want %q", got.Identity.Name, "Ada")
	}

	// Mutating what Get returned does not reach the store either.
	got.APIToken = "mutated-again"
	got.Identity.Email = "mallory@example.com"
	fresh, err := store.Get(created.ID)
	if err != nil {
		t.Fatalf("second Get error = %v, want nil", err)
	}
	if fresh.APIToken != "" {
		t.Errorf("APIToken = %q, want empty", fresh.APIToken)
	}
	if fresh.Identity.Email != "" {
		t.Errorf("Identity.Email = %q, want empty", fresh.Identity.Email)
	}

	// Update copies the value it is given, so the caller cannot reach
	// into the store through the session it passed.
	fresh.APIToken = "cached-token"
	if err := store.Update(fresh); err != nil {
		t.Fatalf("Update error = %v, want nil", err)
	}
	fresh.APIToken = "mutated-after-update"
	stored, err := store.Get(fresh.ID)
	if err != nil {
		t.Fatalf("Get after Update error = %v, want nil", err)
	}
	if stored.APIToken != "cached-token" {
		t.Errorf("APIToken = %q, want %q", stored.APIToken, "cached-token")
	}
}
