package auth

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// testLoginTTL is the TTL the design pins for login transactions
// (10 minutes); the tests only care that the store stamps it.
const testLoginTTL = 10 * time.Minute

// frozen returns a now function pinned to t. Expiry is tested by moving
// the injected clock instead of sleeping, so the tests are fast and
// deterministic.
func frozen(t time.Time) func() time.Time {
	return func() time.Time { return t }
}

func TestNewLoginTransactionIsRandom(t *testing.T) {
	first, err := NewLoginTransaction("/doc/1234")
	if err != nil {
		t.Fatalf("NewLoginTransaction error = %v, want nil", err)
	}
	second, err := NewLoginTransaction("/doc/1234")
	if err != nil {
		t.Fatalf("NewLoginTransaction error = %v, want nil", err)
	}

	// State, nonce, and verifier each carry 32 random bytes,
	// base64url-encoded without padding.
	for name, value := range map[string]string{
		"state":    first.State,
		"nonce":    first.Nonce,
		"verifier": first.Verifier,
	} {
		if strings.ContainsAny(value, "+/=") {
			t.Errorf("%s = %q, want unpadded base64url", name, value)
		}
		if want := 43; len(value) != want {
			t.Errorf("%s is %d characters, want %d", name, len(value), want)
		}
	}

	// Two transactions for the same returnTo never share a value: every
	// login is sent to Dex with fresh OIDC parameters.
	if first.State == second.State {
		t.Error("state repeats between transactions")
	}
	if first.Nonce == second.Nonce {
		t.Error("nonce repeats between transactions")
	}
	if first.Verifier == second.Verifier {
		t.Error("verifier repeats between transactions")
	}
	if first.ReturnTo != "/doc/1234" || second.ReturnTo != "/doc/1234" {
		t.Errorf("ReturnTo = %q, want %q", first.ReturnTo, "/doc/1234")
	}

	// The store, not the constructor, owns the expiry.
	if !first.ExpiresAt.IsZero() {
		t.Errorf("ExpiresAt = %v, want the zero time until the store stamps it", first.ExpiresAt)
	}
}

func TestCodeChallenge(t *testing.T) {
	// The S256 vector from RFC 7636 appendix B pins the exact
	// algorithm: base64url(sha256(verifier)) without padding.
	const (
		verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
		want     = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	)
	if got := CodeChallenge(verifier); got != want {
		t.Errorf("CodeChallenge(%q) = %q, want %q", verifier, got, want)
	}

	// The challenge is deterministic and verifier-dependent.
	if CodeChallenge("verifier-a") != CodeChallenge("verifier-a") {
		t.Error("CodeChallenge is not deterministic")
	}
	if CodeChallenge("verifier-a") == CodeChallenge("verifier-b") {
		t.Error("two verifiers produced the same challenge")
	}
}

func TestConsumeOnce(t *testing.T) {
	store := NewMemoryLoginStore(testLoginTTL)
	first, err := NewLoginTransaction("/doc/1")
	if err != nil {
		t.Fatalf("NewLoginTransaction error = %v, want nil", err)
	}
	second, err := NewLoginTransaction("/doc/2")
	if err != nil {
		t.Fatalf("NewLoginTransaction error = %v, want nil", err)
	}
	if err := store.Create(first); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	if err := store.Create(second); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}

	consumed, err := store.Consume(first.State)
	if err != nil {
		t.Fatalf("Consume error = %v, want nil", err)
	}
	if consumed.State != first.State || consumed.Nonce != first.Nonce || consumed.Verifier != first.Verifier {
		t.Errorf("Consume returned %+v, want the transaction stored under its state", consumed)
	}
	if consumed.ReturnTo != "/doc/1" {
		t.Errorf("ReturnTo = %q, want %q", consumed.ReturnTo, "/doc/1")
	}
	// Create stamps the store's TTL onto the transaction.
	if consumed.ExpiresAt.IsZero() {
		t.Error("Consume returned a transaction without ExpiresAt")
	}

	// A state is single-use: a replayed callback with the same state must
	// not find the transaction again.
	if _, err := store.Consume(first.State); !errors.Is(err, ErrNotFound) {
		t.Errorf("second Consume error = %v, want ErrNotFound", err)
	}
	// Consuming one transaction leaves the others alone.
	if _, err := store.Consume(second.State); err != nil {
		t.Errorf("Consume of an unrelated transaction error = %v, want nil", err)
	}
}

func TestReturnToValidation(t *testing.T) {
	valid := map[string]string{
		"empty means default": "",
		"home":                "/",
		"document":            "/doc/1234",
		"query and fragment":  "/doc/1234?draft=1#editing",
	}
	for name, returnTo := range valid {
		t.Run(name, func(t *testing.T) {
			tx, err := NewLoginTransaction(returnTo)
			if err != nil {
				t.Fatalf("NewLoginTransaction(%q) error = %v, want nil", returnTo, err)
			}
			if tx.ReturnTo != returnTo {
				t.Errorf("ReturnTo = %q, want %q", tx.ReturnTo, returnTo)
			}
		})
	}

	// Anything that could send the browser off-site after login is
	// refused: absolute and protocol-relative URLs, and a backslash —
	// browsers rewrite "/" from "\", so "/\evil.example" is
	// "//evil.example". Control characters keep returnTo out of
	// header-injection territory.
	invalid := map[string]string{
		"protocol-relative URL": "//evil.example",
		"https URL":             "https://evil.example",
		"http URL":              "http://evil.example",
		"backslash redirect":    "/\\evil.example",
		"relative path":         "doc/1234",
		"header injection":      "/doc/1\r\nSet-Cookie: pwned=1",
		"NUL byte":              "/doc/1\x00",
		"oversized return path": "/doc/1?pad=" + strings.Repeat("x", 2100),
	}
	for name, returnTo := range invalid {
		t.Run(name, func(t *testing.T) {
			tx, err := NewLoginTransaction(returnTo)
			if err == nil {
				t.Fatalf("NewLoginTransaction(%q) error = nil, want an error", returnTo)
			}
			if tx != nil {
				t.Error("NewLoginTransaction returned a transaction alongside the error")
			}
		})
	}
}

func TestExpiredTransaction(t *testing.T) {
	start := time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	store := NewMemoryLoginStore(testLoginTTL)
	store.now = frozen(start)

	tx, err := NewLoginTransaction("/doc/1")
	if err != nil {
		t.Fatalf("NewLoginTransaction error = %v, want nil", err)
	}
	if err := store.Create(tx); err != nil {
		t.Fatalf("Create error = %v, want nil", err)
	}
	if !tx.ExpiresAt.Equal(start.Add(testLoginTTL)) {
		t.Errorf("Create stamped ExpiresAt = %v, want %v", tx.ExpiresAt, start.Add(testLoginTTL))
	}

	// Move the clock past the expiry; no sleeping anywhere.
	store.now = frozen(start.Add(testLoginTTL + time.Second))
	if _, err := store.Consume(tx.State); !errors.Is(err, ErrNotFound) {
		t.Errorf("Consume on expired transaction error = %v, want ErrNotFound", err)
	}
	// The expired entry is removed on access; no janitor is needed.
	if len(store.transactions) != 0 {
		t.Errorf("store holds %d transactions after expired access, want 0", len(store.transactions))
	}
}

func TestUnknownTransactionIsNotFound(t *testing.T) {
	store := NewMemoryLoginStore(testLoginTTL)

	// An unknown state — a forged or replayed callback — and the empty
	// string a malformed request yields both miss.
	if _, err := store.Consume("no-such-state"); !errors.Is(err, ErrNotFound) {
		t.Errorf("Consume on unknown state error = %v, want ErrNotFound", err)
	}
	if _, err := store.Consume(""); !errors.Is(err, ErrNotFound) {
		t.Errorf("Consume on empty state error = %v, want ErrNotFound", err)
	}
}

func TestCreateRejectsUnusableTransaction(t *testing.T) {
	store := NewMemoryLoginStore(testLoginTTL)

	// A nil transaction has no state to store under.
	if err := store.Create(nil); err == nil {
		t.Error("Create(nil) error = nil, want an error")
	}
	// An empty state would let a malformed callback consume the
	// transaction, so it is refused outright.
	if err := store.Create(&LoginTransaction{ReturnTo: "/"}); err == nil {
		t.Error("Create with empty state error = nil, want an error")
	}
	// Nothing was stored either way.
	if len(store.transactions) != 0 {
		t.Errorf("store holds %d transactions after rejected Create calls, want 0", len(store.transactions))
	}
}
